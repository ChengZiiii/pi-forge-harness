// Native ripgrep driver (change use-native-ripgrep-search): rg performs
// traversal and matching itself for ordinary trees; find uses `rg --files`.
// Authorization/link preflight stays in search-authorized; this module only
// runs after those checks chose the native path. Every argv is an explicit
// argument vector (never a shell string), stdout is streamed and bounded
// (oversized JSON events feed the existing structural worker tokenizer), and
// early stop kills the child immediately.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { basename, isAbsolute, relative, resolve, sep } from "node:path"
import { GIT_EXCLUSION_GLOB } from "./search-core.js"
import type { SearchInput, SearchMatch } from "./search-types.js"
import { SearchLimit, type SearchResults } from "./search-results.js"
import { MAX_WALK_ENTRIES } from "./search-js.js"
import type { JsGrepEngine } from "./search-worker.js"

type SeamValue<T> = T | Promise<T>

export type NativeInfo = {
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
  size?: number
  ino?: bigint
  dev?: bigint
}

export interface NativeGrepDeps {
  process?: NativeSearchProcess
  binary: string
  root: string
  logicalRoot: string
  rootIdentity: { dev?: bigint; ino?: bigint }
  hidden: boolean
  input: SearchInput
  include?: RegExp
  results: SearchResults
  check(): void
  signal: AbortSignal
  js: JsGrepEngine
  stat(path: string): SeamValue<NativeInfo>
  realpath(path: string): SeamValue<string>
  seen: Set<string>
  globalRules: boolean
  singleFile: boolean
}

export interface NativeFilesDeps {
  process?: NativeSearchProcess
  binary: string
  root: string
  logicalRoot: string
  rootIdentity: { dev?: bigint; ino?: bigint }
  hidden: boolean
  input: SearchInput
  seen?: Set<string>
  filter?: RegExp
  results: SearchResults
  check(): void
  signal: AbortSignal
  stat(path: string): SeamValue<NativeInfo>
  realpath(path: string): SeamValue<string>
}

export interface NativeProcessClose {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface NativeSearchProcessHandle {
  child: ChildProcessWithoutNullStreams
  closed: Promise<NativeProcessClose>
  isClosed(): boolean
  closeResult(): NativeProcessClose | undefined
  intentionallyStopped(): boolean
  binaries(): number
  stderr(): string
  failure(): Error | undefined
  kill(): void
}

type Spawned = NativeSearchProcessHandle

export interface NativeProcessFailure {
  code: number | null
  signal: NodeJS.Signals | null
  error?: string
}

export interface NativeSearchDrain {
  complete: boolean
  idle: boolean
  active: number
  failures: NativeProcessFailure[]
}

async function checkRootBeforeLaunch(root: string, expected: { dev?: bigint; ino?: bigint }, stat: (path: string) => SeamValue<NativeInfo>, realpath: (path: string) => SeamValue<string>): Promise<void> {
  const [info, canonical] = await Promise.all([stat(root), realpath(root)])
  if (!info.isDirectory() || info.isSymbolicLink() || info.ino !== expected.ino || info.dev !== expected.dev || canonical !== root) {
    throw new Error("Authorized search root changed before native traversal")
  }
}

function launch(binary: string, args: string[], spawnFn: typeof spawn = spawn, cwd?: string): Spawned {
  const child = spawnFn(binary, args, { windowsHide: true, ...(cwd ? { cwd } : {}), stdio: ["ignore", "pipe", "pipe"] }) as unknown as ChildProcessWithoutNullStreams
  let stderr = ""
  let failure: Error | undefined
  let closedState: NativeProcessClose | undefined
  // JSON omits end events for binary files without matches. Count rg's
  // binary diagnostics incrementally, without retaining paths or debug logs.
  let binaries = 0, pending = ""
  const decoder = new StringDecoder("utf8")
  child.stderr.on("data", (chunk: Buffer) => {
    const lines = (pending + decoder.write(chunk)).split(/\r?\n/)
    pending = lines.pop()!.slice(-65536)
    for (const line of lines) {
      if (/^rg: DEBUG\|grep_printer::json\|.*: ignoring .*: found binary data at offset \d+$/.test(line)) binaries++
      else if (!line.startsWith("rg: TRACE|") && !line.startsWith("rg: DEBUG|") && stderr.length < 4096) stderr += line.slice(0, 4096) + "\n"
    }
  })
  child.on("error", error => { failure ??= error })
  const closed = new Promise<NativeProcessClose>(resolveClose => child.once("close", (code, signal) => {
    closedState = { code, signal }
    resolveClose(closedState)
  }))
  let escalate: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  return {
    child,
    closed,
    isClosed: () => closedState !== undefined,
    closeResult: () => closedState,
    intentionallyStopped: () => stopped,
    binaries: () => binaries,
    stderr: () => stderr || pending,
    failure: () => failure,
    kill() {
      // close may already have fired while its promise continuation is still
      // queued; in that case a later cleanup kill must not rewrite an abnormal
      // natural exit as intentional.
      if (closedState) return
      let sent = false
      try { sent = child.kill() } catch { /* already gone */ }
      if (!sent) return
      stopped = true
      if (!escalate) {
        escalate = setTimeout(() => { try { child.kill("SIGKILL") } catch { /* already gone */ } }, 250)
        escalate.unref?.()
      }
    },
  }
}

/** A single search owns every native rg child it starts. `stopAll` is the
 * finally-path hook for the caller; false means a child outlived the bound. */
export class NativeSearchProcess {
  private readonly active = new Set<Spawned>()
  private readonly all = new Set<Spawned>()
  private readonly idleWaiters = new Set<() => void>()
  private stopping = false
  constructor(private readonly spawnFn: typeof spawn = spawn) {}
  get runningCount(): number { return this.active.size }
  launch(binary: string, args: string[], cwd?: string): NativeSearchProcessHandle {
    if (this.stopping) throw new Error("Native search process is stopping")
    const process = launch(binary, args, this.spawnFn, cwd)
    this.active.add(process)
    this.all.add(process)
    void process.closed.then(() => {
      this.active.delete(process)
      if (this.active.size === 0) {
        for (const resolveIdle of this.idleWaiters) resolveIdle()
        this.idleWaiters.clear()
      }
    })
    return process
  }
  /** Seal the controller before stopping children; no later launch can race
   * the shutdown snapshot. */
  async stopAll(boundMs = 1250): Promise<NativeSearchDrain> {
    this.stopping = true
    for (const process of this.active) process.kill()
    return this.waitForIdle(boundMs)
  }
  /** Resolve only after every currently tracked child has emitted `close`.
   * This is event-driven and intentionally has no timeout or polling. */
  whenIdle(): Promise<void> {
    if (this.active.size === 0) return Promise.resolve()
    return new Promise(resolveIdle => this.idleWaiters.add(resolveIdle))
  }
  async waitForIdle(boundMs = 1250): Promise<NativeSearchDrain> {
    const current = [...this.active]
    let timer: ReturnType<typeof setTimeout> | undefined
    if (current.length) {
      await Promise.race([
        Promise.all(current.map(process => process.closed)),
        new Promise<void>(resolveBound => { timer = setTimeout(resolveBound, boundMs); timer.unref?.() }),
      ])
    }
    if (timer) clearTimeout(timer)
    const failures: NativeProcessFailure[] = [...this.all].flatMap(process => {
      if (!process.isClosed()) return [{ code: null, signal: null, error: "process close unconfirmed" }]
      const close = process.closeResult()
      if (!close) return [{ code: null, signal: null, error: "process close status unknown" }]
      const error = process.failure()?.message
      if (error) return [{ code: close.code, signal: close.signal, error }]
      if (process.intentionallyStopped()) {
        if (close.signal === "SIGTERM" || close.signal === "SIGKILL") return []
        return [{ code: close.code, signal: close.signal, error: "stopped process did not close by a stop signal" }]
      }
      if (close.signal !== null || (close.code !== 0 && close.code !== 1)) {
        return [{ code: close.code, signal: close.signal, error: "process exited abnormally" }]
      }
      return []
    })
    const idle = this.active.size === 0
    const complete = idle && failures.length === 0
    return { complete, idle, active: this.active.size, failures }
  }
}

async function closeBound(sp: Spawned, ms = 1000): Promise<NativeProcessClose | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const result = await Promise.race([
    sp.closed,
    new Promise<undefined>(resolveBound => { timer = setTimeout(() => resolveBound(undefined), ms); timer.unref?.() }),
  ])
  if (timer) clearTimeout(timer)
  return result
}

const decodePart = (part: any): string =>
  part?.text != null ? String(part.text) : Buffer.from(String(part?.bytes ?? ""), "base64").toString("utf8")

const capText = (text: string) => text.length > 2000 ? text.slice(0, 2000) + "..." : text

function mapMatch(data: any): SearchMatch {
  const subs = Array.isArray(data.submatches) ? data.submatches.slice(0, 100) : []
  return {
    line: typeof data.line_number === "number" ? data.line_number : 0,
    offset: typeof data.absolute_offset === "number" ? data.absolute_offset : 0,
    text: capText(decodePart(data.lines)),
    submatches: subs.map((m: any) => ({
      text: capText(decodePart(m.match)),
      start: m.start,
      end: m.end,
    })),
  }
}

type ParsedEvent =
  | { type: "begin"; path: string }
  | { type: "match"; path: string; match: SearchMatch }
  | { type: "context"; path: string; line: number; text: string }
  | { type: "end"; path: string; binaryOffset: number | null }
  | { type: "summary"; searches?: number }

function parseEvent(bytes: Buffer): ParsedEvent {
  let ev: any
  try { ev = JSON.parse(bytes.toString("utf8")) } catch { throw new Error("Invalid ripgrep event") }
  const data = ev?.data
  if (ev?.type === "match") {
    if (!data?.path || !data?.lines || typeof data.line_number !== "number" || typeof data.absolute_offset !== "number") {
      throw new Error("Invalid ripgrep event")
    }
    return { type: "match", path: decodePart(data.path), match: mapMatch(data) }
  }
  if (ev?.type === "context") {
    if (!data?.path || !data?.lines || typeof data.line_number !== "number") throw new Error("Invalid ripgrep event")
    return { type: "context", path: decodePart(data.path), line: data.line_number, text: decodePart(data.lines) }
  }
  if (ev?.type === "begin" && data?.path) return { type: "begin", path: decodePart(data.path) }
  if (ev?.type === "end" && data?.path) {
    const offset = typeof data.binary_offset === "number" ? data.binary_offset : null
    return { type: "end", path: decodePart(data.path), binaryOffset: offset }
  }
  if (ev?.type === "summary") {
    const searches = typeof data?.stats?.searches === "number" ? data.stats.searches : undefined
    return { type: "summary", searches }
  }
  return { type: "summary" }
}

// Oversized events are tokenized by the worker; path/type live at the head of
// the event (before any huge line body) and are extracted from the bounded
// prefix with JSON string unescaping.
function parseOversizedHead(prefix: Buffer): { type: string; path: string } {
  const text = prefix.toString("utf8")
  const typeMatch = /"type"\s*:\s*"([a-zA-Z0-9_-]+)"/.exec(text.slice(0, 200))
  const type = typeMatch?.[1] ?? ""
  const readField = (field: "text" | "bytes"): string | undefined => {
    const re = new RegExp(`"path"\\s*:\\s*\\{\\s*"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`)
    const m = re.exec(text)
    if (!m) return undefined
    try { return JSON.parse(`"${m[1]}"`) as string } catch { return undefined }
  }
  let path = readField("text")
  const b64 = readField("bytes")
  if (path === undefined && b64 !== undefined) path = Buffer.from(b64, "base64").toString("utf8")
  if (!type || path === undefined) throw new Error("Incomplete oversized ripgrep event")
  return { type, path }
}

async function* nativeEvents(sp: Spawned, js: JsGrepEngine): AsyncGenerator<ParsedEvent> {
  const FEED_BYTES = 64 * 1024
  let pieces: Buffer[] = []
  let size = 0
  let id: number | undefined
  let prefix: Buffer | undefined
  for await (const chunk of sp.child.stdout as AsyncIterable<Buffer>) {
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start)
      const available = (lf === -1 ? chunk.length : lf) - start
      const take = Math.min(available, FEED_BYTES - size)
      const part = chunk.subarray(start, start + take)
      pieces.push(part)
      size += part.length
      start += take
      const completeLine = lf !== -1 && start === lf
      const inline = id === undefined && completeLine && size < FEED_BYTES
      if (inline) {
        const bytes = Buffer.concat(pieces, size)
        pieces = []
        size = 0
        yield parseEvent(bytes)
      } else if (completeLine || size === FEED_BYTES) {
        const bytes = Buffer.concat(pieces, size)
        pieces = []
        size = 0
        const open = id === undefined
        if (open) {
          id = js.openRgStream()
          prefix = bytes
        }
        const row = await js.rgFeed(id!, bytes, completeLine, open)
        if (completeLine) {
          const head = parseOversizedHead(prefix ?? bytes)
          js.rgStreamCancel(id!)
          id = undefined
          prefix = undefined
          if (row) {
            const r = row as SearchMatch & { context?: boolean }
            if (head.type === "match") {
              yield { type: "match", path: head.path, match: { line: r.line, offset: r.offset, text: r.text, submatches: r.submatches } }
            } else if (head.type === "context") {
              yield { type: "context", path: head.path, line: r.line, text: r.text }
            } else if (head.type === "begin") {
              yield { type: "begin", path: head.path }
            } else if (head.type === "end") {
              yield { type: "end", path: head.path, binaryOffset: null }
            }
          }
        }
      }
      if (completeLine) start++
      else if (take === 0) throw new Error("Invalid ripgrep event stream state")
    }
  }
  if (id !== undefined || size > 0) throw new Error("Incomplete ripgrep event")
}

const normalizeContext = (raw: string): string => {
  let text = raw.replace(/\r?\n$/, "").replace(/\r$/, "")
  if (text.length > 2000) text = text.slice(0, 2000) + "..."
  return text
}

async function settleNative(sp: Spawned, signal: AbortSignal, stoppedByUs: boolean): Promise<void> {
  const close = await closeBound(sp, stoppedByUs ? 1000 : 5000)
  if (signal.aborted) signal.throwIfAborted()
  const error = sp.failure()
  if (error) throw error
  if (!close) throw new Error("ripgrep close status unconfirmed")
  if (sp.intentionallyStopped()) {
    if (close.signal === "SIGTERM" || close.signal === "SIGKILL") return
    throw new Error("ripgrep early-stop signal was unexpected")
  }
  if (close.signal !== null) throw new Error("ripgrep exited by signal")
  if (close.code === 2) throw new Error(sp.stderr().trim().slice(0, 400) || "ripgrep failed")
  if (close.code !== 0 && close.code !== 1) throw new Error("ripgrep returned unknown exit status")
}

// rg groups each file's JSON events. Only matching paths need an identity
// lookup. A sliding window emits matches once their trailing context arrived.
export async function nativeGrep(deps: NativeGrepDeps): Promise<void> {
  const { input, results, check, signal, root, seen } = deps
  results.visitedExact = false
  results.binaryExact = false
  const radius = input.context ?? 0
  const args = ["--no-config", "--json", "--line-buffered", "--debug", "--no-ignore-exclude",
    ...(!deps.globalRules ? ["--no-ignore-global", "--no-require-git"] : []),
    ...(deps.hidden ? ["--hidden"] : []), GIT_EXCLUSION_GLOB,
    ...(!deps.singleFile && input.include && /^\*\.[A-Za-z0-9_-]+$/.test(input.include) ? ["--type-add", `forge:${input.include}`, "--type", "forge"] : []),
    ...(input.literal ? ["--fixed-strings"] : []), ...(input.caseSensitive === false ? ["--ignore-case"] : []),
    ...(radius ? ["--context", String(radius)] : []),
    ...(results.limit <= 10 ? ["--threads", "1"] : []), "-e", input.pattern, "--", root]
  if (!deps.singleFile) await checkRootBeforeLaunch(root, deps.rootIdentity, deps.stat, deps.realpath)
  check()
  const sp = (deps.process ?? new NativeSearchProcess()).launch(deps.binary, args, deps.singleFile ? undefined : root)
  const abort = () => sp.kill()
  signal.addEventListener("abort", abort, { once: true })
  let active: string | undefined
  let binary = false
  const history: { line: number; text: string }[] = []
  const pending: SearchMatch[] = []
  function flush(through: number) {
    while (pending.length && pending[0]!.line + radius <= through) {
      const row = pending.shift()!
      results.add(active!, row, undefined, radius ? history.filter(h => h.line !== row.line && Math.abs(h.line - row.line) <= radius) : undefined)
    }
  }
  let summary = false
  try {
    for await (const e of nativeEvents(sp, deps.js)) {
      check()
      if (e.type === "summary") {
        if (e.searches !== undefined) { results.scanned = e.searches; summary = true }
      } else if (e.type === "begin") {
        results.visited++
        const abs = resolve(root, e.path)
        const rel = relative(root, abs)
        if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) throw new Error("ripgrep path outside search scope")
        if (deps.include && !deps.include.test(deps.singleFile ? basename(abs) : rel.split(sep).join("/"))) continue
        let info: NativeInfo
        try { info = await deps.stat(abs) } catch (error) {
          check()
          const code = (error as NodeJS.ErrnoException).code
          if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR") { results.skip(abs, code); continue }
          throw error
        }
        check()
        if (!info.isFile() || info.isSymbolicLink()) { results.skip(abs, "path changed"); continue }
        const key = info.ino && info.dev !== undefined ? `${info.dev}:${info.ino}` : abs
        if (seen.has(key)) { results.duplicates++; continue }
        seen.add(key)
        active = abs
      } else if (e.type === "end") {
        if (binary || e.binaryOffset !== null) {
          results.binary++
          pending.length = 0
          if (active) results.discardCurrentFile(active)
        } else flush(Infinity)
        binary = false
        results.scanned++
        active = undefined
        history.length = 0
      } else if (active) {
        const row = e.type === "match" ? e.match : e
        // Explicit filenames use rg's convert mode rather than directory
        // quit mode. Never emit a NUL-bearing record, even at limit one.
        if (row.text.includes(String.fromCharCode(0))) binary = true
        if (binary) continue
        flush(row.line - 1)
        if (radius) {
          history.push({ line: row.line, text: normalizeContext(row.text) })
          if (history.length > 2 * radius + 1) history.shift()
        }
        if (e.type === "match") pending.push(e.match)
        flush(row.line)
      }
    }
    await settleNative(sp, signal, false)
    if (!summary || active) throw new Error("Incomplete ripgrep event stream")
    results.binaryExact = !deps.singleFile || results.binary > 0
  } finally {
    signal.removeEventListener("abort", abort)
    if (!sp.isClosed()) { sp.kill(); await closeBound(sp) }
    results.binary += sp.binaries()
  }
}

export async function nativeFiles(deps: NativeFilesDeps): Promise<void> {
  const { input, results, check, signal } = deps
  const args = [
    "--no-config", "--files", "--null",
    ...(deps.hidden ? ["--hidden"] : []),
    "--no-ignore", "--line-buffered",
    ...(results.limit <= 10 ? ["--threads", "1"] : []),
    GIT_EXCLUSION_GLOB,
    "--", deps.root,
  ]
  await checkRootBeforeLaunch(deps.root, deps.rootIdentity, deps.stat, deps.realpath)
  deps.check()
  if (signal.aborted) deps.check()
  const sp = (deps.process ?? new NativeSearchProcess()).launch(deps.binary, args, deps.root)
  const onAbort = () => sp.kill()
  signal.addEventListener("abort", onAbort, { once: true })
  if (signal.aborted) onAbort()
  const seen = deps.seen ?? new Set<string>()
  let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0)
  let stopped = false
  const within = (base: string, path: string) => {
    const rel = relative(base, path)
    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
  }
  const handleLine = async (bytes: Buffer) => {
    const raw = bytes.toString("utf8").replace(/\r$/, "")
    if (!raw) return
    check()
    if (++results.visited > MAX_WALK_ENTRIES) results.stop("native traversal limit reached")
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(deps.root, raw)
    if (!within(deps.root, abs)) throw new Error("rg --files emitted a path outside the authorized root")
    const rel = relative(deps.logicalRoot, abs)
    const relSlash = rel.split(sep).join("/")
    if (relSlash.split("/").some(part => part === ".git" || (process.platform === "win32" && part.toLowerCase() === ".git"))) return
    if (deps.filter && !deps.filter.test(relSlash)) return
    let info: NativeInfo
    try {
      info = await deps.stat(abs)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { results.skip(abs, "path changed"); return }
      throw error
    }
    check()
    if (!info.isFile() || info.isSymbolicLink()) { results.skip(abs, "path changed"); return }
    const key = info.ino !== undefined ? `${info.dev}:${info.ino}` : String(await deps.realpath(abs))
    if (seen.has(key)) { results.duplicates++; return }
    seen.add(key)
    results.scanned++
    results.add(abs)
  }
  let completed = false
  try {
    outer: for await (const chunk of sp.child.stdout as AsyncIterable<Buffer>) {
      check()
      pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk
      let start = 0
      for (;;) {
        const lf = pending.indexOf(0, start)
        if (lf === -1) break
        const lineBytes = pending.subarray(start, lf)
        start = lf + 1
        try {
          await handleLine(lineBytes)
        } catch (error) {
          if (error instanceof SearchLimit) { stopped = true; break outer }
          throw error
        }
        check()
      }
      pending = start > 0 ? Buffer.from(pending.subarray(start)) : pending
      if (pending.length > 1024 * 1024) throw new Error("rg --files line exceeded bound")
    }
    if (!stopped && pending.length > 0) {
      try { await handleLine(pending) } catch (error) {
        if (error instanceof SearchLimit) stopped = true
        else throw error
      }
    }
    if (stopped) {
      sp.kill()
      const close = await closeBound(sp)
      if (!close) throw new Error("ripgrep early-stop shutdown unconfirmed")
      if (sp.failure()) throw new Error(`ripgrep early-stop failed: ${sp.failure()!.message}`)
      if (sp.intentionallyStopped()) {
        if (close.signal !== "SIGTERM" && close.signal !== "SIGKILL") throw new Error("ripgrep early-stop shutdown did not use a stop signal")
      } else if (close.signal !== null || (close.code !== 0 && close.code !== 1)) {
        throw new Error("ripgrep early-stop natural exit was abnormal")
      }
    } else {
      const close = await closeBound(sp, 5000)
      if (signal.aborted) check()
      const error = sp.failure()
      if (error) throw error
      if (!close) throw new Error("ripgrep close status unconfirmed")
      if (close.signal !== null) throw new Error("ripgrep exited by signal")
      if (close.code === 2) throw new Error(sp.stderr().trim().slice(0, 400) || "ripgrep failed")
      if (close.code !== 0 && close.code !== 1) throw new Error("ripgrep returned unknown exit status")
    }
    completed = true
  } finally {
    signal.removeEventListener("abort", onAbort)
    if (!completed) {
      sp.kill()
      await closeBound(sp, 500)
    }
  }
}
