import { relative } from "node:path";
import { MAX_SEARCH_OUTPUT_BYTES, MAX_SEARCH_RESULTS } from "./search-types.js";
export class SearchLimit extends Error {
}
function context(bytes, match, count) {
    const lines = [];
    let start = match.offset;
    for (let i = 0; i < count && start > 0; i++)
        start = start <= 1 ? 0 : bytes.lastIndexOf(10, start - 2) + 1;
    let line = Math.max(1, match.line - count);
    while (start < bytes.length && line <= match.line + count) {
        let end = bytes.indexOf(10, start);
        if (end === -1)
            end = bytes.length;
        if (line !== match.line) {
            const text = bytes.toString("utf8", start, Math.min(end, start + 8000)).replace(/\r$/, "");
            lines.push({ line, text: text.length > 2000 ? text.slice(0, 2000) + "..." : text });
        }
        line++;
        start = end + 1;
    }
    return lines;
}
export class SearchResults {
    kind;
    input;
    records = [];
    notices = [];
    limit;
    jsonBytes = 2;
    textBytes = 0;
    lastLine = 0;
    lastPath = "";
    visited = 0;
    read = 0;
    scanned = 0;
    duplicates = 0;
    skipped = 0;
    binary = 0;
    external = 0;
    reason;
    root;
    constructor(kind, input, directory) {
        this.kind = kind;
        this.input = input;
        this.root = directory;
        this.limit = Math.min(MAX_SEARCH_RESULTS, input.limit ?? 100);
    }
    notice(text) { if (this.notices.length < 8)
        this.notices.push(text.slice(0, 220)); }
    skip(path, why) { this.skipped++; this.notice(`skipped target: ${relative(this.root, path)} (${why})`); }
    stop(reason) { this.reason = reason; throw new SearchLimit(reason); }
    add(path, match, bytes) {
        const name = relative(this.root, path);
        const entry = { path: name, type: "file" };
        let item = entry, text = name;
        if (match) {
            if (this.lastPath === path && this.lastLine === match.line) {
                this.duplicates++;
                return;
            }
            this.lastPath = path;
            this.lastLine = match.line;
            const around = this.input.context && bytes ? context(bytes, match, this.input.context) : undefined;
            item = { entry, ...match, context: around };
            const display = [...(around ?? []), match].sort((a, b) => a.line - b.line);
            text = `${name}:\n` + display.map(row => `  ${row === match ? "Line" : "Context"} ${row.line}: ${row.text.replace(/\r?\n$/, "")}`).join("\n");
        }
        const json = Buffer.byteLength(JSON.stringify(item)) + Number(this.records.length > 0);
        const display = Buffer.byteLength(text) + 1;
        if (this.jsonBytes + json > MAX_SEARCH_OUTPUT_BYTES || this.textBytes + display > MAX_SEARCH_OUTPUT_BYTES - 2048)
            this.stop("output byte limit reached");
        this.jsonBytes += json;
        this.textBytes += display;
        this.records.push({ path: name, line: match?.line ?? 0, item, text });
        if (this.records.length >= this.limit)
            this.stop("result limit reached");
        if (this.jsonBytes >= MAX_SEARCH_OUTPUT_BYTES || this.textBytes >= MAX_SEARCH_OUTPUT_BYTES - 2048)
            this.stop("output byte limit reached");
    }
    result(engine, started, timeoutMs, status, failure) {
        const reason = status ? failure?.slice(0, 300) || "search failed" : this.reason ?? (this.skipped ? "targets skipped" : undefined);
        const complete = !reason;
        const elapsedMs = Math.ceil(performance.now() - started);
        const count = this.records.length;
        const guidance = complete ? undefined : "Narrow the directory or file type, or locate filenames first. Do not retry unchanged with a longer timeout.";
        status ??= complete ? "completed" : "partial";
        const scope = (this.input.path || ".").slice(0, 160);
        const heading = `${status === "unconfirmed" ? "unconfirmed (stopping not confirmed)" : status}: ${reason ? reason.slice(0, 300) + "; possibly incomplete" : "scope exhausted"}. ${elapsedMs} ms / ${timeoutMs} ms; ${this.visited} entries visited in ${scope}, ${this.scanned} files checked, ${this.skipped} skipped, ${this.binary} binary excluded, ${this.external} external targets. (forge search: ${engine})`;
        const summary = count
            ? `Found ${count} ${this.kind === "grep" ? "matches" : "files"}`
            : complete
                ? this.kind === "grep"
                    ? this.binary > 0
                        ? `No matches found in eligible text (${this.binary} binary excluded)`
                        : "No matches found"
                    : "No files found"
                : "0 results retained";
        this.records.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line);
        const lines = [heading, ...(guidance ? [guidance] : []), summary, ...this.records.map(r => r.text)];
        let used = Buffer.byteLength(lines.join("\n"));
        for (const note of this.notices) {
            used += Buffer.byteLength(note) + 1;
            if (used > MAX_SEARCH_OUTPUT_BYTES)
                break;
            lines.push(note);
        }
        const content = lines.join("\n");
        return { content, output: this.records.map(r => r.item), metadata: {
                [this.kind === "grep" ? "matches" : "count"]: count, complete, truncated: !complete, status, reason, guidance, engine,
                scope, elapsedMs, timeoutMs, seconds: timeoutMs / 1000, elapsed: elapsedMs / 1000, backend: engine, unknown: status === "unconfirmed", visited: this.visited, read: this.read, scanned: this.scanned, skipped: this.skipped, duplicates: this.duplicates,
                binary: this.binary, external: this.external, outputBytes: Buffer.byteLength(content), limit: this.limit,
            } };
    }
}
