// Local search traversal; all filesystem and permission operations are injected.
// fix-search-server-blocking: the seams are async-tolerant (`T | Promise<T>` —
// `await` accepts both, so the historical sync fake seams in tests keep
// working), the walker checks an AbortSignal between entries, file READ+MATCH
// work runs through a bounded per-call limiter with process-wide budget
// (src/search-pool.ts), and every admission boundary yields the event loop.
// All authorization/identity/bytes-only semantics are unchanged.
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from "node:path"
import { setImmediate as setImmediateTick } from "node:timers"
import { globToRegExp, matchGlob, strictGlobToRegExp, MAX_WALK_ENTRIES, MAX_FILE_BYTES } from "./search-js.js"
import { createScanLimiter, type ScanLimiter } from "./search-pool.js"

export type SearchKind = "grep" | "glob"
export const MAX_SEARCH_RESULTS = 5000
export const MAX_SEARCH_OUTPUT_BYTES = 256 * 1024
export interface SearchInput { pattern: string; path?: string; include?: string; literal?: boolean; caseSensitive?: boolean; hidden?: boolean; follow?: boolean; limit?: number; context?: number }
export interface SearchInvocation { sessionID: string; agent: string; messageID: string; id: string }
export interface SearchMatch { line: number; offset: number; text: string; submatches: { text: string; start: number; end: number }[] }

/** A seam may be synchronous (historical fakes) or async (the live wiring). */
export type SeamValue<T> = T | Promise<T>

/** Typed settlement for a canceled or timed-out search — NEVER folded into a
 * successful result; the wiring catches this and settles the call visibly. */
export class SearchStopped extends Error {
  kind: "aborted" | "timed_out"
  constructor(kind: "aborted" | "timed_out") {
    super(kind === "aborted" ? "Search aborted" : "Search timed out")
    this.name = "SearchStopped"
    this.kind = kind
  }
}

export interface SearchSeams {
  realpath(path: string): SeamValue<string>
  stat(path: string): SeamValue<{ isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; size?: number }>
  list(path: string): SeamValue<string[]>
  read(path: string): SeamValue<Buffer>
  assert(input: unknown): Promise<void>
  /** The third argument is the disclosure sink: engine-branch notices (js
   * worker skips, deadline skips) flow into the SAME collection as the
   * walker's own disclosures and land in the result content before the
   * engine footnote — one channel, never a disconnected side array. */
  grep?(bytes: Buffer, input: SearchInput, onNotice?: (line: string) => void): SeamValue<SearchMatch[]>
  glob?(pattern: string, paths: string[]): SeamValue<boolean[]>
  engine?(): string
  /** Cancellation surface: checked between walk entries, before/after reads,
   * after permission asserts, and before the native delegate. Engine
   * subprocess termination is owned by the wiring that created the children,
   * which listens on the SAME signal. */
  signal?: AbortSignal
  globalIgnore?: { home: string; xdg?: string; parseConfig?(bytes: Buffer): string | undefined }
  /** Receives the combined search signal: a native delegate that returns
   * after an abort must not be presented as a completed search — the wiring
   * re-checks the signal on return and settles aborted. */
  delegateNative?(signal?: AbortSignal): Promise<unknown>
  /** Off-loop matcher (review round 3): pre-compiled (src, flags) regex
   * tests run on the serialized matcher worker. The host compiles every
   * pattern with its own globToRegExp/strictGlobToRegExp — only the compiled
   * source crosses, so there is no second glob implementation to drift.
   * Throws on worker unavailability: the walker propagates the LOUD query
   * error (review round 4: no host fallback, never an over-inclusive success
   * that could contain unauthorized ignored paths) — it NEVER re-runs the
   * user regex in-process. */
  matcher?: { matchBatch(tests: { src: string; flags: string; subject: string }[]): Promise<boolean[]> }
}
const slash = (s: string) => s.split(sep).join("/")
const contains = (root: string, path: string) => { const r = relative(root, path); return r === "" || (!isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep)) }
const git = (p: string) => slash(p).split("/").some(part => part === ".git" || (process.platform === "win32" && part.toLowerCase() === ".git"))
export function ambiguousSearchPath(path: string): boolean {
  // Machine-qualified paths, shell home expansion and Windows device paths are
  // not interpreted locally. Never try to guess the host's machine registry.
  return path.startsWith("~") || /^\\\\[?.]\\/.test(path) || (process.platform === "win32" && /^\/(?:[a-z]:?|cygdrive\/[a-z]|mnt\/[a-z])(?:\/|$)/i.test(path)) || /^[^/\\:]+:/.test(path) && !(process.platform === "win32" && /^[a-z]:[/\\]/i.test(path))
}
// ripgrep looks for a single non-whitespace excludesFile token, independent
// of the INI section. Delegate ambiguous syntax rather than interpreting it
// using Git's different, more permissive config grammar.
export function parseGlobalExcludes(bytes: Buffer): string | undefined {
  for (const line of bytes.toString("utf8").split(String.fromCharCode(10))) {
    const value = line.trim()
    if (/^[#;]/.test(value) || !/excludesfile/i.test(value)) continue
    const match = /^excludesfile\s*=\s*(?:"([^"\s]+)"|([^"\s]+))$/i.exec(value)
    if (!match) throw new Error("Ambiguous global ignore config")
    const path = match[1] ?? match[2]
    if (path.includes("~") && !(path.startsWith("~/") && !path.slice(1).includes("~"))) throw new Error("Ambiguous global ignore tilde expansion")
    return path
  }
  return undefined
}

/**
 * In-process jsGrep with a time budget. Behavior is byte-identical to jsGrep
 * for unexceeded budgets; a hit budget stops further LINES (the work between
 * regex calls is bounded and disclosed — see src/search-worker.ts for why the
 * worker-isolated branch, not this one, is the containment for a single
 * pathological regex call).
 */
export function jsGrepBounded(bytes: Buffer, input: SearchInput, budgetMs: number): { matches: SearchMatch[]; exceeded: boolean } {
  const deadline = Date.now() + budgetMs
  const result: SearchMatch[] = []
  const limit = Math.min(input.limit ?? 100, MAX_SEARCH_RESULTS)
  if (bytes.subarray(0, 8192).includes(0)) return { matches: result, exceeded: false }
  const pattern = input.literal ? input.pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : input.pattern
  const regex = new RegExp(pattern, input.caseSensitive === false ? "giu" : "gu")
  const lines = bytes.toString("utf8").match(/[^\n]*\n|[^\n]+$/g) ?? []
  let offset = 0
  for (let i = 0; i < lines.length; i++) {
    if (result.length >= limit) return { matches: result, exceeded: false }
    if (Date.now() > deadline) return { matches: result, exceeded: true }
    const text = lines[i]!
    const body = text.replace(/\r?\n$/, "")
    const submatches: SearchMatch["submatches"] = []
    for (const m of body.matchAll(regex)) {
      const start = Buffer.byteLength(body.slice(0, m.index))
      submatches.push({ text: m[0], start, end: start + Buffer.byteLength(m[0]) })
      if (submatches.length === 100) break
    }
    if (submatches.length) result.push({ line: i + 1, offset, text: text.length > 2000 ? text.slice(0, 2000) + "..." : text, submatches })
    offset += Buffer.byteLength(text)
  }
  return { matches: result, exceeded: false }
}

export function jsGrep(bytes: Buffer, input: SearchInput): SearchMatch[] {
  const { matches } = jsGrepBounded(bytes, input, Number.POSITIVE_INFINITY)
  return matches
}

const yieldLoop = (): Promise<void> => new Promise(resolve => setImmediateTick(resolve))

export async function authorizedSearch(kind: SearchKind, input: SearchInput, invocation: SearchInvocation, directory: string, project: string, seams: SearchSeams) {
  const source = { type: "tool", messageID: invocation.messageID, id: invocation.id }
  const permission = { sessionID: invocation.sessionID, agent: invocation.agent, source }
  if (!invocation.sessionID || !invocation.agent || !invocation.messageID || !invocation.id) throw new Error("Search invocation context unavailable")
  const signal = seams.signal
  const stopped = () => signal?.aborted === true
  const checkStopped = () => { if (stopped()) throw new SearchStopped("aborted") }
  // Independent cancellation settlement (review round 3): a raced operation
  // settles the MOMENT the signal fires — it never waits for the underlying
  // host operation (a pending permission ask, a delegate, a full drain) to
  // resolve on its own. Each call owns its listener and removes it in its
  // own finally — no leaked listeners on any exit path.
  const raceAbort = async <T>(p: SeamValue<T>): Promise<T> => {
    if (!signal) return await p
    if (signal.aborted) throw new SearchStopped("aborted")
    let fire: () => void
    const settled = new Promise<void>(resolve => { fire = resolve })
    const listener = () => fire()
    signal.addEventListener("abort", listener, { once: true })
    try {
      return await Promise.race([
        Promise.resolve(p),
        settled.then((): T => { throw new SearchStopped("aborted") }),
      ])
    } finally {
      signal.removeEventListener("abort", listener)
    }
  }
  const path = kind === "glob" && (input.path === "undefined" || input.path === "null") ? undefined : input.path
  if (path && ambiguousSearchPath(path)) throw new Error("Search path cannot be resolved in the local environment")
  if ((kind === "grep" && !input.pattern) || (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1))) throw new Error("Invalid search input")
  if (input.context !== undefined && (!Number.isSafeInteger(input.context) || input.context < 0)) throw new Error("Invalid search context")
  if (kind === "grep" && input.context !== undefined && input.context !== 0) throw new Error("context lines are not supported by Forge grep; rerun without context and read the matched file explicitly")
  if (kind === "glob") strictGlobToRegExp(input.pattern)
  if (input.include) strictGlobToRegExp(input.include)
  // The include pattern is compiled ONCE with this host's own converter; the
  // compiled source crosses to the matcher worker (never user regex on-loop).
  const includeRe = kind === "grep" && input.include ? globToRegExp(input.include) : null
  const root = resolve(directory, path ?? ".")
  const checked = new Set<string>(), outside = new Set<string>(), skipped = new Set<string>()
  const notices: string[] = []
  const notice = (line: string) => { if (notices.length < 16) notices.push(line) }
  const limiter: ScanLimiter = createScanLimiter()
  // Queued/running scan jobs and their failures: collected (never inline-
  // awaited) so the walk stays responsive, and so an abort can flush the
  // queue via limiter.stop() instead of waiting behind occupied slots.
  const scanJobs: Promise<void>[] = []
  const scanErrors: unknown[] = []
  // Bounded production window (review round 3, probe 3): at most this many
  // scans may be queued+running before the walk PAUSES enqueueing — a
  // stalled scan must never turn traversal into whole-tree queueing.
  const SCAN_QUEUE_WINDOW = 8
  // Fixed tests-per-message target for the ignore rule stream (review round
  // 4): the engine independently enforces its own per-message cap — the
  // walker slices rules so a pathological ignore stack produces a bounded
  // sequence of small messages, one in flight, never an N×R payload.
  const MATCH_BATCH_MESSAGE_TESTS = 512
  let queuedScans = 0
  let windowWake: (() => void) | null = null
  const scanSettled = () => {
    queuedScans--
    const wake = windowWake
    windowWake = null
    wake?.()
  }
  // Queue, don't await inline: an inline await serializes scans AND leaves
  // the walk hanging behind occupied slots. The job promise is collected;
  // rejections land in scanErrors and surface after drain (query-error and
  // cancellation semantics preserved — never swallowed). The production
  // window bounds how far the walk may run ahead of its scans.
  const enqueueScan = async (logical: string, real: string, size?: number) => {
    while (queuedScans >= SCAN_QUEUE_WINDOW) {
      checkStopped()
      await raceAbort(new Promise<void>(wake => { windowWake = wake }))
    }
    queuedScans++
    scanJobs.push(limiter.run(() => scanRecord(logical, real, size)).catch(error => { scanErrors.push(error) }).then(scanSettled, scanSettled))
  }
  // Matcher failure posture (review round 4): the user's ignore/include
  // semantics are NEVER approximated. All rules are evaluated off-loop in
  // fixed-size messages; a matcher failure propagates as a loud query error
  // — never a successful result that silently includes ignored paths.
  const internal = (p: string) => contains(directory, p) || (project !== parse(project).root && contains(project, p))
  async function authorize(p: string, dir: boolean, report = true) {
    if (internal(p)) return true
    const boundary = dir ? p : dirname(p)
    const resource = slash(join(boundary, "*"))
    if (checked.has(resource)) { if (report) outside.add(p); return true }
    // Persist only the precise requested boundary, never a broader guessed project.
    // The host-owned ask cannot be interrupted, but the SEARCH settles the
    // moment the signal fires (raceAbort) — an aborted search never waits
    // for the ask, and its post-resolve continuation never reads.
    await raceAbort(seams.assert({ ...permission, action: "external_directory", resources: [resource], save: [resource] }))
    checkStopped()
    checked.add(resource)
    if (report) outside.add(p)
    return true
  }
  // Glob declares directory kind; grep needs metadata to classify the boundary.
  const rootReal = await seams.realpath(root)
  const rootDir = (await seams.stat(rootReal)).isDirectory()
  await authorize(root, kind === "glob" || rootDir)
  await raceAbort(seams.assert({ ...permission, action: kind, resources: [input.pattern], save: ["*"], metadata: kind === "grep" ? { root: ".", path, include: input.include, literal: input.literal, caseSensitive: input.caseSensitive, limit: input.limit } : { root: path ?? ".", path, hidden: input.hidden, limit: input.limit } }))
  const records: { path: string; real: string; match?: SearchMatch }[] = []
  const limit = Math.min(input.limit ?? 100, MAX_SEARCH_RESULTS)
  // Retain the best limit + 1 records, independently of the walk budget.
  // A full heap never stops traversal or alias discovery.
  const recordCap = Math.min(limit + 1, Number.MAX_SAFE_INTEGER)
  const recorded = new Map<string, typeof records[number]>()
  const keyOf = (r: typeof records[number]) => JSON.stringify([r.real, r.match?.line])
  const compare = (a: typeof records[number], b: typeof records[number]) => a.path < b.path ? -1 : a.path > b.path ? 1 : (a.match?.line ?? 0) - (b.match?.line ?? 0)
  const positions = new Map<typeof records[number], number>()
  function swap(a: number, b: number) {
    const x = records[a]!, y = records[b]!
    records[a] = y; records[b] = x; positions.set(x, b); positions.set(y, a)
  }
  function down(i: number) {
    while (2 * i + 1 < records.length) {
      let j = 2 * i + 1
      if (j + 1 < records.length && compare(records[j + 1]!, records[j]!) > 0) j++
      if (compare(records[i]!, records[j]!) >= 0) break
      swap(i, j); i = j
    }
  }
  let duplicates = 0, collectionCapped = false
  function record(path: string, real: string, match?: SearchMatch) {
    const value = { path, real, match }, key = keyOf(value)
    const previous = recorded.get(key)
    if (previous) { duplicates++; if (path < previous.path) { previous.path = path; down(positions.get(previous)!) }; return }
    if (records.length >= recordCap) {
      collectionCapped = true
      if (compare(value, records[0]!) >= 0) return
      const removed = records[0]!
      recorded.delete(keyOf(removed)); positions.delete(removed)
      records[0] = value; positions.set(value, 0); recorded.set(key, value); down(0)
      return
    }
    recorded.set(key, value)
    let i = records.length; records.push(value); positions.set(value, i)
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2)
      if (compare(records[parent]!, value) >= 0) break
      swap(i, parent); i = parent
    }
  }
  const ancestors = new Set<string>()
  let visited = 0, capped = false
  const hidden = input.hidden !== false
  const follow = input.follow !== false
  const equal = (a: string,b: string) => normalize(a) === normalize(b)
  type IgnoreRule = { global?: boolean; base: string; matcher: RegExp; src: string; flags: string; negate: boolean; directory: boolean }
  function ignored(rules: IgnoreRule[], logical: string, directory: boolean, anyGit: boolean) {
    let excluded = false
    for (const rule of rules) {
      if (rule.global && !anyGit) continue
      const path = slash(relative(rule.base, logical))
      if (rule.directory && !directory) continue
      if (rule.matcher.test(path)) excluded = !rule.negate
    }
    return excluded
  }
  // Async with periodic yields (review round 3): a huge ignore file must not
  // monopolize the server loop while compiling its rules; semantics
  // (negation, anchoring, directory rules, order) are unchanged.
  async function parseIgnoreRules(bytes: Buffer, logical: string, rules: IgnoreRule[]) {
    const lines = bytes.toString("utf8").split(/\r?\n/)
    for (let idx = 0; idx < lines.length; idx++) {
      if (idx % 256 === 255) await yieldLoop()
      let line = lines[idx]!.trimEnd()
      if (!line || line.startsWith("#")) continue
      const negate = line.startsWith("!")
      if (negate) line = line.slice(1)
      const directory = line.endsWith("/")
      if (directory) line = line.slice(0, -1)
      const anchored = line.startsWith("/") || line.includes("/")
      if (line.startsWith("/")) line = line.slice(1)
      if (line) {
        try {
          const matcher = strictGlobToRegExp(line, anchored)
          rules.push({ base: logical, matcher, src: matcher.source, flags: matcher.flags, negate, directory })
        } catch { /* invalid rule, keep siblings */ }
      }
    }
  }
  async function loadIgnoreRules(logical: string, real: string, entries: string[], rules: IgnoreRule[]) {
    if (kind === "grep" && !input.include) {
    for (const ignoreName of [".gitignore", ".ignore", ".rgignore"]) {
      if (!entries.includes(ignoreName)) continue
      const ignorePath = join(real, ignoreName)
      try {
        // Never follow ignore-file links; they are not authorization roots.
        const info = await seams.stat(ignorePath)
        checkStopped()
        if (info.isSymbolicLink() || !info.isFile() || (await seams.realpath(ignorePath)) !== ignorePath || (info.size ?? 0) > MAX_FILE_BYTES) continue
        // Abort check between the LAST identity check and the read (review
        // round 4): an abort delivered here stops the read from starting.
        checkStopped()
        const bytes = await seams.read(ignorePath)
        checkStopped()
        if (bytes.length > MAX_FILE_BYTES) continue
        await parseIgnoreRules(bytes, logical, rules)
      } catch (error) {
        // Cancellation propagates — an aborted search never treats its
        // ignore reads as merely "unavailable ignore file".
        if (error instanceof SearchStopped) throw error
      }
    }
  }
  }
  async function scanRecord(logical: string, real: string, size?: number) {
    // Runs inside the bounded limiter: read + engine work for one file.
    // The size guard re-checks AFTER the queued wait (TOCTOU guard kept).
    checkStopped()
    if (typeof size === "number" && size > MAX_FILE_BYTES) { skipped.add(logical); return }
    let bytes: Buffer
    try { bytes = await seams.read(real) } catch { return }
    checkStopped()
    if (bytes.length > MAX_FILE_BYTES) { skipped.add(logical); return }
    for (const match of await (seams.grep ?? jsGrep)(bytes, { ...input, limit: recordCap + 1 }, notice)) {
      record(logical, real, match)
    }
  }
  async function visit(logical: string, candidate: string, explicit = false, rules: IgnoreRule[] = [], globMatch?: boolean, anyGit = false, precomputed?: { include?: boolean; ignoreIdx?: number[] }) {
    if (++visited > MAX_WALK_ENTRIES) { capped = true; return }
    checkStopped()
    if (git(logical) || git(candidate)) return
    const name = relative(root, logical) || relative(dirname(root), logical)
    if (!explicit && !hidden && name.split(sep).some(s => s.startsWith("."))) return
    let real: string, st: Awaited<ReturnType<SearchSeams["stat"]>>
    try {
      const lexical = await seams.stat(candidate)
      if (lexical.isSymbolicLink() && !follow && !explicit) return
      real = await seams.realpath(candidate)
      if (git(real)) return
      // Determine a link's directory/file classification from metadata only.
      st = await seams.stat(real)
    } catch { return }
    // Permission exceptions propagate: a plain user rejection must terminate
    // the step, not be converted into successful tool output.
    try { await authorize(real, st.isDirectory()) } catch (error) {
      // Explicit roots and plain declines retain the native error semantics.
      // A typed permission failure on an implicit link skips that branch.
      if (explicit || !(error instanceof Error) || !(["Tool.Error", "ToolError"].includes(error.name) || (error as { _tag?: string })._tag === "Tool.Error")) throw error
      skipped.add(real); return
    }
    try {
      if (!equal(await seams.realpath(candidate), real) || !equal(await seams.realpath(real), real)) { skipped.add(logical); return }
    } catch { skipped.add(logical); return }
    if (explicit && kind === "glob" && !st.isDirectory()) throw new Error("Search path is not a directory")
    if (!explicit) {
      // Ignore evaluation: with the matcher worker the per-rule regex tests
      // ran off-loop and left, per entry, the LAST matching rule index per
      // applicability context — visit-time consumption is bit-exact with
      // ignored()'s last-match-wins walk (same order, same applicability).
      // Without a matcher seam (historical fake tests) the bounded host
      // evaluation runs. The host path is never reached from the live
      // wiring (review round 4: matcher failure = loud query error).
      const idxs = precomputed?.ignoreIdx
      let excluded = false
      if (idxs) {
        const c = (anyGit ? 2 : 0) | (st.isDirectory() ? 1 : 0)
        const idx = idxs[c] ?? -1
        if (idx >= 0) excluded = !rules[idx]!.negate
      } else {
        excluded = ignored(rules, logical, st.isDirectory(), anyGit)
      }
      if (excluded && (st.isDirectory() || (kind === "grep" && !input.include))) return
    }
    if (st.isDirectory()) {
      if (ancestors.has(real)) return
      ancestors.add(real)
      try {
        let entries: string[]
        try { entries = (await seams.list(real)).sort() } catch { return }
        anyGit ||= entries.includes(".git")
        const localRules = [...rules]
        await loadIgnoreRules(logical, real, entries, localRules)
        const matches = kind === "glob" && seams.glob ? await seams.glob(input.pattern, entries.map(entry => slash(relative(root, join(logical, entry))))) : undefined
        // Off-loop matching batches (review round 3): include and ignore
        // regex tests run on the serialized matcher worker; the host
        // compiled every pattern with its own converter and only (src,
        // flags, subject) crosses. A matcher failure is a LOUD query error
        // (review round 4: no over-inclusive skip, no host re-run of the
        // user regex) — the exact rule semantics are never approximated.
        let includeVerdicts: boolean[] | null = null
        let ignoreIdx: number[][] | null = null
        if (kind === "grep" && seams.matcher) {
          const entryLogicals = entries.map(entry => join(logical, entry))
          const chunkSize = 256
          try {
            if (input.include) {
              const re = includeRe!
              includeVerdicts = []
              for (let start = 0; start < entryLogicals.length; start += chunkSize) {
                checkStopped()
                const tests = entryLogicals.slice(start, start + chunkSize).map(el => ({ src: re.source, flags: re.flags, subject: slash(relative(root, el)) }))
                includeVerdicts.push(...await seams.matcher.matchBatch(tests))
              }
            }
            if (!input.include && localRules.length > 0) {
              // ALL rules, in order, streamed in fixed-size messages (≤512
              // tests each, one in flight — the walker awaits every batch).
              // Consumption keeps, per entry, only the LAST matching rule's
              // absolute index for each applicability context
              // c = (anyGit?2:0) | (isDir?1:0): visit-time consumption is
              // then bit-exact with ignored()'s last-match-wins walk — with
              // O(entries) state and no N×R matrix retained anywhere.
              ignoreIdx = entryLogicals.map(() => [-1, -1, -1, -1])
              for (let start = 0; start < entryLogicals.length; start += chunkSize) {
                checkStopped()
                const chunk = entryLogicals.slice(start, start + chunkSize)
                const rulesPerMessage = Math.max(1, Math.floor(MATCH_BATCH_MESSAGE_TESTS / Math.max(1, chunk.length)))
              for (let rs = 0; rs < localRules.length; rs += rulesPerMessage) {
                // Every batch re-checks the signal BEFORE it may start
                // (review round 5): an abort that landed during the previous
                // matchBatch must not let later batches start at all.
                checkStopped()
                const ruleSlice = localRules.slice(rs, rs + rulesPerMessage)
                  const tests: { src: string; flags: string; subject: string }[] = []
                  for (const el of chunk) {
                    for (const rule of ruleSlice) tests.push({ src: rule.matcher.source, flags: rule.matcher.flags, subject: slash(relative(rule.base, el)) })
                  }
                  const flat = await seams.matcher.matchBatch(tests)
                  for (let e = 0; e < chunk.length; e++) {
                    for (let ri = 0; ri < ruleSlice.length; ri++) {
                      if (!flat[e * ruleSlice.length + ri]) continue
                      const rule = ruleSlice[ri]
                      for (const ag of rule.global ? [1] : [0, 1]) {
                        for (const idir of rule.directory ? [1] : [0, 1]) ignoreIdx[start + e][(ag << 1) | idir] = rs + ri
                      }
                    }
                  }
                }
              }
            }
          } catch (error) {
            // Loud failure (review round 4): a matcher failure is a query
            // error for the whole search — it must never be folded into a
            // successful result that silently includes ignored paths.
            // SearchStopped propagates unchanged.
            throw error
          }
        }
        for (let i = 0; i < entries.length; i++) {
          if (capped || limiter.stopped || stopped()) break
          const entry = entries[i]!
          await visit(join(logical, entry), join(real, entry), false, localRules, matches?.[i], anyGit, kind === "grep" ? { include: includeVerdicts?.[i], ignoreIdx: ignoreIdx?.[i] } : undefined)
          // Traversal interleave: let server work and queued scans run.
          await yieldLoop()
        }
      } finally { ancestors.delete(real) }
    } else if (st.isFile()) {
      if (kind === "glob") {
        if (globMatch ?? matchGlob(input.pattern, slash(name))) record(logical, real)
      } else if (input.include) {
        // Include evaluation NEVER falls back to in-process user regex
        // (review round 4): the verdict comes from the precomputed batch or
        // — for explicit paths outside any batch (the root file itself) —
        // from a single off-loop matcher test whose failure propagates as a
        // loud query error (never a fake include, never an over-inclusive
        // success). The host matchGlob below is reachable only for
        // historical fake seams without a matcher (tests), never from the
        // live wiring.
        let inc = precomputed?.include
        if (inc === undefined && seams.matcher && includeRe) {
          // Explicit path outside any batch: a single off-loop matcher test
          // on the BASENAME — the same subject rule as the original host
          // matchGlob fallback below (for the root file itself a
          // root-relative subject would be the empty string and could never
          // match). Failure propagates — a loud query error, never a fake
          // include.
          checkStopped()
          inc = (await seams.matcher.matchBatch([{ src: includeRe.source, flags: includeRe.flags, subject: slash(name) }]))[0] === true
        }
        if (inc ?? matchGlob(input.include, slash(name))) await enqueueScan(logical, real, st.size)
      } else {
        await enqueueScan(logical, real, st.size)
      }
    }
  }
  if (kind === "glob" && !rootDir) throw new Error("Search path is not a directory")
  const inherited: IgnoreRule[] = []
  let anyGit = false
  if (kind === "grep" && !input.include) {
    // Discover global ignore sources from the local environment; all bytes,
    // including config bytes, are read only after host authorization.
    if (seams.globalIgnore) {
      const source = seams.globalIgnore
      const cwd = rootDir ? root : dirname(root)
      // Metadata only: rg requires a .git marker in the current or ancestor
      // directory before applying global excludes. Nested repositories acquire
      // that flag as their authorized directories are listed.
      for (let p = cwd;; p = dirname(p)) {
        try { const marker = await seams.stat(join(p, ".git")); if (marker.isFile() || marker.isDirectory() || marker.isSymbolicLink()) { anyGit = true; break } } catch { /* no marker */ }
        if (p === dirname(p)) break
      }
      async function readOptional(path: string): Promise<Buffer | undefined> {
        try { await seams.stat(path) } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
          throw error
        }
        // An abort delivered while discovery was pending must stop the
        // discovery reads right here.
        checkStopped()
        await authorize(path, false, false)
        const real = await seams.realpath(path)
        await authorize(real, false, false)
        const st = await seams.stat(real)
        if (!st.isFile() || (st.size ?? 0) > MAX_FILE_BYTES || !equal(await seams.realpath(path), real)) throw new Error("Global ignore source unavailable")
        // The abort check sits between the LAST realpath identity check and
        // the read (review round 3): an abort delivered during identity
        // verification stops the read from ever starting.
        checkStopped()
        const bytes = await seams.read(real)
        checkStopped()
        if (bytes.length > MAX_FILE_BYTES || !equal(await seams.realpath(path), real)) throw new Error("Global ignore source changed")
        return bytes
      }
      try {
        if (!isAbsolute(source.home) || (source.xdg && !isAbsolute(source.xdg))) throw new Error("Unknown global ignore environment")
        const configDir = source.xdg || join(source.home, ".config")
        let excludes: string | undefined
        for (const config of [join(source.home, ".gitconfig"), join(configDir, "git", "config")]) {
          const bytes = await readOptional(config)
          checkStopped()
          if (bytes !== undefined) excludes = (source.parseConfig ?? parseGlobalExcludes)(bytes)
          if (excludes !== undefined) break
        }
        const file = excludes === undefined ? join(configDir, "git", "ignore") : excludes.startsWith("~/") ? resolve(source.home, excludes.slice(2)) : resolve(cwd, excludes)
        if (excludes !== undefined && (!excludes || ambiguousSearchPath(excludes) && !excludes.startsWith("~/"))) throw new Error("Unknown global ignore path")
        const bytes = await readOptional(file)
        if (bytes !== undefined) { await parseIgnoreRules(bytes, cwd, inherited); for (const rule of inherited) rule.global = true }
      } catch (error) {
        // A search aborted during global-ignore discovery settles as aborted
        // — the native delegate must not run (and its result must never be
        // presented as a completed search after an abort; the wiring-side
        // delegate re-checks the same signal on return).
        if (stopped()) throw new SearchStopped("aborted")
        if (seams.delegateNative) return await raceAbort(seams.delegateNative(signal))
        throw error
      }
    }
    // Explicit subdirectory searches inherit authorized workspace ancestors.
    const parents: string[] = []
    for (let p = dirname(root); p !== dirname(p) && internal(p); p = dirname(p)) parents.unshift(p)
    for (const p of parents) {
      try {
        if ((await seams.realpath(p)) !== p) continue
        await loadIgnoreRules(p, p, await seams.list(p), inherited)
      } catch { /* unavailable ancestor */ }
    }
  }
  try {
    await visit(root, root, true, inherited, undefined, anyGit)
    // Abort during the drain/settle phase settles INDEPENDENTLY of the scan
    // work (review round 4): the race is re-armed for the ACTIVE jobs too —
    // a scan parked on a read owned by an unrelated search (or a wedged
    // engine) can never hold an aborted search open. Every drain/await is
    // raced; the abort listener of each race is removed in its own finally.
    if (signal) {
      let fire: () => void
      let aborted = false
      const armed: Promise<boolean>[] = []
      const armAbort = (): Promise<boolean> => {
        // An already-aborted signal never fires "abort" again — settle now.
        if (signal.aborted) return Promise.resolve(true)
        const settled = new Promise<boolean>(resolve => { fire = () => resolve(true) })
        const listener = () => fire()
        signal.addEventListener("abort", listener, { once: true })
        armed.push(settled.finally(() => signal.removeEventListener("abort", listener)))
        return settled
      }
      try {
        const abort1 = armAbort()
        const drained = await Promise.race([limiter.drain().then(() => false), abort1])
        if (drained === false && !stopped()) {
          // Fully drained without abort: settle the remaining listeners.
          limiter.stop()
        } else {
          aborted = stopped()
          if (aborted) limiter.stop()
          // Bounded settle: queued work was flushed by stop(); ACTIVE jobs
          // settle on their own signal-aware paths — raced against abort.
          await Promise.race([Promise.allSettled(scanJobs), armAbort()])
          aborted = stopped()
        }
      } finally {
        for (const a of armed) a.catch(() => { /* listener bookkeeping */ })
      }
      if (aborted || stopped()) throw new SearchStopped("aborted")
    } else {
      await limiter.drain()
      await Promise.allSettled(scanJobs)
    }
    // First collected failure keeps its original semantics (query error or
    // SearchStopped) — a scan error can never vanish into a success.
    if (scanErrors.length > 0) throw scanErrors[0]
    checkStopped()
  } finally {
    // Stop-the-dispatch: a stopped or settled search admits no further work.
    limiter.stop()
  }
  records.sort(compare)
  const shown = records.slice(0, limit), truncated = records.length > shown.length || capped || collectionCapped
  const outputRoot = path !== undefined && rootDir ? root : directory
  const displayPath = (p: string) => path !== undefined && rootDir ? relative(root, p) : p
  const output = shown.map(r => { const entry = { path: relative(outputRoot, r.path), type: "file" }; return r.match ? { entry, ...r.match } : entry })
  const lines = kind === "grep" ? [shown.length ? `Found ${shown.length} matches` : "No matches found"] : shown.length ? [] : ["No files found"]
  let current = ""
  for (const r of shown) {
    if (!r.match) lines.push(displayPath(r.path))
    else { if (current !== r.path) { if (current) lines.push(""); lines.push(displayPath(r.path) + ":"); current = r.path }; lines.push(`  Line ${r.match.line}: ${r.match.text}`) }
  }
  if (truncated) lines.push("", `(Results are truncated: showing first ${shown.length} results. Consider using a more specific path or pattern.)`)
  for (const p of outside) lines.push(`outside-workspace target searched: ${p}`)
  for (const p of skipped) lines.push(`skipped target: ${p}`)
  if (duplicates) lines.push(`+${duplicates} duplicate paths merged`)
  for (const n of notices) lines.push(n)
  lines.push(`(forge search: ${seams.engine?.() ?? ((kind === "grep" ? seams.grep : seams.glob) ? "ripgrep" : "builtin-js")})`)
  let content = lines.join("\n")
  if (Buffer.byteLength(content) > MAX_SEARCH_OUTPUT_BYTES) {
    const suffix = "\n(Results are truncated: output byte limit reached.)"
    let room = Math.max(0, MAX_SEARCH_OUTPUT_BYTES - Buffer.byteLength(suffix))
    while (room > 0 && Buffer.byteLength(content.slice(0, room)) > MAX_SEARCH_OUTPUT_BYTES - Buffer.byteLength(suffix)) room--
    content = content.slice(0, room) + suffix
    return { output, content, metadata: { [kind === "grep" ? "matches" : "count"]: shown.length, truncated: true, outputBytes: MAX_SEARCH_OUTPUT_BYTES } }
  }
  return { output, content, metadata: { [kind === "grep" ? "matches" : "count"]: shown.length, truncated } }
}
