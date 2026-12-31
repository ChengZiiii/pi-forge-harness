import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from "node:path"
import { setImmediate as setImmediateTick } from "node:timers"
import { strictGlobToRegExp, MAX_WALK_ENTRIES, MAX_FILE_BYTES } from "./search-js.js"
import type { SearchResults } from "./search-results.js"
import type { NativeSearchProcess } from "./search-native.js"

import { MAX_SEARCH_RESULTS, type SearchKind, type SearchInput, type SearchInvocation, type SearchMatch } from "./search-types.js"
export { MAX_SEARCH_RESULTS, MAX_SEARCH_OUTPUT_BYTES, type SearchKind, type SearchInput, type SearchInvocation, type SearchMatch } from "./search-types.js"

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

type Info = { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; size?: number; ino?: bigint; dev?: bigint }
export interface NativeSearchSeams {
  process?: NativeSearchProcess
  entries(path: string): Promise<{ name: string; isDirectory(): boolean; isSymbolicLink(): boolean }[]>
  grep(args: { process?: NativeSearchProcess; root: string; logicalRoot: string; rootIdentity: { dev?: bigint; ino?: bigint }; hidden: boolean; input: SearchInput; include?: RegExp; results: SearchResults; check(): void; seen: Set<string>; globalRules: boolean; singleFile: boolean; signal: AbortSignal }): Promise<void>
  files(args: { process?: NativeSearchProcess; root: string; logicalRoot: string; rootIdentity: { dev?: bigint; ino?: bigint }; hidden: boolean; input: SearchInput; filter?: RegExp; seen: Set<string>; results: SearchResults; check(): void; signal: AbortSignal }): Promise<void>
}
export interface SearchSeams {
  realpath(path: string): SeamValue<string>
  stat(path: string): SeamValue<Info>
  list(path: string): AsyncIterable<string>
  read(path: string, expected: Info, recheck?: () => void): Promise<Buffer>
  assert: {
    (input: unknown, signal?: AbortSignal): Promise<void>
    checkAuthorization?(signal: AbortSignal): void
  }
  grep(files: Buffer[], remaining: () => number, emit: (index: number, row: SearchMatch) => void, complete: () => void): Promise<void>
  check(): void
  signal: AbortSignal
  globalIgnore: { home: string; xdg?: string }
  matcher: { matchBatch(tests: { src: string; flags: string; subject: string }[]): Promise<boolean[]> }
  native?: NativeSearchSeams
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


type Target = { logical: string; real: string; info: Info }
export async function authorizedSearch(kind: SearchKind, input: SearchInput, invocation: SearchInvocation, directory: string, project: string, seams: SearchSeams, results: SearchResults) {
  const source = { type: "tool", messageID: invocation.messageID, id: invocation.id }
  const permission = { sessionID: invocation.sessionID, agent: invocation.agent, source }
  if (!invocation.sessionID || !invocation.agent || !invocation.messageID || !invocation.id) throw new Error("Search invocation context unavailable")
  const signal = seams.signal
  const checkStopped = seams.check
  const path = input.path
  if (path && ambiguousSearchPath(path)) throw new Error("Search path cannot be resolved in the local environment")
  if ((kind === "grep" && !input.pattern) || (input.limit !== undefined && (!Number.isSafeInteger(input.limit) || input.limit < 1))) throw new Error("Invalid search input")
  if (input.context !== undefined && (!Number.isSafeInteger(input.context) || input.context < 0)) throw new Error("Invalid search context")
  if ((input.context ?? 0) > 50) throw new Error("Invalid search context")
  // Validate a controlled grep regex before any traversal/matcher work; an
  // empty tree must not turn a malformed query into a successful no-hit.
  if (kind === "grep" && !input.literal) new RegExp(input.pattern, input.caseSensitive === false ? "iu" : "u")
  const filter = kind === "glob" ? strictGlobToRegExp(input.pattern) : input.include ? strictGlobToRegExp(input.include) : undefined
  const checked = new Map<string, Info>(), seen = new Set<string>(), ancestors = new Set<string>()
  const root = resolve(directory, path ?? ".")
  const internal = (p: string) => contains(directory, p) || (project !== parse(project).root && contains(project, p))
  // Cached identity does not prove continued permission. Bound reads recheck
  // after asynchronous open/identity validation, before reading any bytes.
  const checkAccess = () => {
    checkStopped()
    seams.assert.checkAuthorization?.(signal)
  }
  async function read(p: string, info: Info, metadata = false) {
    if (!metadata && internal(p)) { checkStopped(); return seams.read(p, info) }
    checkAccess()
    const bytes = await seams.read(p, info, checkAccess)
    checkAccess()
    return bytes
  }
  async function authorize(p: string, info: Info, metadata?: "git-config" | "git-ignore") {
    checkAccess()
    if (!metadata && internal(p)) return true
    const purpose = metadata ?? (info.isDirectory() ? "directory" : "file")
    const key = `${purpose}:${p}`
    const previous = checked.get(key)
    if (previous?.ino && previous.ino === info.ino && previous.dev === info.dev) return true
    const parent = !metadata && checked.get(`directory:${dirname(p)}`)
    if (parent && parent.ino) {
      const now = await seams.stat(dirname(p))
      checkAccess()
      if (!now.isDirectory() || now.ino !== parent.ino || now.dev !== parent.dev) throw new Error("Authorized directory changed")
      return true
    }
    await seams.assert({ ...permission, action: "external_directory", purpose, resources: [p], save: [] }, signal)
    checkAccess()
    checked.set(key, info)
    results.external++; results.notice("outside-workspace target authorized: " + p)
    return true
  }
  const hidden = input.hidden !== false
  const follow = input.follow !== false
  const equal = (a: string,b: string) => process.platform === "win32"
    ? normalize(a).toLowerCase() === normalize(b).toLowerCase()
    : normalize(a) === normalize(b)
  type IgnoreRule = { global?: boolean; base: string; src: string; flags: string; negate: boolean; directory: boolean }
  // Async with periodic yields (review round 3): a huge ignore file must not
  // monopolize the server loop while compiling its rules; semantics
  // (negation, anchoring, directory rules, order) are unchanged.
  async function parseIgnoreRules(bytes: Buffer, logical: string, rules: IgnoreRule[]) {
    const lines = bytes.toString("utf8").split(/\r?\n/)
    for (let idx = 0; idx < lines.length; idx++) {
      if (idx % 256 === 255) { await new Promise<void>(resolve => setImmediateTick(resolve)); checkStopped() }
      let line = lines[idx]!.trimEnd()
      if (!line || line.startsWith("#")) continue
      const negate = line.startsWith("!")
      if (negate) line = line.slice(1)
      const directory = line.endsWith("/")
      if (directory) line = line.slice(0, -1)
      const anchored = line.startsWith("/") || line.includes("/")
      if (line.startsWith("/")) line = line.slice(1)
      if (line) {
        const matcher = strictGlobToRegExp(line, anchored)
        rules.push({ base: logical, src: matcher.source, flags: matcher.flags, negate, directory })
      }
    }
  }

  const linkedPathError = (p: string) => new Error(`Search path contains a symbolic link or junction (${p}); use its real path instead`)
  // follow:false must reject every user-supplied path segment and the root
  // before metadata authorization or content access — never follow the link,
  // never ask for outside permission, and never turn the refusal into zero hits.
  async function rejectLinkedScope() {
    if (follow) return
    const prefixes: string[] = []
    const separator = sep === "\\" ? /[\\/]+/ : /\/+/
    if (!path) {
      prefixes.push(root)
    } else {
      const base = isAbsolute(path) ? parse(path).root : directory
      const tail = isAbsolute(path) ? path.slice(base.length) : path
      let current = resolve(base)
      prefixes.push(current)
      for (const part of tail.split(separator).filter(Boolean)) {
        current = resolve(current, part)
        prefixes.push(current)
      }
      if (!prefixes.some(p => equal(p, root))) prefixes.push(root)
    }
    const seenPrefix = new Set<string>()
    for (const p of prefixes) {
      const key = normalize(p)
      if (seenPrefix.has(key)) continue
      seenPrefix.add(key)
      checkStopped()
      let info: Info
      try { info = await seams.stat(p) } catch (e) {
        // A missing lexical segment must not mask a later segment: resolve()
        // may have collapsed it (missing/../link) to a real path below a link.
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue
        throw e
      }
      if (info.isSymbolicLink()) throw linkedPathError(p)
    }
  }
  async function optionalStat(p: string) {
    checkStopped()
    try { return await seams.stat(p) } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e }
  }
  async function loadIgnoreRules(logical: string, real: string, rules: IgnoreRule[]) {
    for (const name of [".gitignore", ".ignore", ".rgignore"]) {
      const p = join(real, name)
      const info = await optionalStat(p)
      if (!info || info.isSymbolicLink()) continue
      if (!info.isFile() || !equal(await seams.realpath(p), p) || (info.size ?? 0) > MAX_FILE_BYTES) throw new Error("Ignore source unavailable")
      const bytes = await read(p, info, true)
      if (bytes.length > MAX_FILE_BYTES) throw new Error("Ignore source changed")
      await parseIgnoreRules(bytes, logical, rules)
    }
  }
  async function inspect(logical: string, candidate: string, explicit = false): Promise<Target | undefined> {
    checkStopped()
    if (git(logical) || git(candidate)) return
    try {
      const lexical = await seams.stat(candidate)
      if (lexical.isSymbolicLink() && !follow) {
        if (explicit) throw linkedPathError(candidate)
        return
      }
      // The parent is canonical. Plain grep files are opened by that path
      // and their lstat identity is bound to the handle before any bytes
      // are read; readBounded also checks realpath before AND after I/O.
      if (!explicit && kind === "grep" && lexical.isFile() && !lexical.isSymbolicLink() && lexical.ino) {
        return { logical, real: candidate, info: lexical }
      }
      const real = await seams.realpath(candidate)
      // Re-check the resolved chain at access time: a parent segment swapped
      // to a link after the initial scope check must not reach authorization
      // (or trigger an external permission prompt) under follow:false.
      if (!follow && explicit && !equal(candidate, real)) throw linkedPathError(candidate)
      if (git(real)) return
      const info = lexical.isSymbolicLink() ? await seams.stat(real) : lexical
      if (!lexical.isSymbolicLink() && !equal(candidate, real) && !explicit) {
        results.skip(logical, "path changed"); return
      }
      return { logical, real, info }
    } catch (e) {
      if (explicit) throw e
      results.skip(logical, (e as NodeJS.ErrnoException).code ?? "metadata unavailable")
    }
  }
  async function verify(t: Target) {
    const { logical, real, info } = t
    await authorize(real, info)
    checkStopped()
    const now = await seams.stat(real)
    if (!equal(await seams.realpath(logical), real) || now.ino !== info.ino || now.dev !== info.dev || now.isDirectory() !== info.isDirectory()) {
      results.skip(logical, "identity changed"); return false
    }
    return true
  }
  async function scan(targets: Target[]) {
    checkStopped()
    const batch = targets.splice(0)
    const files: Buffer[] = [], names: string[] = []
    const reads = await Promise.allSettled(batch.map(async ({ real, info }) => {
      checkStopped(); results.read++
      return read(real, info)
    }))
    for (const [i, read] of reads.entries()) {
      checkStopped()
      const t = batch[i]!
      if (read.status === "rejected") {
        checkAccess()
        const code = (read.reason as NodeJS.ErrnoException)?.code
        if (code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "EISDIR" || code === "ENOTDIR") {
          results.skip(t.logical, code); continue
        }
        throw read.reason
      }
      const raw = read.value
      // Normalize each file before calculating offsets.
      const bytes = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw
      if (raw.length > MAX_FILE_BYTES) { results.skip(t.logical, "file size limit"); continue }
      if (bytes.subarray(0, 8192).includes(0)) { results.binary++; continue }
      files.push(bytes); names.push(t.logical)
    }
    if (files.length) await seams.grep(files, () => results.limit - results.records.length, (i, row) => {
      checkStopped(); results.add(names[i]!, row, files[i])
    }, () => { results.scanned++ })
  }
  async function processBatch(targets: Target[], rules: IgnoreRule[], anyGit: boolean, linksOnly = false) {
    if (!targets.length) return
    const excluded = targets.map(() => false)
    const width = Math.max(1, Math.floor(512 / targets.length))
    for (let start = 0; start < rules.length; start += width) {
      checkStopped()
      const chunk = rules.slice(start, start + width)
      const flags = await seams.matcher.matchBatch(targets.flatMap(t => chunk.map(r => ({ src: r.src, flags: r.flags, subject: slash(relative(r.base, t.logical)) }))))
      for (const [i, t] of targets.entries()) for (const [j, r] of chunk.entries()) {
        if (flags[i * chunk.length + j] && (!r.global || anyGit) && (!r.directory || t.info.isDirectory())) excluded[i] = !r.negate
      }
    }
    checkStopped()
    const matches = filter && await seams.matcher.matchBatch(targets.map(t => ({ src: filter.source, flags: filter.flags, subject: slash(relative(root, t.logical) || relative(dirname(root), t.logical)) })))
    const pending: Target[] = []
    let pendingBytes = 0
    for (const [i, t] of targets.entries()) {
      checkStopped()
      const { logical, real, info } = t
      if (excluded[i]) continue
      if (!info.isDirectory() && matches && !matches[i]) continue
      if (linksOnly && equal(logical, real)) {
        if (info.isDirectory()) await links(t, rules, anyGit)
        continue
      }
      if (linksOnly && !results.fallbackReason) {
        results.fallbackReason = "linked targets require separate authorized traversal"
        results.notice(results.fallbackReason)
      }
      if (kind === "glob" || info.isDirectory() || !internal(real) || !equal(logical, real)) {
        if (pending.length) { await scan(pending); pendingBytes = 0 }
        if (!await verify(t)) continue
      }
      if (info.isDirectory()) { await walk(t, rules, anyGit); continue }
      if (!info.isFile() || matches && !matches[i]) continue
      const identity = info.ino && info.dev !== undefined ? `${info.dev}:${info.ino}` : real
      if (seen.has(identity)) { results.duplicates++; continue }
      seen.add(identity)
      if (kind === "glob") { results.scanned++; results.add(logical); continue }
      if ((info.size ?? 0) > MAX_FILE_BYTES) { results.skip(logical, "file size limit"); continue }
      if (pending.length && pendingBytes + (info.size ?? 0) > MAX_FILE_BYTES) { await scan(pending); pendingBytes = 0 }
      pending.push(t); pendingBytes += info.size ?? 0
      if (pending.length === 16) { await scan(pending); pendingBytes = 0 }
    }
    if (pending.length) await scan(pending)
  }
  async function walk(t: Target, inherited: IgnoreRule[], anyGit: boolean) {
    const { logical, real } = t
    if (ancestors.has(real)) return
    ancestors.add(real)
    try {
      const rules = [...inherited]
      if (kind === "grep") {
        anyGit ||= !!await optionalStat(join(real, ".git"))
        await loadIgnoreRules(logical, real, rules)
      }
      const names: string[] = []
      const flush = async () => {
        const targets = await Promise.all(names.splice(0).sort().map(name => inspect(join(logical, name), join(real, name))))
        await processBatch(targets.filter((t): t is Target => !!t), rules, anyGit)
      }
      const entries = seams.list(real)[Symbol.asyncIterator]()
      try {
        for (;;) {
          // A mode/trust change during a previous entry's work must stop before
          // asking the directory handle for another name.
          checkAccess()
          const next = await entries.next()
          // Directory reads are asynchronous too. Recheck before accepting a
          // name returned after the owning session's authority was revoked.
          checkAccess()
          if (next.done) break
          const name = next.value
          if (results.visited >= MAX_WALK_ENTRIES) { await flush(); results.stop("walk limit reached") }
          results.visited++
          if (name.startsWith(".") && !hidden) continue
          names.push(name)
          if (names.length >= 32) await flush()
        }
      } finally {
        await entries.return?.()
      }
      if (names.length) await flush()
    } finally { ancestors.delete(real) }
  }
  await rejectLinkedScope()
  const target = await inspect(root, root, true)
  if (!target) throw new Error("Search root excluded")
  const rootDir = target.info.isDirectory()
  if (path !== undefined && rootDir) results.root = root
  await authorize(target.real, target.info)
  checkStopped()
  await seams.assert({ ...permission, action: kind, resources: [input.pattern], save: ["*"], metadata: { ...input, root: path ?? "." } }, signal)
  checkAccess()
  if (!await verify(target)) return
  if (kind === "glob" && !rootDir) throw new Error("Search path is not a directory")
  const inherited: IgnoreRule[] = []
  let anyGit = false
  if (kind === "grep") {
    // Discover global ignore sources from the local environment; all bytes,
    // including config bytes, are read only after host authorization.
    if (seams.globalIgnore) {
      const source = seams.globalIgnore
      const cwd = rootDir ? root : dirname(root)
      // Metadata only: rg requires a .git marker in the current or ancestor
      // directory before applying global excludes. Nested repositories acquire
      // that flag as their authorized directories are listed.
      for (let p = cwd;; p = dirname(p)) {
        if (await optionalStat(join(p, ".git"))) { anyGit = true; break }
        if (p === dirname(p)) break
      }
      async function readOptional(path: string, purpose: "git-config" | "git-ignore"): Promise<Buffer | undefined> {
        if (!await optionalStat(path)) return undefined
        // An abort delivered while discovery was pending must stop the
        // discovery reads right here.
        checkStopped()
        const real = await seams.realpath(path)
        const st = await seams.stat(real)
        await authorize(real, st, purpose)
        if (!st.isFile() || (st.size ?? 0) > MAX_FILE_BYTES || !equal(await seams.realpath(path), real)) throw new Error("Global ignore source unavailable")
        // The abort check sits between the LAST realpath identity check and
        // the read (review round 3): an abort delivered during identity
        // verification stops the read from ever starting.
        const bytes = await read(real, st, true)
        if (bytes.length > MAX_FILE_BYTES || !equal(await seams.realpath(path), real)) throw new Error("Global ignore source changed")
        return bytes
      }
      {
        if (!isAbsolute(source.home) || (source.xdg && !isAbsolute(source.xdg))) throw new Error("Unknown global ignore environment")
        const configDir = source.xdg || join(source.home, ".config")
        let excludes: string | undefined
        for (const config of [join(source.home, ".gitconfig"), join(configDir, "git", "config")]) {
          const bytes = await readOptional(config, "git-config")
          checkStopped()
          if (bytes !== undefined) excludes = parseGlobalExcludes(bytes)
          if (excludes !== undefined) break
        }
        const file = excludes === undefined ? join(configDir, "git", "ignore") : excludes.startsWith("~/") ? resolve(source.home, excludes.slice(2)) : resolve(cwd, excludes)
        if (excludes !== undefined && (!excludes || ambiguousSearchPath(excludes) && !excludes.startsWith("~/"))) throw new Error("Unknown global ignore path")
        const bytes = await readOptional(file, "git-ignore")
        if (bytes !== undefined) { await parseIgnoreRules(bytes, cwd, inherited); for (const rule of inherited) rule.global = true }
      }
    }
    // Explicit subdirectory searches inherit authorized workspace ancestors.
    const parents: string[] = []
    for (let p = dirname(root); p !== dirname(p) && internal(p); p = dirname(p)) parents.unshift(p)
    for (const p of parents) {
      if (equal(await seams.realpath(p), p)) await loadIgnoreRules(p, p, inherited)
    }
  }
  if (!await verify(target)) return
  // rg never follows links. Only after it finishes (not on limit/cancel),
  // inspect directory entries for links; never open ordinary candidate files.
  // Reuse the controlled walk for each linked subtree and share identities.
  async function links(t: Target, inherited: IgnoreRule[], gitHere: boolean) {
    checkAccess()
    const { real, logical } = t
    if (ancestors.has(real)) return
    ancestors.add(real)
    try {
      const entries = await seams.native!.entries(real)
      checkAccess()
      const relevant = entries.filter(e => (e.isDirectory() || e.isSymbolicLink()) && !git(e.name) && (hidden || !e.name.startsWith(".")))
      if (!relevant.length) return
      const rules = [...inherited]
      if (kind === "grep") {
        gitHere ||= entries.some(e => e.name === ".git")
        if (entries.some(e => [".gitignore", ".ignore", ".rgignore"].includes(e.name))) await loadIgnoreRules(logical, real, rules)
      }
      for (let i = 0; i < relevant.length; i += 32) {
        checkAccess()
        const candidates = await Promise.all(relevant.slice(i, i + 32).map(entry => {
          const path = join(real, entry.name)
          return inspect(path, path)
        }))
        await processBatch(candidates.filter((t): t is Target => !!t), rules, gitHere, true)
      }
    } finally { ancestors.delete(real) }
  }
  const tryNative = async (): Promise<boolean> => {
    const native = seams.native
    if (!native) return false
    if (!equal(target.real, root) || !internal(target.real) || !rootDir && !target.info.isFile()) {
      results.fallback("external or linked root requires authorized traversal")
      return false
    }
    const globalRules = inherited.some(rule => rule.global)
    results.nativeUsed = true
    // Native traversal is confined to the internal root. No external reads
    // occur between launch and delivery; retain cancellation on every event.
    checkAccess()
    const args = { process: native.process, root: target.real, logicalRoot: root, rootIdentity: target.info, hidden, input, results, check: checkStopped, signal, seen }
    if (kind === "grep") await native.grep({ ...args, include: filter, globalRules, singleFile: !rootDir })
    else await native.files({ ...args, filter })
    if (rootDir && follow) await links(target, inherited, anyGit)
    return true
  }
  if (await tryNative()) { checkAccess(); return }
  if (rootDir) await walk(target, inherited, anyGit)
  else { results.visited++; await processBatch([target], [], anyGit) }
  checkAccess()
}
