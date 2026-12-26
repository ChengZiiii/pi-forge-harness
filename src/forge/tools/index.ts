// SPDX-License-Identifier: MIT
// Adapted from opencode-forge/plugin.ts search wiring (MIT).
import { searchPermission, searchPrompt } from "../permission-policy.js"
import { permissionOwnerFromContext } from "../permission-gate.js"
import { channel } from "node:diagnostics_channel"
import { lstat, readdir, opendir, realpath, open } from "node:fs/promises"
import { delimiter, join } from "node:path"
import { getAgentDir, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent"
import { Type } from "@sinclair/typebox"
import { authorizedSearch, SearchStopped, type SearchInput, type SearchKind, type SearchSeams } from "./search-authorized.js"
import { resolveRgBinaryAsync } from "./search-core.js"
import { readBounded } from "./search-engine.js"
import { createFastSearchSeams, fastSearchEnabled } from "./search-fast.js"
import { MAX_FILE_BYTES } from "./search-js.js"
import { NativeSearchProcess, nativeFiles, nativeGrep } from "./search-native.js"
import { acquireEngineSlot, releaseEngineSlot } from "./search-pool.js"
import { SearchLimit, SearchResults } from "./search-results.js"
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

// Diagnostic-only publication of the structured result metadata (provider sees
// text only). Publishing happens only when a subscriber is attached.
const searchResultChannel = channel("pi-forge:search-result")

type SearchOptions = { rgPath?: string; timeoutMs?: number; engine?: "builtin-js" | "auto"; fastPath?: boolean }
/** Runs the same authorized traversal for Pi and for isolated integration tests. */
export async function runForgeSearch(kind: SearchKind, input: SearchInput, cwd: string, callId: string, assert: SearchSeams["assert"], external?: AbortSignal, options: SearchOptions = {}) {
  const started = performance.now()
  const timeoutMs = Math.min(options.timeoutMs ?? 30_000, 30_000)
  const controller = new AbortController()
  const { signal } = controller
  const abort = () => controller.abort(new SearchStopped("aborted"))
  const expire = () => controller.abort(new SearchStopped("timed_out"))
  const check = () => {
    if (!(performance.now() - started < timeoutMs)) expire()
    signal.throwIfAborted()
  }
  const timer = setTimeout(expire, timeoutMs)
  if (external?.aborted) abort()
  else external?.addEventListener("abort", abort, { once: true })
  const js = new JsGrepEngine()
  const nativeProcess = new NativeSearchProcess()
  const results = new SearchResults(kind, input, cwd)
  let slot = false, engine = "not started"
  // Fast seam lifecycle spans the whole run so every terminal state (success,
  // validation failure, cancel, timeout, early stop, engine failure) settles
  // through the same finally block: cancel flags -> drain worker replies ->
  // snapshot metadata -> release engine slot only after that settle.
  const baseRealpath = realpath
  const baseStat = async (path: string) => {
    const info = await lstat(path, { bigint: true })
    return { dev: info.dev, ino: info.ino, size: Number(info.size), isFile: () => info.isFile(),
      isDirectory: () => info.isDirectory(), isSymbolicLink: () => info.isSymbolicLink() }
  }
  const baseRead = (path: string, info: { ino?: bigint; dev?: bigint }, recheck = check) =>
    readBounded({ open, realpath }, path, MAX_FILE_BYTES, info, recheck)
  const fast = createFastSearchSeams({
    base: { stat: baseStat, realpath: baseRealpath, read: (path, info) => baseRead(path, info) },
    signal,
    check,
    enabled: fastSearchEnabled(options.fastPath),
  })
  const execute = async () => {
    check()
    if (kind === "grep" && (!input.pattern || /[\n\0]/.test(input.pattern))) throw new Error("Unsupported empty, multiline or NUL search pattern")
    // Keep the same query dialect in native and controlled searches.
    if (kind === "grep" && !input.literal && /\\[Az]/.test(input.pattern.replaceAll("\\\\", ""))) {
      throw new Error("Unsupported absolute regex anchor in multi-file search; use ^ and $ for line boundaries")
    }
    await acquireEngineSlot(signal)
    slot = true
    check()
    const wantsRg = options.engine !== "builtin-js"
    const binary = wantsRg && await resolveRgBinaryAsync(options, {
      pathEnv: [join(getAgentDir(), "bin"), process.env.PATH].join(delimiter),
    })
    check()
    if (binary && binary.ok) {
      engine = "ripgrep"
    } else {
      engine = "builtin-js"
      if (kind === "grep" && !input.literal) new RegExp(input.pattern, "u")
      if (wantsRg) results.fallback("ripgrep unavailable")
    }
    const rgBinary = binary && binary.ok ? binary.binary : undefined
    check()
    await authorizedSearch(kind, input, { sessionID: "pi", agent: "pi", messageID: callId, id: callId }, cwd, cwd, {
      realpath: fast.realpath,
      stat: fast.stat,
      async *list(path) {
        check()
        const dir = await opendir(path, { bufferSize: 32 })
        try {
          while (true) {
            check()
            const entry = await dir.read()
            if (!entry) break
            yield entry.name
          }
        } finally { await dir.close() }
      },
      // Worker reads cannot revalidate host grants after opening the handle.
      read: (path, info, recheck) => recheck ? baseRead(path, info, recheck) : fast.read(path, info),
      assert, check, signal, matcher: js,
      async grep(files, remaining, emit, complete) {
        check()
        if (!results.nativeUsed) engine = "builtin-js"
        for (const [i, bytes] of files.entries()) {
          check()
          let failure: string | undefined
          const rows = await js.run(bytes, { ...input, limit: remaining() }, { signal, onNotice: message => { failure = message } })
          if (failure) throw new Error(failure)
          for (const row of rows) emit(i, row)
          complete()
        }
      },
      globalIgnore: { home: (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) ?? "", xdg: process.env.XDG_CONFIG_HOME },
      native: rgBinary ? {
        process: nativeProcess,
        entries: path => readdir(path, { withFileTypes: true }),
        grep: args => nativeGrep({ ...args, binary: rgBinary, js, stat: baseStat, realpath }),
        files: async args => {
          await nativeFiles({ ...args, binary: rgBinary, stat: baseStat, realpath })
        },
      } : undefined,
    }, results)
    check()
  }
  let rejectAbort!: () => void
  const cancelled = new Promise<never>((_, reject) => { rejectAbort = () => reject(signal.reason) })
  signal.addEventListener("abort", rejectAbort, { once: true })
  let failure: Error | undefined
  let fastResult: ReturnType<ReturnType<typeof createFastSearchSeams>["snapshot"]> | undefined
  try {
    await Promise.race([execute(), cancelled])
  } catch (e) {
    if (!(e instanceof SearchLimit)) failure = signal.reason ?? (e instanceof Error ? e : new Error(String(e)))
  } finally {
    try { fast.dispose() } catch { /* metadata snapshot below still runs */ }
    clearTimeout(timer); external?.removeEventListener("abort", abort)
    signal.removeEventListener("abort", rejectAbort)
    controller.abort()
  }
  let engineSlotReleased = false
  const releaseSlot = () => {
    if (slot && !engineSlotReleased) {
      engineSlotReleased = true
      releaseEngineSlot()
    }
  }
  const otherCleanup = Promise.allSettled([js.terminate(), fast.drain()])
  const nativeFinal = nativeProcess.stopAll().then(async drain => {
    if (!drain.idle) await nativeProcess.whenIdle()
    return nativeProcess.waitForIdle(0)
  })
  const released = Promise.all([otherCleanup, nativeFinal]).then(([other, nativeDrain]) => {
    if (other.some(item => item.status === "rejected")) {
      failure ??= new Error("Search engine cleanup failed")
    }
    if (!nativeDrain.idle) return false
    if (nativeDrain.failures.length > 0 && !failure) {
      failure = new Error(`Native ripgrep exited abnormally (${nativeDrain.failures.length} failures)`)
    }
    releaseSlot()
    return true
  }, () => false)
  let grace: ReturnType<typeof setTimeout> | undefined
  const confirmed = await Promise.race([released, new Promise<false>(resolve => { grace = setTimeout(() => resolve(false), 1750) })])
  clearTimeout(grace)
  if (!confirmed) failure ??= new Error("Search engine did not confirm shutdown")
  try { fastResult = fast.snapshot() } catch { fastResult = undefined }
  // Cleanup aborts the run signal even on success. Use it only as the grant
  // key here; revoked results must not escape through partial error output.
  try { assert.checkAuthorization?.(signal) } catch (error) {
    results.records.length = 0
    failure ??= error instanceof Error ? error : new Error(String(error))
  }
  const status = !confirmed ? "unconfirmed" : failure instanceof SearchStopped ? (failure.kind === "aborted" ? "cancelled" : "timeout") : failure ? "failed" : undefined
  const result = results.result(engine, started, timeoutMs, status, failure?.message)
  if (fastResult) Object.assign(result.metadata, { ...fastResult })
  if (searchResultChannel.hasSubscribers) {
    searchResultChannel.publish({ callId, kind, metadata: structuredClone(result.metadata) })
  }
  if (failure) {
    const error = failure instanceof SearchStopped ? failure : new Error(result.content, { cause: failure })
    throw Object.assign(error, { result, message: result.content })
  }
  return result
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
      description: kind === "grep"
        ? 'Search file contents by regex or literal. Prefer a narrow path and file type, e.g. path="src", glob="*.ts", literal=true. Links followed by default; external targets are subject to the search permission policy. 30s total; partial results may not exhaust the tree.'
        : 'Locate filenames by glob before reading contents, e.g. path="src", pattern="**/*.ts". Narrow the directory first. Links followed by default; external targets are subject to the search permission policy. 30s total; partial results may not exhaust the tree.',
      parameters: schema,
      async execute(id, params, signal, _update, ctx: ExtensionToolContext) {
        const access = searchPermission({
          project: ctx.cwd, sessionId: ctx.sessionManager?.getSessionId?.() ?? "", principal: "main",
          permissionOwner: permissionOwnerFromContext(ctx),
          action: kind === "grep" ? "grep" : "glob",
          query: {
            pattern: params.pattern,
            path: params.path ?? ".",
            glob: params.glob ?? "",
            literal: params.literal === true,
            caseSensitive: params.ignoreCase !== true,
            hidden: params.hidden !== false,
            follow: params.follow !== false,
            limit: params.limit ?? null,
            context: kind === "grep" ? params.context ?? null : null,
          },
          owner: signal,
          ask: ctx.hasUI ? (resources, signal, purpose) => ctx.ui.confirm("Allow external search?", searchPrompt(resources, purpose), { signal }) : undefined,
        })
        const format = (result: Awaited<ReturnType<typeof runForgeSearch>>) => ({
          content: [{ type: "text" as const, text: result.content }], details: { ...result.metadata, output: result.output },
        })
        try {
          return format(await runForgeSearch(kind === "grep" ? "grep" : "glob", { pattern: params.pattern, path: params.path, include: params.glob, literal: params.literal, caseSensitive: !params.ignoreCase, hidden: params.hidden, follow: params.follow, limit: params.limit, ...(kind === "grep" && params.context !== undefined ? { context: params.context } : {}) }, ctx.cwd, id, access.assert, access.signal))
        } catch (error) {
          const result = (error as { result?: Parameters<typeof format>[0] }).result
          if (!result) throw error
          return { ...format(result), isError: true }
        }
      },
    })
  }
}
