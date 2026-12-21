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
        if (!files.length)
            return;
        // A single bounded write with ONE terminal receipt per batch. The exact
        // byte boundary and line count of every file are known from the bytes we
        // write (plus the synthetic LF that terminates only unterminated
        // records), so every match is mapped and checked against both ranges.
        const parts = [];
        const frames = [];
        let contentBytes = 0, contentLines = 0;
        for (const bytes of files) {
            if (bytes.includes(this.marker))
                throw new Error("Search framing collision");
            if (bytes.subarray(0, 8192).includes(0))
                throw new Error("Binary content passed to text engine");
            const append = bytes.length > 0 && bytes.at(-1) !== 10;
            let lines = 0;
            for (let i = 0; i < bytes.length; i++)
                if (bytes[i] === 10)
                    lines++;
            if (append)
                lines++;
            frames.push({ start: contentBytes, end: contentBytes + bytes.length + Number(append), lineStart: contentLines, lines, length: bytes.length, append });
            parts.push(bytes);
            if (append)
                parts.push(Buffer.from("\n"));
            contentBytes += bytes.length + Number(append);
            contentLines += lines;
        }
        const markerText = this.marker + "\n";
        parts.push(Buffer.from(markerText));
        this.child.stdin.write(Buffer.concat(parts));
        const baseOffset = this.offset, baseLines = this.lines;
        const markerOffset = baseOffset + contentBytes;
        const markerLine = baseLines + contentLines + 1;
        let completed = 0;
        while (true) {
            const { value: row, done } = await this.events.next();
            if (done) {
                await this.closed;
                throw new Error(this.stderr || this.failure?.message || "Missing ripgrep receipt");
            }
            if (row.offset === markerOffset && row.line === markerLine && row.text === markerText) {
                while (completed < files.length) {
                    complete();
                    completed++;
                }
                this.lines = row.line;
                this.offset = markerOffset + this.marker.length + 1;
                return;
            }
            if (!(row.offset >= baseOffset && row.offset < markerOffset && row.line > baseLines && row.line <= baseLines + contentLines))
                throw new Error("Invalid ripgrep offset");
            const relative = row.offset - baseOffset;
            let index = -1;
            for (let i = 0; i < frames.length; i++) {
                const frame = frames[i];
                if (relative >= frame.start && relative < frame.end) {
                    index = i;
                    break;
                }
            }
            if (index === -1)
                throw new Error("Invalid ripgrep offset");
            const frame = frames[index];
            const line = row.line - baseLines - frame.lineStart;
            if (!(line >= 1 && line <= frame.lines))
                throw new Error("Invalid ripgrep offset");
            while (completed < index) {
                complete();
                completed++;
            }
            row.offset = relative - frame.start;
            row.line = line;
            if (frame.append && row.offset + Buffer.byteLength(row.text) === frame.length + 1 && row.text.endsWith("\n"))
                row.text = row.text.slice(0, -1);
            emit(index, row);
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
