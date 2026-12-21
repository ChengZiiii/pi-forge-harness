// One rg per query, never a path argument. Only already-authorized bytes cross stdin.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
const preview = (part) => part.text ?? Buffer.from(part.bytes, "base64").toString("utf8");
function parse(line) {
    const { type, data } = JSON.parse(line.toString("utf8"));
    if (type !== "match") {
        if (!["begin", "end", "summary"].includes(type))
            throw new Error("Unexpected ripgrep event");
        return null;
    }
    const text = preview(data.lines);
    return {
        line: data.line_number, offset: data.absolute_offset,
        text: text.length > 2000 ? text.slice(0, 2000) + "..." : text,
        submatches: data.submatches.slice(0, 100).map((m) => ({ text: preview(m.match).slice(0, 2000), start: m.start, end: m.end })),
    };
}
// Await each giant-event fragment before consuming more stdout. No unbounded
// JSON.parse, line queue, or simultaneous per-match extraction sessions.
async function* rows(child, js) {
    let pieces = [], size = 0, id;
    for await (const chunk of child.stdout) {
        for (let start = 0; start < chunk.length;) {
            const lf = chunk.indexOf(10, start);
            const part = chunk.subarray(start, lf === -1 ? chunk.length : lf);
            pieces.push(part);
            size += part.length;
            if (lf !== -1 || size >= 64 * 1024) {
                const bytes = Buffer.concat(pieces, size);
                const open = id === undefined;
                if (size >= 64 * 1024 && open)
                    id = js.openRgStream();
                const row = id === undefined ? parse(bytes) : await js.rgFeed(id, bytes, lf !== -1, open);
                if (lf !== -1 && id !== undefined) {
                    js.rgStreamCancel(id);
                    id = undefined;
                }
                pieces = [];
                size = 0;
                if (row)
                    yield row;
            }
            if (lf === -1)
                break;
            start = lf + 1;
        }
    }
    if (id !== undefined || size)
        throw new Error("Incomplete ripgrep event");
}
export class SearchSession {
    child;
    events;
    closed;
    marker = `forge${randomUUID().replaceAll("-", "")}`;
    offset = 0;
    lines = 0;
    stderr = "";
    failure;
    exited = false;
    constructor(binary, input, js) {
        this.child = spawn(binary, ["--no-config", "--text", "--encoding", "none", "--json", "--line-buffered",
            ...(input.literal ? ["--fixed-strings"] : []), ...(input.caseSensitive === false ? ["--ignore-case"] : []),
            "-e", input.pattern, "-e", this.marker, "--", "-"], { windowsHide: true });
        this.events = rows(this.child, js);
        this.closed = new Promise(resolve => this.child.once("close", code => { this.exited = true; resolve(code); }));
        this.child.on("error", e => { this.failure = e; });
        this.child.stdin.on("error", e => { this.failure ??= e; });
        this.child.stderr.on("data", chunk => { if (this.stderr.length < 4096)
            this.stderr += chunk.toString().slice(0, 4096); });
    }
    async scan(files, emit, complete) {
        // A single bounded write, one position-checked receipt per file. The
        // extra LF terminates only unterminated records; it is never displayed.
        const parts = [];
        for (const bytes of files) {
            if (bytes.includes(this.marker))
                throw new Error("Search framing collision");
            if (bytes.subarray(0, 8192).includes(0))
                throw new Error("Binary content passed to text engine");
            parts.push(bytes);
            if (bytes.length && bytes.at(-1) !== 10)
                parts.push(Buffer.from("\n"));
            parts.push(Buffer.from(this.marker + "\n"));
        }
        this.child.stdin.write(Buffer.concat(parts));
        for (const [i, bytes] of files.entries()) {
            const append = bytes.length > 0 && bytes.at(-1) !== 10;
            const boundary = this.offset + bytes.length + Number(append);
            while (true) {
                const { value: row, done } = await this.events.next();
                if (done) {
                    await this.closed;
                    throw new Error(this.stderr || this.failure?.message || "Missing ripgrep receipt");
                }
                if (row.offset === boundary && row.text === this.marker + "\n") {
                    this.lines = row.line;
                    this.offset = boundary + this.marker.length + 1;
                    complete();
                    break;
                }
                if (!(row.offset >= this.offset && row.offset < boundary && row.line > this.lines))
                    throw new Error("Invalid ripgrep offset");
                row.offset -= this.offset;
                row.line -= this.lines;
                if (append && row.offset + Buffer.byteLength(row.text) === bytes.length + 1 && row.text.endsWith("\n"))
                    row.text = row.text.slice(0, -1);
                emit(i, row);
            }
        }
    }
    async finish() {
        this.child.stdin.end();
        if (!(await this.events.next()).done)
            throw new Error("Unexpected trailing ripgrep match");
        if (await this.closed !== 0 || this.failure)
            throw new Error(this.stderr || this.failure?.message || "ripgrep failed");
    }
    async stop() {
        if (!this.exited) {
            this.child.stdin.destroy();
            this.child.stdout.destroy();
            this.child.kill("SIGKILL");
        }
        await this.closed;
    }
}
