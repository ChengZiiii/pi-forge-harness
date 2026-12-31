import { relative } from "node:path"
import { MAX_SEARCH_OUTPUT_BYTES, MAX_SEARCH_RESULTS, type SearchInput, type SearchKind, type SearchMatch } from "./search-types.js"

export type SearchResult = { content: string; output: unknown[]; metadata: Record<string, unknown> }
export class SearchLimit extends Error {}

function context(bytes: Buffer, match: SearchMatch, count: number) {
  const lines: { line: number; text: string }[] = []
  let start = match.offset
  for (let i = 0; i < count && start > 0; i++) start = start <= 1 ? 0 : bytes.lastIndexOf(10, start - 2) + 1
  let line = Math.max(1, match.line - count)
  while (start < bytes.length && line <= match.line + count) {
    let end = bytes.indexOf(10, start)
    if (end === -1) end = bytes.length
    if (line !== match.line) {
      const text = bytes.toString("utf8", start, Math.min(end, start + 8000)).replace(/\r$/, "")
      lines.push({ line, text: text.length > 2000 ? text.slice(0, 2000) + "..." : text })
    }
    line++; start = end + 1
  }
  return lines
}

export class SearchResults {
  readonly records: { path: string; line: number; item: unknown; text: string }[] = []
  readonly notices: string[] = []
  readonly limit: number
  private jsonBytes = 2
  private textBytes = 0
  private lastLine = 0
  private lastPath = ""
  visited = 0
  /** Host-side body reads only; rg's internal reads are not observable here. */
  read = 0
  scanned = 0
  duplicates = 0
  skipped = 0
  skippedReasons: Record<string, number> = {}
  skippedSamples: { path: string; reason: string }[] = []
  binary = 0
  external = 0
  reason?: string
  nativeUsed = false
  nativeSearchStarts?: number
  /** Native rg exposes file events, not exact directory-entry traversal. */
  visitedExact = true
  /** Native binary detection may be omitted for files that produce no event. */
  binaryExact = true
  fallbackReason?: string
  root: string
  constructor(readonly kind: SearchKind, readonly input: SearchInput, directory: string) {
    this.root = directory
    this.limit = Math.min(MAX_SEARCH_RESULTS, input.limit ?? 100)
  }
  notice(text: string) { if (this.notices.length < 8) this.notices.push(text.slice(0, 220)) }
  skip(path: string, why: string) {
    this.skipped++
    this.skippedReasons[why] = (this.skippedReasons[why] ?? 0) + 1
    if (this.skippedSamples.length < 5) this.skippedSamples.push({ path: relative(this.root, path).slice(0, 240), reason: why.slice(0, 120) })
    this.notice(`skipped target: ${relative(this.root, path)} (${why})`)
  }
  fallback(reason: string) {
    this.nativeUsed = false
    this.fallbackReason ??= reason
    this.notice(`controlled fallback: ${reason}`)
  }
  stop(reason: string): never { this.reason = reason; throw new SearchLimit(reason) }
  add(path: string, match?: SearchMatch, bytes?: Buffer, contextRows?: { line: number; text: string }[]) {
    const name = relative(this.root, path)
    const entry = { path: name, type: "file" }
    let item: unknown = entry, text = name
    if (match) {
      if (this.lastPath === path && this.lastLine === match.line) { this.duplicates++; return }
      this.lastPath = path; this.lastLine = match.line
      const around = contextRows ?? (this.input.context && bytes ? context(bytes, match, this.input.context) : undefined)
      const first = match.submatches[0]
      if (first && first.start >= Buffer.byteLength(match.text.replace(/\.\.\.$/, ""))) {
        match = { ...match, text: `${match.text.slice(0, 1800)} ... [match at byte ${first.start}: ${first.text.slice(0, 160)}]` }
      }
      item = { entry, ...match, context: around }
      const display = [...(around ?? []), match].sort((a, b) => a.line - b.line)
      text = `${name}:\n` + display.map(row => `  ${row === match ? "Line" : "Context"} ${row.line}: ${row.text.replace(/\r?\n$/, "")}`).join("\n")
    }
    const json = Buffer.byteLength(JSON.stringify(item)) + Number(this.records.length > 0)
    const display = Buffer.byteLength(text) + 1
    if (this.jsonBytes + json > MAX_SEARCH_OUTPUT_BYTES || this.textBytes + display > MAX_SEARCH_OUTPUT_BYTES - 2048) this.stop("output byte limit reached")
    this.jsonBytes += json; this.textBytes += display
    this.records.push({ path: name, line: match?.line ?? 0, item, text })
    if (this.records.length >= this.limit) this.stop("result limit reached")
    if (this.jsonBytes >= MAX_SEARCH_OUTPUT_BYTES || this.textBytes >= MAX_SEARCH_OUTPUT_BYTES - 2048) this.stop("output byte limit reached")
  }
  discardCurrentFile(path: string) {
    const name = relative(this.root, path)
    while (this.records.at(-1)?.path === name) {
      const record = this.records.pop()!
      this.textBytes -= Buffer.byteLength(record.text) + 1
      this.jsonBytes -= Buffer.byteLength(JSON.stringify(record.item)) + Number(this.records.length > 0)
    }
  }
  result(engine: string, started: number, timeoutMs: number, status?: string, failure?: string): SearchResult {
    const reason = status ? failure?.slice(0, 300) || "search failed" : this.reason ?? (this.skipped ? "targets skipped" : undefined)
    const complete = !reason
    const elapsedMs = Math.ceil(performance.now() - started)
    const count = this.records.length
    const guidance = complete ? undefined : "Narrow the directory or file type, or locate filenames first. Do not retry unchanged with a longer timeout."
    status ??= complete ? "completed" : "partial"
    const scope = (this.input.path || ".").slice(0, 160)
    const skipDetail = Object.entries(this.skippedReasons).map(([why, n]) => `${why}: ${n}`).join(", ")
    const shownReason = reason === "targets skipped" && skipDetail ? `${reason} (${skipDetail})` : reason
    const visitedLabel = this.nativeUsed ? "native file events observed" : "entries visited"
    const scannedLabel = this.nativeUsed ? "native files inspected" : "files checked"
    const binaryLabel = this.nativeUsed && !this.binaryExact ? `${this.binary} binary detections observed (coverage not exact)` : `${this.binary} binary excluded`
    const heading = `${status === "unconfirmed" ? "unconfirmed (stopping not confirmed)" : status}: ${shownReason ? shownReason.slice(0, 300) + "; possibly incomplete" : "scope exhausted"}. ${elapsedMs} ms / ${timeoutMs} ms; ${this.visited} ${visitedLabel} in ${scope}, ${this.scanned} ${scannedLabel}, ${this.skipped} skipped${skipDetail ? ` (${skipDetail})` : ""}, ${binaryLabel}, ${this.external} external targets. (forge search: ${engine})`
    const summary = count
      ? `Found ${count} ${this.kind === "grep" ? "matches" : "files"}`
        : complete
          ? this.kind === "grep"
            ? this.binary > 0
              ? `No matches found in eligible text (${this.binary} binary excluded)`
              : this.nativeUsed && !this.binaryExact
                ? "No matches found in observed text; binary coverage not exact"
                : "No matches found"
            : "No files found"

        : "0 results retained"
    this.records.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line)
    const lines = [heading, ...(guidance ? [guidance] : []), summary, ...this.records.map(r => r.text)]
    let used = Buffer.byteLength(lines.join("\n"))
    for (const note of this.notices) {
      used += Buffer.byteLength(note) + 1
      if (used > MAX_SEARCH_OUTPUT_BYTES) break
      lines.push(note)
    }
    const content = lines.join("\n")
    return { content, output: this.records.map(r => r.item), metadata: {
      [this.kind === "grep" ? "matches" : "count"]: count, complete, truncated: !complete, status, reason, guidance, engine,
      scope, elapsedMs, timeoutMs, seconds: timeoutMs / 1000, elapsed: elapsedMs / 1000, backend: engine, unknown: status === "unconfirmed", visited: this.visited, read: this.read, scanned: this.scanned, skipped: this.skipped, skippedReasons: { ...this.skippedReasons }, skippedSamples: this.skippedSamples.slice(), duplicates: this.duplicates,
      binary: this.binary, external: this.external, outputBytes: Buffer.byteLength(content), limit: this.limit,
      nativeSearchStarts: this.nativeSearchStarts, native: this.nativeUsed, visitedExact: this.visitedExact, binaryExact: this.binaryExact, ...(this.fallbackReason ? { fallbackReason: this.fallbackReason } : {}),
    } }
  }
}
