// SPDX-License-Identifier: MIT
// Adapted from opencode-forge/plugin.ts search wiring (MIT).
import { lstat, readdir, realpath, open } from "node:fs/promises"
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent"
import { Type } from "@sinclair/typebox"
import { authorizedSearch, SearchStopped, type SearchInput, type SearchKind, type SearchMatch } from "./search-authorized.js"
import { resolveRgBinaryAsync } from "./search-core.js"
import { readBounded, runRg } from "./search-engine.js"
import { MAX_FILE_BYTES, globToRegExp, strictGlobToRegExp } from "./search-js.js"
import { acquireEngineSlot, releaseEngineSlot } from "./search-pool.js"
import { createRgJsonStream } from "./search-rgstream.js"
import { JsGrepEngine } from "./search-worker.js"

export { runCheck, runChecks, outcomesAllOk, formatOutcomes } from "./run-check.js"
export type { CheckItem, CheckOutcome } from "./run-check.js"

const schema = Type.Object({
  pattern: Type.String(), path: Type.Optional(Type.String()), glob: Type.Optional(Type.String()),
  ignoreCase: Type.Optional(Type.Boolean()), literal: Type.Optional(Type.Boolean()),
  hidden: Type.Optional(Type.Boolean()), follow: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
  context: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
})

type SearchOptions = { rgPath?: string; timeoutMs?: number; engine?: "builtin-js" | "auto" }
/** Runs the same authorized traversal for Pi and for isolated integration tests. */
export async function runForgeSearch(kind: SearchKind, input: SearchInput, cwd: string, callId: string, assert: (input: unknown) => Promise<void>, external?: AbortSignal, options: SearchOptions = {}) {
  const controller = new AbortController()
  let timedOut = false
  const abort = () => controller.abort()
  if (external?.aborted) abort()
  else external?.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, options.timeoutMs ?? 120_000)
  timer.unref?.()
  const signal = controller.signal
  const js = new JsGrepEngine()
  try {
    const rg = await Promise.race([
      options.engine === "builtin-js" ? Promise.resolve({ ok: false as const, error: "disabled" }) : resolveRgBinaryAsync(options.rgPath ? { rgPath: options.rgPath } : undefined),
      new Promise<never>((_, reject) => {
        if (signal.aborted) reject(new SearchStopped("aborted"))
        else signal.addEventListener("abort", () => reject(new SearchStopped("aborted")), { once: true })
      }),
    ])
    let engine = rg.ok ? "ripgrep" : "builtin-js"
    const runGated = async (args: string[], bytes: Buffer, stream: { onStdoutData?: (chunk: Buffer, flow: { pause(): void; resume(): void }) => boolean | void; onStdoutEnd?: () => void } = {}) => {
      await acquireEngineSlot(signal)
      if (signal.aborted) { releaseEngineSlot(); throw new SearchStopped("aborted") }
      return runRg(rg.ok ? rg.binary : "rg", args, bytes, { signal, releaseOnClose: releaseEngineSlot, ...stream })
    }
    const startupFailed = (r: { error?: Error; status: number | null }) => r.error && r.status === null && ["ENOENT", "EACCES", "EPERM", "ENOEXEC"].includes((r.error as NodeJS.ErrnoException).code ?? "")
    const parseLine = (line: string): SearchMatch | null => {
      let event: any
      try { event = JSON.parse(line) } catch { return null }
      if (event?.type !== "match" || !event.data) return null
      const d = event.data
      const text = d.lines?.text ?? Buffer.from(d.lines?.bytes ?? "", "base64").toString("utf8")
      return { line: d.line_number ?? 0, offset: d.absolute_offset ?? 0, text: text.length > 2000 ? text.slice(0, 2000) + "..." : text, submatches: (d.submatches ?? []).slice(0, 100).map((m: any) => ({ text: m.match.text ?? Buffer.from(m.match.bytes ?? "", "base64").toString("utf8"), start: m.start, end: m.end })) }
    }
    const grep = async (bytes: Buffer, query: SearchInput, notice?: (s: string) => void): Promise<SearchMatch[]> => {
      const fallback = () => js.run(bytes, query, { signal, onNotice: notice })
      if (!rg.ok || engine === "builtin-js") return fallback()
      const stream = createRgJsonStream({ parseInline: parseLine, openStream: () => js.openRgStream(), extract: (id, chunk, last, opened) => js.rgFeed(id, chunk, last, opened), cancel: id => js.rgStreamCancel(id) })
      const args = ["--no-config", "--no-ignore", "--json", ...(query.literal ? ["--fixed-strings"] : []), ...(query.caseSensitive === false ? ["--ignore-case"] : []), ...(query.limit ? ["--max-count", String(query.limit)] : []), "--", query.pattern, "-"]
      const result = await runGated(args, bytes, { onStdoutData: (chunk, flow) => stream.push(chunk, flow), onStdoutEnd: () => stream.endStream() })
      if (startupFailed(result)) { await stream.dispose(); engine = "builtin-js"; return fallback() }
      if (!result.earlyStop && (result.error || (result.status !== 0 && result.status !== 1))) { await stream.dispose(); throw result.error ?? new Error(result.stderr || "ripgrep failed") }
      return stream.finish()
    }
    const glob = async (pattern: string, paths: string[]) => {
      if (!paths.length) return []
      const re = globToRegExp(pattern)
      const fallback = () => js.matchBatch(paths.map(subject => ({ src: re.source, flags: re.flags, subject })))
      if (!rg.ok || engine === "builtin-js") return fallback()
      const result = await runGated(["--no-config", "--no-ignore", "--null-data", "--line-number", "--no-filename", "--color", "never", "--", strictGlobToRegExp(pattern).source, "-"], Buffer.from(paths.join("\0") + "\0"))
      if (startupFailed(result)) { engine = "builtin-js"; return fallback() }
      if (result.error || (result.status !== 0 && result.status !== 1)) throw result.error ?? new Error(result.stderr || "ripgrep failed")
      const matched = new Set(result.stdout.split("\0").map(line => Number(line.slice(0, line.indexOf(":")))))
      return paths.map((_, i) => matched.has(i + 1))
    }
    return await authorizedSearch(kind, input, { sessionID: "pi", agent: "pi", messageID: callId, id: callId }, cwd, cwd, {
      realpath, stat: lstat, list: readdir, read: path => readBounded({ open, realpath }, path, MAX_FILE_BYTES),
      assert, grep, glob, engine: () => engine, signal, matcher: { matchBatch: tests => js.matchBatch(tests) },
      globalIgnore: { home: (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) ?? "", xdg: process.env.XDG_CONFIG_HOME },
    }) as { content: string; output: unknown; metadata: Record<string, unknown> }
  } catch (error) {
    if (signal.aborted || error instanceof SearchStopped) throw new SearchStopped(timedOut ? "timed_out" : "aborted")
    throw error
  } finally {
    clearTimeout(timer); external?.removeEventListener("abort", abort); js.terminate()
  }
}

/** Independent search coverage switch: off means Pi native grep/find stay in charge. */
export function forgeSearchEnabled(): boolean {
  return process.env.PI_FORGE_SEARCH_ENABLED !== "0"
}

export function registerForgeTools(pi: ExtensionAPI): void {
  if (!forgeSearchEnabled()) return
  for (const kind of ["grep", "find"] as const) {
    pi.registerTool({
      name: kind, label: kind === "grep" ? "Search contents" : "Find files",
      description: "Search within a directory, following links by default. External targets require explicit approval.", parameters: schema,
      async execute(id, params, signal, _update, ctx: ExtensionToolContext) {
        const assert = async (raw: unknown) => {
          const request = raw as { action: string; resources: string[] }
          if (request.action !== "external_directory") return
          if (!ctx.hasUI || !await ctx.ui.confirm("Allow external search?", `Read external target: ${request.resources.join(", ")}`)) throw new Error(`External search denied: ${request.resources.join(", ")}`)
        }
        const result = await runForgeSearch(kind === "grep" ? "grep" : "glob", { pattern: params.pattern, path: params.path, include: params.glob, literal: params.literal, caseSensitive: !params.ignoreCase, hidden: params.hidden, follow: params.follow, limit: params.limit, ...(kind === "grep" && params.context !== undefined ? { context: params.context } : {}) }, ctx.cwd, id, assert, signal)
        return { content: [{ type: "text" as const, text: result.content }], details: { ...result.metadata, output: result.output } }
      },
    })
  }
}
