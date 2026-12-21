// Minimal MCP stdio client: newline-delimited JSON-RPC 2.0 subset
// (initialize -> notifications/initialized -> tools/list -> tools/call).
// Zero npm dependencies; transport injectable for tests. Every call carries
// a hard timeout whose expiry fails THAT call, never the host session; a
// process exit rejects all in-flight calls and marks the client crashed.
import { spawn } from "node:child_process";
// Spawn environment for the driver subprocess: a MINIMAL whitelist of system
// essentials (PATH so the driver's own children resolve, Windows system
// roots, temp dirs, identity basics) — never the host's full environment.
// Provider API keys and other credentials present in opencode's process env
// must not leak into the driver (spec: process hygiene). The telemetry flag
// rides along from the session.
export const ENV_WHITELIST = [
    "PATH",
    "PATHEXT",
    "ComSpec",
    "SystemRoot",
    "SYSTEMROOT",
    "SystemDrive",
    "SYSTEMDRIVE",
    "windir",
    "WINDIR",
    "LOCALAPPDATA",
    "APPDATA",
    "PROGRAMDATA",
    "TEMP",
    "TMP",
    "HOME",
    "TMPDIR",
    "USERPROFILE",
    "USERNAME",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
];
export function buildChildEnv(extra) {
    const out = {};
    for (const key of ENV_WHITELIST) {
        const v = process.env[key];
        if (typeof v === "string" && v !== "")
            out[key] = v;
    }
    return { ...out, ...extra };
}
/** Real transport over a spawned child process (stdout/stderr line-split). */
export function childTransport(cmd, args, env) {
    const child = spawn(cmd, args, {
        env: buildChildEnv(env),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
    });
    let lineCb = null;
    let exitCb = null;
    // Per-stream buffers: a stdout chunk and a stderr chunk must never share
    // one partial-line buffer (interleaved halves would corrupt JSON lines).
    const makeFeeder = () => {
        let buf = "";
        return (chunk) => {
            buf += chunk;
            let idx;
            while ((idx = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, idx).replace(/\r$/, "");
                buf = buf.slice(idx + 1);
                if (line.trim() && lineCb)
                    lineCb(line);
            }
        };
    };
    const feedOut = makeFeeder();
    const feedErr = makeFeeder();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", feedOut);
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (d) => feedErr(d)); // some servers log JSON to stderr; harmless split
    child.on("exit", (code) => exitCb?.(code ?? null));
    child.on("error", () => exitCb?.(-1)); // spawn/stream error ≡ exit (rejects in-flight)
    return {
        write: (line) => child.stdin.write(line + "\n"),
        pid: () => child.pid,
        onLine: (cb) => {
            lineCb = cb;
        },
        onExit: (cb) => {
            exitCb = cb;
        },
        kill: () => {
            try {
                child.kill();
            }
            catch { }
        },
    };
}
export class McpClient {
    nextId = 1;
    pending = new Map();
    /** Public so ordered-shutdown callers can skip end_session on a dead client. */
    disposed = false;
    transport;
    opts;
    crashed = false;
    serverTools = [];
    /** Advertised input schemas by tool name (null entry = not advertised). */
    serverToolSchemas = {};
    /** true once tools/list produced at least one inputSchema (schema gate UP). */
    schemasAdvertised = false;
    serverInfo = null;
    constructor(transport, opts) {
        this.transport = transport;
        this.opts = opts;
        transport.onLine((line) => this.onLine(line));
        transport.onExit(() => this.onExit());
    }
    onLine(line) {
        let msg;
        try {
            msg = JSON.parse(line);
        }
        catch {
            return; // non-JSON noise (e.g. telemetry notices) is ignored
        }
        if (typeof msg.id !== "number")
            return; // notifications from the server
        const entry = this.pending.get(msg.id);
        if (!entry)
            return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error)
            entry.reject(new Error(String(msg.error.message ?? "MCP error")));
        else
            entry.resolve(msg.result);
    }
    onExit() {
        this.crashed = true;
        for (const [, entry] of this.pending) {
            clearTimeout(entry.timer);
            entry.reject(new Error("cua-driver process exited before responding"));
        }
        this.pending.clear();
    }
    request(method, params, timeoutMs) {
        if (this.disposed)
            return Promise.reject(new Error("MCP client disposed"));
        if (this.crashed)
            return Promise.reject(new Error("cua-driver process has exited; a new one starts on the next call"));
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`${method} timed out after ${timeoutMs}ms (the call failed, not the session; retry or re-capture)`));
            }, timeoutMs);
            timer.unref?.();
            this.pending.set(id, { resolve, reject, timer });
            try {
                this.transport.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
            }
            catch (error) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
    }
    notify(method) {
        if (this.disposed || this.crashed)
            return;
        this.transport.write(JSON.stringify({ jsonrpc: "2.0", method }));
    }
    async initialize(timeoutMs = 20000) {
        const result = (await this.request("initialize", {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: this.opts.name, version: this.opts.version },
        }, timeoutMs));
        this.serverInfo = result?.serverInfo ?? null;
        this.notify("notifications/initialized");
        const tools = (await this.request("tools/list", {}, timeoutMs));
        this.serverTools = Array.isArray(tools?.tools)
            ? tools.tools.map((t) => String(t?.name ?? "")).filter(Boolean)
            : [];
        this.serverToolSchemas = {};
        this.schemasAdvertised = false;
        for (const t of tools?.tools ?? []) {
            const name = String(t?.name ?? "");
            if (!name)
                continue;
            const schema = t?.inputSchema && typeof t.inputSchema === "object" ? t.inputSchema : undefined;
            this.serverToolSchemas[name] = schema;
            if (schema)
                this.schemasAdvertised = true;
        }
    }
    /**
     * Schema gate: true only when the tool's ADVERTISED inputSchema carries a
     * `session` property. absent schema / no properties ⇒ no injection
     * (fail-soft); additionalProperties alone is NOT proof of lifecycle.
     */
    supportsSessionParam(tool) {
        const schema = this.serverToolSchemas[tool];
        const props = schema?.properties;
        return !!props && typeof props === "object" && "session" in props;
    }
    missingTools(required) {
        return required.filter((t) => !this.serverTools.includes(t));
    }
    async call(tool, args, timeoutMs) {
        const result = (await this.request("tools/call", { name: tool, arguments: args }, timeoutMs ?? this.opts.defaultTimeoutMs ?? 30000));
        return {
            content: Array.isArray(result?.content) ? result.content : [],
            isError: result?.isError === true,
            structured: result?.structuredContent,
        };
    }
    dispose() {
        this.disposed = true;
        for (const [, entry] of this.pending) {
            clearTimeout(entry.timer);
            entry.reject(new Error("MCP client disposed"));
        }
        this.pending.clear();
        this.transport.kill();
    }
}
