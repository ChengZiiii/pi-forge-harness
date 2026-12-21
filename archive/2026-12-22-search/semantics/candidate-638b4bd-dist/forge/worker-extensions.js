/**
 * worker-extensions.ts — explicit, globally trusted external extensions for
 * Forge Workers (unify-worker-harness-runtime 2.4/2.5).
 *
 * Trust is intentionally narrow and hand-registered by the user in the raw
 * global `forgeharness.json`:
 *
 *   {
 *     "workerExtensions": [
 *       { "name": "my-tool", "path": "/abs/my-tool.js", "sha256": "...", "roles": ["coder"] }
 *     ]
 *   }
 *
 * The project `.pi/forgeharness.json` is never consulted for authorization.
 * A role's old `extensions: true` or old list never grants execution by
 * itself: the global registration must name the role and the source digest
 * must still match the bytes actually read. Missing registration means no
 * loading (and no dispatch failure).
 *
 * The audited minimal contract is a single dependency-free `.js`/`.mjs`
 * module exporting a default factory which only calls `pi.registerTool(...)`.
 * The source is screened before its top-level code is evaluated, then the
 * factory runs once against a capture-only Pi API; only validated, frozen
 * tool definitions are handed back as a wrapper factory. This is a narrow
 * audited-extension admission rule, not an operating-system sandbox: the
 * extension still runs in-process and is trusted code once admitted.
 */
import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
/** Typed, fail-closed error. Callers refuse Worker dispatch and show `message`. */
export class WorkerExtensionError extends Error {
    code;
    extensionName;
    path;
    constructor(code, message, details = {}) {
        super(message);
        this.name = "WorkerExtensionError";
        this.code = code;
        this.extensionName = details.extensionName;
        this.path = details.path;
    }
}
// ── Constants / policy tables ───────────────────────────────────────────────
const GLOBAL_FILE_NAME = "forgeharness.json";
const MAX_CONFIG_BYTES = 1_048_576;
const MAX_EXTENSION_BYTES = 262_144;
const MAX_EXTENSION_ENTRIES = 256;
const MAX_TOOLS_PER_EXTENSION = 64;
const MAX_SCHEMA_BYTES = 65_536;
const MAX_SCHEMA_DEPTH = 32;
const SHA256_RE = /^[a-f0-9]{64}$/;
const EXTENSION_NAME_RE = /^[^\s/\\\x00-\x1f\x7f]{1,100}$/u;
const ROLE_NAME_RE = /^[^\x00-\x1f\x7f]{1,100}$/u;
const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TOOL_KEYS = new Set(["name", "label", "description", "parameters", "execute"]);
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WORKSPACE_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const FORGE_ALIAS_EXACT = new Set([
    "forge",
    "pi-forge",
    "pi-forge-harness",
    "pi-forge-delivery",
    "forgeharness",
    "forge-harness",
    "opencode-forge",
    "pi-agents",
]);
const RESERVED_TOOL_NAMES = new Set([
    // Pi built-ins / Forge search aliases.
    "read", "bash", "edit", "write", "grep", "find", "ls",
    // Forge orchestration and communication tools.
    "Agent", "get_subagent_result", "steer_subagent", "send_subagent_message", "respond_to_coordinator",
    // Forge UI / desktop / todo tools.
    "todo", "computer", "computer_status",
    // Optional context-mode tools.
    "ctx_execute", "ctx_execute_file", "ctx_search", "ctx_index", "ctx_batch_execute", "ctx_stats",
    // Workflow tools registered by Forge.
    "plan_write", "plan_help", "plan_list", "plan_show", "plan_new", "plan_enter", "plan_edit",
    "plan_exit", "plan_approve", "plan_approve_run", "plan_run", "plan_pause", "plan_resume",
    "plan_stop", "plan_handoff", "plan_tick", "plan_close", "plan_reopen", "plan_discard",
    "goal_write", "goal_approve", "goal_check", "goal_pause", "goal_resume", "goal_discard",
    "goal_complete", "goal_attach", "goal_detach",
    "crew_begin", "crew_close", "swarm_begin", "swarm_close", "swarm_status", "swarm_update",
]);
const FORBIDDEN_IDENTIFIERS = new Set([
    // Module loading / dynamic code / host escape.
    "import", "require", "importScripts", "module", "exports", "__dirname", "__filename",
    "eval", "Function", "WebAssembly", "constructor", "prototype", "__proto__", "Proxy", "Reflect",
    // Node / process / network / timers / global objects.
    "process", "globalThis", "global", "window", "self", "Deno", "Bun", "Buffer", "console",
    "fetch", "XMLHttpRequest", "WebSocket", "EventSource", "Worker", "SharedWorker",
    "setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "clearImmediate",
    "queueMicrotask",
    // Statements that hide scope / make static audit ambiguous.
    "with",
]);
// ExtensionAPI members beyond registerTool. Any property read of these is
// rejected during static audit (before module evaluation), and the capture
// proxy rejects all undeclared API access again at runtime.
const FORBIDDEN_API_PROPERTIES = new Set([
    "on", "registerCommand", "registerShortcut", "registerFlag", "registerProvider",
    "registerMessageRenderer", "registerMarkdownTransformer", "setEditorComponent",
    "sendMessage", "appendEntry", "setSessionName", "setLabel", "setActiveTools",
    "getActiveTools", "getCommands", "getFlags", "getAllTools", "events",
    "hasUI", "ui", "sessionManager", "modelRegistry",
]);
// ── Small helpers ───────────────────────────────────────────────────────────
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function errorCode(error) {
    return error?.code;
}
function normalizePathForCompare(value) {
    let normalized = value.replace(/\\/g, "/");
    if (/^[A-Za-z]:\//.test(normalized))
        normalized = normalized.toLowerCase();
    if (normalized.length > 1 && normalized.endsWith("/"))
        normalized = normalized.slice(0, -1);
    return normalized;
}
function isWithin(root, candidate) {
    const rel = relative(normalizePathForCompare(root), normalizePathForCompare(candidate));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
function isForgeAliasName(name) {
    const lower = name.toLowerCase();
    const compact = lower.replace(/[-_.\s]/g, "");
    return FORGE_ALIAS_EXACT.has(lower)
        || /^(?:pi[-_]?)?forge(?:$|[-_.])/.test(lower)
        || lower.startsWith("opencode-forge")
        || /^pi[-_]?agents(?:$|[-_.])/.test(lower)
        || compact === "piforge"
        || compact === "piforgeharness"
        || compact === "forgeharness"
        || compact === "opencodeforge"
        || compact === "piagents";
}
function isReservedToolName(name) {
    return RESERVED_TOOL_NAMES.has(name)
        || /^(?:plan|goal|crew|swarm)_/.test(name)
        || /^ctx_/.test(name)
        || /^computer_/.test(name);
}
function validateExtensionName(value) {
    if (typeof value !== "string")
        return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed !== value || !EXTENSION_NAME_RE.test(trimmed))
        return undefined;
    return trimmed;
}
function validateRoleNameValue(value) {
    if (typeof value !== "string")
        return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed !== value || !ROLE_NAME_RE.test(trimmed) || trimmed.includes("*"))
        return undefined;
    return trimmed;
}
function normalizeInputRoleName(value) {
    if (typeof value !== "string") {
        throw new WorkerExtensionError("invalid_input", "roleName must be a non-empty string");
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 100 || /[\x00-\x1f\x7f]/.test(trimmed)) {
        throw new WorkerExtensionError("invalid_input", "roleName must be a non-empty string without control characters");
    }
    return trimmed;
}
function normalizePermission(value) {
    if (value === true || value === false)
        return value;
    if (!Array.isArray(value)) {
        throw new WorkerExtensionError("invalid_input", "extensions permission must be true, false, or an array of extension names");
    }
    const seen = new Map();
    for (const item of value) {
        if (typeof item !== "string") {
            throw new WorkerExtensionError("invalid_input", "extensions permission names must be strings");
        }
        const trimmed = item.trim();
        if (!trimmed || trimmed !== item || /[\x00-\x1f\x7f]/.test(trimmed)) {
            throw new WorkerExtensionError("invalid_input", "extensions permission contains an invalid extension name");
        }
        const key = trimmed.toLowerCase();
        if (!seen.has(key))
            seen.set(key, trimmed);
    }
    const names = [...seen.values()];
    return names.length > 0 ? names : false;
}
function normalizeAuthorizedTools(value) {
    if (value === undefined)
        return [];
    if (!Array.isArray(value)) {
        throw new WorkerExtensionError("invalid_input", "authorizedTools must be an array of tool names");
    }
    const names = [];
    const seen = new Set();
    for (const item of value) {
        if (typeof item !== "string") {
            throw new WorkerExtensionError("invalid_input", "authorizedTools must contain strings");
        }
        const trimmed = item.trim();
        if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
            throw new WorkerExtensionError("invalid_input", "authorizedTools contains an invalid tool name");
        }
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            names.push(trimmed);
        }
    }
    return names;
}
function resolveAgentDir(value) {
    if (value === undefined) {
        try {
            const dir = getAgentDir();
            if (typeof dir === "string" && dir.trim())
                return dir;
        }
        catch {
            // fall through to invalid input below
        }
        throw new WorkerExtensionError("invalid_input", "global agent directory is unavailable");
    }
    if (typeof value !== "string" || !value.trim()) {
        throw new WorkerExtensionError("invalid_input", "agentDir must be a non-empty string");
    }
    return resolve(value);
}
function restrictionsFor(input, authorizedTools) {
    const reasons = [];
    if (input.restricted === true)
        reasons.push("role is explicitly restricted");
    if (input.readOnly === true)
        reasons.push("role is read-only");
    if (input.scopedFiles === true)
        reasons.push("role has strict file scope");
    if (input.isolated === true)
        reasons.push("role is isolated");
    if (authorizedTools.length === 0) {
        reasons.push("role has no authorized tools");
    }
    else if (authorizedTools.every((tool) => READ_ONLY_TOOLS.has(tool))) {
        reasons.push("role has only read-only tools");
    }
    return reasons;
}
function readRegularFile(target, limit) {
    let before;
    try {
        before = lstatSync(target, { bigint: true });
    }
    catch (error) {
        return { ok: false, code: "unreadable", reason: `cannot stat ${target}: ${errorMessage(error)}` };
    }
    if (before.isSymbolicLink()) {
        return { ok: false, code: "unreadable", reason: "symlink is not allowed; register the real file path" };
    }
    if (!before.isFile()) {
        return { ok: false, code: "unreadable", reason: "path is not a regular file" };
    }
    if (before.nlink !== 1n) {
        return { ok: false, code: "unreadable", reason: "hard-linked files are not allowed" };
    }
    if (before.size > BigInt(limit)) {
        return { ok: false, code: "unreadable", reason: `file exceeds ${limit} bytes` };
    }
    let realPath;
    try {
        const realFn = realpathSync.native ?? realpathSync;
        realPath = realFn(target);
    }
    catch (error) {
        return { ok: false, code: "unreadable", reason: `cannot resolve real path: ${errorMessage(error)}` };
    }
    let fd;
    try {
        fd = openSync(target, fsConstants.O_RDONLY);
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n
            || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
            return { ok: false, code: "unreadable", reason: "source changed before it could be read" };
        }
        const bytes = readFileSync(fd);
        const finalFd = fstatSync(fd, { bigint: true });
        let after;
        try {
            after = lstatSync(target, { bigint: true });
        }
        catch (error) {
            return { ok: false, code: "unreadable", reason: `cannot restat source: ${errorMessage(error)}` };
        }
        let finalReal;
        try {
            const realFn = realpathSync.native ?? realpathSync;
            finalReal = realFn(target);
        }
        catch (error) {
            return { ok: false, code: "unreadable", reason: `cannot re-resolve source: ${errorMessage(error)}` };
        }
        if (bytes.length > limit
            || after.isSymbolicLink() || !after.isFile() || after.nlink !== 1n
            || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
            || finalFd.dev !== before.dev || finalFd.ino !== before.ino || finalFd.size !== before.size
            || finalReal !== realPath) {
            return { ok: false, code: "unreadable", reason: "source changed while it was being read" };
        }
        return { ok: true, bytes, realPath };
    }
    catch (error) {
        return { ok: false, code: "unreadable", reason: `cannot read ${target}: ${errorMessage(error)}` };
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { /* ignore */ }
        }
    }
}
function sha256Hex(bytes) {
    return createHash("sha256").update(bytes).digest("hex");
}
function parseRegistryEntry(raw, index, agentDir) {
    const record = isRecord(raw) ? raw : undefined;
    const rawNameValue = record?.name;
    const name = typeof rawNameValue === "string" && rawNameValue.trim()
        ? rawNameValue.trim()
        : `#${index + 1}`;
    const structuralErrors = [];
    if (!record) {
        structuralErrors.push("entry must be an object");
        return {
            index, name, path: "", rawPath: "", sha256: "", roles: [],
            structuralErrors, forgeAlias: isForgeAliasName(name), duplicateReasons: [],
        };
    }
    if (!validateExtensionName(rawNameValue)) {
        structuralErrors.push("name must be a non-empty string without whitespace or control characters");
    }
    const rawPath = typeof record.path === "string" ? record.path.trim() : "";
    if (!rawPath || rawPath.includes("\0")) {
        structuralErrors.push("path must be a non-empty string");
    }
    else if (rawPath.length > 4096) {
        structuralErrors.push("path is too long");
    }
    const shaValue = typeof record.sha256 === "string" ? record.sha256.trim().toLowerCase() : "";
    if (!SHA256_RE.test(shaValue)) {
        structuralErrors.push("sha256 must be a 64-character hex digest");
    }
    const roles = [];
    if (!Array.isArray(record.roles) || record.roles.length === 0) {
        structuralErrors.push("roles must be a non-empty array of role names");
    }
    else {
        const seenRoles = new Set();
        for (const item of record.roles) {
            const role = validateRoleNameValue(item);
            if (!role) {
                structuralErrors.push("roles contains an invalid role name");
                break;
            }
            const key = role.toLowerCase();
            if (!seenRoles.has(key)) {
                seenRoles.add(key);
                roles.push(role);
            }
        }
    }
    const resolvedPath = rawPath ? resolve(agentDir, rawPath) : "";
    const forgeAlias = isForgeAliasName(name)
        || Boolean(resolvedPath && isWithin(WORKSPACE_ROOT, resolvedPath));
    return {
        index,
        name,
        path: resolvedPath,
        rawPath,
        sha256: shaValue,
        roles,
        structuralErrors,
        forgeAlias,
        duplicateReasons: [],
    };
}
function readRegistry(agentDir) {
    const configPath = join(agentDir, GLOBAL_FILE_NAME);
    const read = readRegularFile(configPath, MAX_CONFIG_BYTES);
    if (!read.ok) {
        // A missing global file simply means "no extensions registered". Any
        // other unreadable state (symlink, directory, oversized, malformed) is
        // reported so the UI can explain why trust cannot be verified.
        try {
            lstatSync(configPath);
        }
        catch (error) {
            if (errorCode(error) === "ENOENT")
                return { configPath, entries: [] };
        }
        return { configPath, entries: [], registryError: read.reason };
    }
    let parsed;
    try {
        parsed = JSON.parse(read.bytes.toString("utf8"));
    }
    catch (error) {
        return { configPath, entries: [], registryError: `global settings JSON is invalid: ${errorMessage(error)}` };
    }
    if (!isRecord(parsed)) {
        return { configPath, entries: [], registryError: "global settings root must be a JSON object" };
    }
    const rawList = parsed.workerExtensions;
    if (rawList === undefined) {
        return { configPath, entries: [] };
    }
    if (!Array.isArray(rawList)) {
        return { configPath, entries: [], registryError: "workerExtensions must be an array" };
    }
    if (rawList.length > MAX_EXTENSION_ENTRIES) {
        return { configPath, entries: [], registryError: `workerExtensions exceeds ${MAX_EXTENSION_ENTRIES} entries` };
    }
    const entries = rawList.map((raw, index) => parseRegistryEntry(raw, index, agentDir));
    // Duplicate names (case-insensitive) or duplicate canonical paths are
    // rejected as duplicate sources; both entries are marked so selection
    // cannot pick one by iteration order.
    const byName = new Map();
    const byPath = new Map();
    for (const entry of entries) {
        if (validateExtensionName(entry.name)) {
            const key = entry.name.toLowerCase();
            byName.set(key, [...(byName.get(key) ?? []), entry]);
        }
        if (entry.path) {
            const key = normalizePathForCompare(entry.path);
            byPath.set(key, [...(byPath.get(key) ?? []), entry]);
        }
    }
    for (const [name, list] of byName) {
        if (list.length < 2)
            continue;
        for (const entry of list)
            entry.duplicateReasons.push(`duplicate extension name "${name}"`);
    }
    for (const list of byPath.values()) {
        if (list.length < 2)
            continue;
        for (const entry of list)
            entry.duplicateReasons.push("duplicate extension source path");
    }
    return { configPath, entries };
}
class AuditSyntaxError extends Error {
}
function tokenizeJavaScript(source) {
    const tokens = [];
    const length = source.length;
    let index = 0;
    const canStartRegex = () => {
        const previous = tokens[tokens.length - 1];
        if (!previous)
            return true;
        if (previous.kind === "punct")
            return ![")", "]", "}", "++", "--"].includes(previous.value);
        if (previous.kind === "ident") {
            return ["return", "case", "throw", "else", "do", "in", "of", "typeof", "instanceof", "new", "delete", "void", "yield", "await"].includes(previous.value);
        }
        return false;
    };
    const readString = (quote) => {
        let content = "";
        index++;
        while (index < length) {
            const ch = source[index];
            if (ch === "\\") {
                if (index + 1 >= length)
                    throw new AuditSyntaxError("unterminated escape in string");
                content += source.slice(index, index + 2);
                index += 2;
                continue;
            }
            if (ch === quote) {
                index++;
                return content;
            }
            if (ch === "\n" || ch === "\r")
                throw new AuditSyntaxError("unterminated string literal");
            content += ch;
            index++;
        }
        throw new AuditSyntaxError("unterminated string literal");
    };
    const readRegex = () => {
        index++;
        let inClass = false;
        while (index < length) {
            const ch = source[index];
            if (ch === "\\") {
                index += 2;
                continue;
            }
            if (ch === "[")
                inClass = true;
            else if (ch === "]")
                inClass = false;
            else if (ch === "/" && !inClass) {
                index++;
                while (index < length && /[A-Za-z]/.test(source[index]))
                    index++;
                return;
            }
            else if (ch === "\n" || ch === "\r") {
                throw new AuditSyntaxError("unterminated regular expression literal");
            }
            index++;
        }
        throw new AuditSyntaxError("unterminated regular expression literal");
    };
    const readTemplate = () => {
        index++; // opening backtick
        let content = "";
        let hasExpression = false;
        let hasEscape = false;
        while (index < length) {
            const ch = source[index];
            if (ch === "\\") {
                hasEscape = true;
                content += source.slice(index, index + 2);
                index += 2;
                continue;
            }
            if (ch === "`") {
                index++;
                tokens.push({ kind: "template", value: hasExpression || hasEscape ? "" : content });
                return;
            }
            if (ch === "$" && source[index + 1] === "{") {
                hasExpression = true;
                index += 2;
                scanTokens(true);
                continue;
            }
            content += ch;
            index++;
        }
        throw new AuditSyntaxError("unterminated template literal");
    };
    const scanTokens = (stopAtClosingBrace) => {
        const local = [];
        let braceDepth = 0;
        const push = (token) => {
            tokens.push(token);
            local.push(token);
        };
        while (index < length) {
            const ch = source[index];
            if (/\s/.test(ch)) {
                index++;
                continue;
            }
            if (ch === "/") {
                const next = source[index + 1];
                if (next === "/") {
                    index += 2;
                    while (index < length && source[index] !== "\n" && source[index] !== "\r")
                        index++;
                    continue;
                }
                if (next === "*") {
                    index += 2;
                    let closed = false;
                    while (index + 1 < length) {
                        if (source[index] === "*" && source[index + 1] === "/") {
                            index += 2;
                            closed = true;
                            break;
                        }
                        index++;
                    }
                    if (!closed)
                        throw new AuditSyntaxError("unterminated block comment");
                    continue;
                }
                if (canStartRegex()) {
                    readRegex();
                    push({ kind: "punct", value: "REGEX" });
                    continue;
                }
                push({ kind: "punct", value: "/" });
                index++;
                continue;
            }
            if (ch === "'" || ch === "\"") {
                const content = readString(ch);
                push({ kind: "string", value: content });
                continue;
            }
            if (ch === "`") {
                // readTemplate writes into both tokens and local via its own pushes;
                // mirror the template token into local as well by reading before/after.
                const before = tokens.length;
                readTemplate();
                for (let i = before; i < tokens.length; i++)
                    local.push(tokens[i]);
                continue;
            }
            if (ch === "{") {
                braceDepth++;
                index++;
                push({ kind: "punct", value: "{" });
                continue;
            }
            if (ch === "}") {
                if (stopAtClosingBrace && braceDepth === 0) {
                    index++;
                    return local;
                }
                if (braceDepth > 0)
                    braceDepth--;
                index++;
                push({ kind: "punct", value: "}" });
                continue;
            }
            if (/[A-Za-z_$]/.test(ch)) {
                let end = index + 1;
                while (end < length && /[A-Za-z0-9_$]/.test(source[end]))
                    end++;
                push({ kind: "ident", value: source.slice(index, end) });
                index = end;
                continue;
            }
            if (/[0-9]/.test(ch)) {
                let end = index + 1;
                while (end < length && /[0-9A-Za-z_.]/.test(source[end]))
                    end++;
                push({ kind: "number", value: source.slice(index, end) });
                index = end;
                continue;
            }
            push({ kind: "punct", value: ch });
            index++;
        }
        if (stopAtClosingBrace)
            throw new AuditSyntaxError("unterminated template expression");
        return local;
    };
    // Call the top-level scanner. It returns its own token list; `tokens` holds
    // every token in source order (including template-expression tokens).
    scanTokens(false);
    return tokens;
}
function extractStaticTools(tokens) {
    const tools = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind !== "ident" || token.value !== "registerTool")
            continue;
        const previous = tokens[i - 1];
        if (!previous || previous.kind !== "punct" || previous.value !== ".") {
            return { ok: false, code: "audit_failed", reason: "registerTool must be invoked as pi.registerTool(...)" };
        }
        const open = tokens[i + 1];
        const objectStart = tokens[i + 2];
        if (!open || open.kind !== "punct" || open.value !== "("
            || !objectStart || objectStart.kind !== "punct" || objectStart.value !== "{") {
            return {
                ok: false,
                code: "audit_failed",
                reason: "registerTool must receive an inline object literal with a literal name property",
            };
        }
        // Walk the registerTool argument object at depth 1 and find `name: "..."`.
        let depth = 0;
        let foundName;
        let closedAt = -1;
        for (let j = i + 2; j < tokens.length; j++) {
            const current = tokens[j];
            if (current.kind === "punct" && (current.value === "{" || current.value === "[" || current.value === "(")) {
                depth++;
                continue;
            }
            if (current.kind === "punct" && (current.value === "}" || current.value === "]" || current.value === ")")) {
                depth--;
                if (depth === 0) {
                    closedAt = j;
                    break;
                }
                continue;
            }
            if (depth !== 1)
                continue;
            const isNameKey = (current.kind === "ident" && current.value === "name")
                || (current.kind === "string" && current.value === "name");
            if (!isNameKey)
                continue;
            const previous = tokens[j - 1];
            const atPropertyStart = previous?.kind === "punct" && (previous.value === "{" || previous.value === ",");
            if (!atPropertyStart)
                continue; // e.g. ternary `cond ? name : "x"`, not a property key
            const colon = tokens[j + 1];
            const value = tokens[j + 2];
            if (!colon || colon.kind !== "punct" || colon.value !== ":"
                || !value || (value.kind !== "string" && value.kind !== "template")) {
                return { ok: false, code: "audit_failed", reason: "tool name must be a literal string" };
            }
            if (foundName !== undefined) {
                return { ok: false, code: "audit_failed", reason: "registerTool object declares name more than once" };
            }
            foundName = value.value;
        }
        if (closedAt === -1 || !foundName) {
            return {
                ok: false,
                code: "audit_failed",
                reason: "registerTool object must declare a literal name property",
            };
        }
        const closeParen = tokens[closedAt + 1];
        if (!closeParen || closeParen.kind !== "punct" || closeParen.value !== ")") {
            return { ok: false, code: "audit_failed", reason: "registerTool accepts one inline object argument" };
        }
        tools.push(foundName);
    }
    if (tools.length === 0) {
        return { ok: false, code: "audit_failed", reason: "extension must register at least one tool" };
    }
    if (tools.length > MAX_TOOLS_PER_EXTENSION) {
        return { ok: false, code: "audit_failed", reason: `extension registers more than ${MAX_TOOLS_PER_EXTENSION} tools` };
    }
    return { ok: true, tools };
}
function auditSource(source) {
    let tokens;
    try {
        tokens = tokenizeJavaScript(source);
    }
    catch (error) {
        return { ok: false, code: "audit_failed", reason: errorMessage(error) };
    }
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind === "ident" && FORBIDDEN_IDENTIFIERS.has(token.value)) {
            return { ok: false, code: "audit_failed", reason: `unsupported construct "${token.value}" in audited tool extension` };
        }
        if (token.kind === "punct" && token.value === ".") {
            const property = tokens[i + 1];
            if (property?.kind === "ident" && FORBIDDEN_API_PROPERTIES.has(property.value)) {
                return {
                    ok: false,
                    code: "audit_failed",
                    reason: `unsupported Pi API member ".${property.value}" in audited tool extension`,
                };
            }
        }
    }
    let exportCount = 0;
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind !== "ident" || token.value !== "export")
            continue;
        exportCount++;
        const next = tokens[i + 1];
        if (!next || next.kind !== "ident" || next.value !== "default") {
            return { ok: false, code: "audit_failed", reason: "only a single default export is allowed" };
        }
        const factoryStart = tokens[i + 2];
        const afterAsync = tokens[i + 3];
        const isFunction = factoryStart?.kind === "ident" && factoryStart.value === "function";
        const isAsyncFunction = factoryStart?.kind === "ident" && factoryStart.value === "async"
            && afterAsync?.kind === "ident" && afterAsync.value === "function";
        const isArrow = factoryStart?.kind === "punct" && factoryStart.value === "(";
        if (!isFunction && !isAsyncFunction && !isArrow) {
            return {
                ok: false,
                code: "audit_failed",
                reason: "default export must be an inline factory function",
            };
        }
    }
    if (exportCount !== 1) {
        return { ok: false, code: "audit_failed", reason: "extension must have exactly one default export factory" };
    }
    // The data URL is cached by Node. Only the factory may own mutable state.
    const invalid = { ok: false, code: "audit_failed", reason: "expected a single factory without module-level code" };
    if (tokens[0]?.value !== "export")
        return invalid;
    const body = tokens.findIndex(t => t.kind === "punct" && t.value === "{");
    if (body < 0)
        return invalid;
    const header = tokens.slice(0, body).map(t => t.value).join(" ");
    if (!/^export default (?:(?:async )?function (?:[\w$]+ )?\( [\w$]+ \)|\( [\w$]+ \) = >)$/.test(header))
        return invalid;
    let depth = 0;
    for (let i = body; i < tokens.length; i++) {
        const token = tokens[i];
        if (token.kind !== "punct")
            continue;
        if (token.value === "{")
            depth++;
        if (token.value === "}" && --depth === 0) {
            if (tokens.slice(i + 1).some(t => t.kind !== "punct" || t.value !== ";"))
                return invalid;
            break;
        }
    }
    if (depth !== 0)
        return invalid;
    const extracted = extractStaticTools(tokens);
    if (!extracted.ok)
        return extracted;
    return { ok: true, tokens, tools: extracted.tools };
}
function validateStaticTools(tools, authorizedTools) {
    if (tools.length === 0) {
        return { ok: false, code: "no_tools", reason: "extension registers no tools" };
    }
    const seen = new Set();
    const output = [];
    for (const tool of tools) {
        if (!TOOL_NAME_RE.test(tool)) {
            return { ok: false, code: "invalid_registration", reason: `invalid tool name ${JSON.stringify(tool)}` };
        }
        if (isReservedToolName(tool)) {
            return { ok: false, code: "registration_conflict", reason: `tool "${tool}" conflicts with a Forge/core tool` };
        }
        if (seen.has(tool)) {
            return { ok: false, code: "registration_conflict", reason: `tool "${tool}" is registered more than once` };
        }
        if (!authorizedTools.has(tool)) {
            return { ok: false, code: "unauthorized_tool", reason: `tool "${tool}" is not explicitly authorized for this Worker` };
        }
        seen.add(tool);
        output.push(tool);
    }
    return { ok: true, tools: output };
}
function verifySource(entry, authorizedTools) {
    const lower = entry.path.toLowerCase();
    if (!lower.endsWith(".js") && !lower.endsWith(".mjs")) {
        return { ok: false, code: "invalid_registration", reason: "extension source must be a single .js or .mjs file" };
    }
    const read = readRegularFile(entry.path, MAX_EXTENSION_BYTES);
    if (!read.ok)
        return { ok: false, code: read.code, reason: read.reason };
    if (isWithin(WORKSPACE_ROOT, read.realPath)) {
        return { ok: false, code: "forge_alias", reason: "extension source resolves inside the Forge package" };
    }
    const actualSha = sha256Hex(read.bytes);
    if (actualSha !== entry.sha256) {
        return {
            ok: false,
            code: "hash_mismatch",
            reason: "source bytes do not match the sha256 recorded in the global registration",
        };
    }
    let text;
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
    }
    catch {
        return { ok: false, code: "audit_failed", reason: "extension source is not valid UTF-8" };
    }
    if (text.includes("\0")) {
        return { ok: false, code: "audit_failed", reason: "extension source contains a NUL byte" };
    }
    const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
    const audit = auditSource(withoutBom);
    if (!audit.ok)
        return audit;
    const tools = validateStaticTools(audit.tools, authorizedTools ?? new Set(audit.tools));
    if (!tools.ok)
        return tools;
    return { ok: true, text: withoutBom, toolNames: tools.tools };
}
// ── Shared evaluation (preview and load use the same decisions) ─────────────
export function listWorkerExtensionToolCatalog(input) {
    const registry = readRegistry(resolveAgentDir(input.agentDir));
    if (registry.registryError)
        return { toolNames: [], registryError: registry.registryError };
    const role = normalizeInputRoleName(input.roleName).toLowerCase();
    const counts = new Map();
    for (const entry of registry.entries) {
        if (entry.forgeAlias || entry.structuralErrors.length || entry.duplicateReasons.length)
            continue;
        if (!entry.roles.some(name => name.toLowerCase() === role))
            continue;
        const source = verifySource(entry);
        if (!source.ok)
            continue;
        for (const name of source.toolNames)
            counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    return { toolNames: [...counts.keys()].filter(name => counts.get(name) === 1) };
}
function planWorkerExtensions(params) {
    const { roleName, permission, authorizedTools, restrictions, agentDir } = params;
    const restricted = restrictions.length > 0;
    const registry = readRegistry(agentDir);
    const roleKey = roleName.toLowerCase();
    const permissionKeys = Array.isArray(permission) ? new Set(permission.map((name) => name.toLowerCase())) : undefined;
    const authorizedSet = new Set(authorizedTools);
    const plans = [];
    const matchedListNames = new Set();
    for (const entry of registry.entries) {
        const selected = permission === true
            || (permissionKeys !== undefined && permissionKeys.has(entry.name.toLowerCase()));
        if (permissionKeys && permissionKeys.has(entry.name.toLowerCase()))
            matchedListNames.add(entry.name.toLowerCase());
        if (permission === false) {
            plans.push({
                entry, selected: false, status: "disabled",
                reasonCode: "extensions_disabled", reason: "external extensions are disabled for this role",
            });
            continue;
        }
        if (!selected) {
            plans.push({
                entry, selected: false, status: "not-selected",
                reasonCode: "not_selected", reason: "role extension list does not include this extension",
            });
            continue;
        }
        if (!entry.roles.some((role) => role.toLowerCase() === roleKey)) {
            plans.push({
                entry, selected: true, status: "role-not-listed",
                reasonCode: "role_not_listed", reason: `global registration does not list role "${roleName}"`,
            });
            continue;
        }
        if (entry.forgeAlias) {
            plans.push({
                entry, selected: true, status: "blocked",
                reasonCode: "forge_alias", reason: "Forge itself and its aliases/paths cannot be Worker extensions",
            });
            continue;
        }
        if (entry.structuralErrors.length > 0) {
            plans.push({
                entry, selected: true, status: "blocked",
                reasonCode: "invalid_registration", reason: entry.structuralErrors.join("; "),
            });
            continue;
        }
        if (entry.duplicateReasons.length > 0) {
            plans.push({
                entry, selected: true, status: "blocked",
                reasonCode: "duplicate_source", reason: entry.duplicateReasons.join("; "),
            });
            continue;
        }
        if (restricted) {
            plans.push({
                entry, selected: true, status: "restricted",
                reasonCode: "restricted_role", reason: `restricted Worker does not execute external extensions (${restrictions.join("; ")})`,
            });
            continue;
        }
        const verified = verifySource(entry, authorizedSet);
        if (!verified.ok) {
            plans.push({
                entry, selected: true, status: "blocked",
                reasonCode: verified.code, reason: verified.reason,
            });
            continue;
        }
        plans.push({
            entry, selected: true, status: "effective",
            reasonCode: "effective", reason: "registered, allowed by role, source verified and tools explicitly authorized",
            toolNames: verified.toolNames,
            sourceText: verified.text,
        });
    }
    // Names selected by a list but absent from the global registry are old
    // configuration, not authorization. They are skipped (never loaded, never
    // treated as dispatch failure).
    if (Array.isArray(permission)) {
        for (const requestedName of permission) {
            if (matchedListNames.has(requestedName.toLowerCase()))
                continue;
            const synthetic = {
                index: registry.entries.length,
                name: requestedName,
                path: "",
                rawPath: "",
                sha256: "",
                roles: [],
                structuralErrors: [],
                forgeAlias: false,
                duplicateReasons: [],
            };
            plans.push({
                entry: synthetic,
                selected: true,
                status: "unregistered",
                reasonCode: registry.registryError ? "registry_unavailable" : "unregistered",
                reason: registry.registryError
                    ? `global workerExtensions registry is unavailable: ${registry.registryError}`
                    : "extension is not registered in global forgeharness.json workerExtensions",
            });
        }
    }
    // Cross-extension tool conflicts are decided before any module executes.
    const toolOwners = new Map();
    for (const plan of plans) {
        if (plan.status !== "effective")
            continue;
        for (const tool of plan.toolNames ?? []) {
            toolOwners.set(tool, [...(toolOwners.get(tool) ?? []), plan]);
        }
    }
    const conflicts = new Map();
    for (const [tool, owners] of toolOwners) {
        if (owners.length < 2)
            continue;
        const names = owners.map((owner) => owner.entry.name).join(", ");
        for (const owner of owners) {
            conflicts.set(owner, [...(conflicts.get(owner) ?? []), `tool "${tool}" conflicts across extensions (${names})`]);
        }
    }
    for (const [plan, reasons] of conflicts) {
        plan.status = "blocked";
        plan.reasonCode = "registration_conflict";
        plan.reason = reasons.join("; ");
        plan.toolNames = undefined;
        plan.sourceText = undefined;
    }
    const blocked = plans.filter((plan) => plan.status === "blocked");
    if (blocked.length) {
        for (const plan of plans) {
            if (plan.status !== "effective")
                continue;
            plan.status = "blocked";
            plan.reasonCode = blocked[0].reasonCode;
            plan.reason = `Dispatch blocked by ${blocked[0].entry.name}`;
        }
    }
    const effective = plans.filter((plan) => plan.status === "effective");
    return {
        configPath: registry.configPath,
        registryError: registry.registryError,
        restricted,
        restrictions,
        entries: plans,
        effective,
        blocked,
    };
}
function toSkip(plan) {
    return { name: plan.entry.name, reasonCode: plan.reasonCode, reason: plan.reason };
}
// ── Public preview ──────────────────────────────────────────────────────────
/**
 * Synchronous, side-effect-free preview. It reads and statically screens the
 * registered source bytes but never imports or executes extension code.
 * Tool authorization is checked against `authorizedTools` with the same
 * rules used by `loadWorkerExtensions`.
 */
export function previewWorkerExtensions(input) {
    if (!isRecord(input)) {
        throw new WorkerExtensionError("invalid_input", "previewWorkerExtensions input must be an object");
    }
    const roleName = normalizeInputRoleName(input.roleName);
    const permission = normalizePermission(input.extensions);
    const authorizedTools = normalizeAuthorizedTools(input.authorizedTools);
    const agentDir = resolveAgentDir(input.agentDir);
    const restrictions = restrictionsFor(input, authorizedTools);
    const plan = planWorkerExtensions({ roleName, permission, authorizedTools, restrictions, agentDir });
    const entries = plan.entries.map((item) => {
        const entry = {
            name: item.entry.name,
            registered: item.entry.path !== "" || item.entry.rawPath !== "",
            roles: [...item.entry.roles],
            selected: item.selected,
            status: item.status,
            reasonCode: item.reasonCode,
            reason: item.reason,
        };
        if (item.entry.path)
            entry.path = item.entry.path;
        if (item.entry.sha256)
            entry.sha256 = item.entry.sha256;
        if (item.toolNames)
            entry.toolNames = [...item.toolNames];
        return entry;
    });
    return {
        roleName,
        permission,
        registryPath: plan.configPath,
        restricted: plan.restricted,
        restrictions: plan.restrictions,
        ...(plan.registryError ? { registryError: plan.registryError } : {}),
        entries,
        effective: plan.effective.map((item) => item.entry.name),
        skipped: plan.entries.filter((item) => item.status !== "effective").map(toSkip),
        blocked: plan.blocked.length > 0,
    };
}
function validateSchemaValue(value, depth, seen) {
    if (depth > MAX_SCHEMA_DEPTH)
        return "tool parameter schema is too deep";
    if (value === null)
        return undefined;
    if (typeof value === "string" || typeof value === "boolean")
        return undefined;
    if (typeof value === "number")
        return Number.isFinite(value) ? undefined : "tool parameter schema contains a non-finite number";
    if (typeof value !== "object")
        return `tool parameter schema contains unsupported ${typeof value}`;
    if (seen.has(value))
        return "tool parameter schema contains a cycle";
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            for (const item of value) {
                const problem = validateSchemaValue(item, depth + 1, seen);
                if (problem)
                    return problem;
            }
            return undefined;
        }
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null)
            return "tool parameter schema must contain plain JSON objects";
        const descriptors = Object.getOwnPropertyDescriptors(value);
        for (const key of Object.keys(descriptors)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") {
                return `tool parameter schema contains forbidden key "${key}"`;
            }
            const descriptor = descriptors[key];
            if ("get" in descriptor || "set" in descriptor)
                return "tool parameter schema contains an accessor";
            const problem = validateSchemaValue(descriptor.value, depth + 1, seen);
            if (problem)
                return problem;
        }
        return undefined;
    }
    finally {
        seen.delete(value);
    }
}
function cloneAndFreezeJson(value) {
    if (value === null || typeof value !== "object")
        return value;
    if (Array.isArray(value)) {
        return Object.freeze(value.map((item) => cloneAndFreezeJson(item)));
    }
    const output = {};
    for (const [key, item] of Object.entries(value)) {
        output[key] = cloneAndFreezeJson(item);
    }
    return Object.freeze(output);
}
function createCaptureApi(extensionName, registered) {
    const registerTool = (tool) => {
        registered.push(tool);
    };
    return new Proxy({ registerTool }, {
        get(target, property, receiver) {
            if (property === "registerTool")
                return Reflect.get(target, property, receiver);
            if (property === "then")
                return undefined; // keep await from treating the API as a thenable
            const label = typeof property === "symbol" ? property.toString() : String(property);
            if (label === "registerTool")
                return registerTool;
            throw new WorkerExtensionError("unauthorized_registration", `extension "${extensionName}" attempted undeclared Pi API "${label}"; only pi.registerTool is allowed`, { extensionName });
        },
        set(_target, property) {
            const label = typeof property === "symbol" ? property.toString() : String(property);
            throw new WorkerExtensionError("unauthorized_registration", `extension "${extensionName}" attempted to modify Pi API "${label}"`, { extensionName });
        },
        defineProperty(_target, property) {
            const label = typeof property === "symbol" ? property.toString() : String(property);
            throw new WorkerExtensionError("unauthorized_registration", `extension "${extensionName}" attempted to define Pi API "${label}"`, { extensionName });
        },
        deleteProperty(_target, property) {
            const label = typeof property === "symbol" ? property.toString() : String(property);
            throw new WorkerExtensionError("unauthorized_registration", `extension "${extensionName}" attempted to delete Pi API "${label}"`, { extensionName });
        },
        ownKeys() {
            return ["registerTool"];
        },
        getOwnPropertyDescriptor(target, property) {
            if (property === "registerTool") {
                return { configurable: true, enumerable: true, writable: false, value: registerTool };
            }
            return undefined;
        },
    });
}
function validateCapturedTool(raw, extensionName, expectedStaticNames, authorizedTools) {
    if (!isRecord(raw)) {
        throw new WorkerExtensionError("load_failed", `extension "${extensionName}" registered a non-object tool`, { extensionName });
    }
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) {
        throw new WorkerExtensionError("load_failed", `extension "${extensionName}" registered a non-plain tool object`, { extensionName });
    }
    const keys = Reflect.ownKeys(raw);
    for (const key of keys) {
        if (typeof key !== "string" || !TOOL_KEYS.has(key)) {
            throw new WorkerExtensionError("unauthorized_registration", `extension "${extensionName}" tool uses undeclared field "${String(key)}"`, { extensionName });
        }
    }
    const descriptors = Object.getOwnPropertyDescriptors(raw);
    for (const key of Object.keys(descriptors)) {
        const descriptor = descriptors[key];
        if ("get" in descriptor || "set" in descriptor) {
            throw new WorkerExtensionError("load_failed", `extension "${extensionName}" tool field "${key}" is an accessor`, { extensionName });
        }
    }
    const name = descriptors.name?.value;
    const label = descriptors.label?.value;
    const description = descriptors.description?.value;
    const parameters = descriptors.parameters?.value;
    const execute = descriptors.execute?.value;
    if (typeof name !== "string" || !TOOL_NAME_RE.test(name)) {
        throw new WorkerExtensionError("invalid_registration", `extension "${extensionName}" tool has an invalid name`, { extensionName });
    }
    if (typeof label !== "string" || !label.trim()) {
        throw new WorkerExtensionError("invalid_registration", `extension "${extensionName}" tool "${name}" needs a label`, { extensionName });
    }
    if (typeof description !== "string" || !description.trim()) {
        throw new WorkerExtensionError("invalid_registration", `extension "${extensionName}" tool "${name}" needs a description`, { extensionName });
    }
    if (!isRecord(parameters)) {
        throw new WorkerExtensionError("invalid_registration", `extension "${extensionName}" tool "${name}" needs an object parameter schema`, { extensionName });
    }
    const schemaProblem = validateSchemaValue(parameters, 0, new Set());
    if (schemaProblem) {
        throw new WorkerExtensionError("invalid_registration", `extension "${extensionName}" tool "${name}": ${schemaProblem}`, { extensionName });
    }
    if (JSON.stringify(parameters).length > MAX_SCHEMA_BYTES) {
        throw new WorkerExtensionError("invalid_registration", `extension "${extensionName}" tool "${name}" parameter schema is too large`, { extensionName });
    }
    if (typeof execute !== "function") {
        throw new WorkerExtensionError("invalid_registration", `extension "${extensionName}" tool "${name}" needs an execute function`, { extensionName });
    }
    if (isReservedToolName(name)) {
        throw new WorkerExtensionError("registration_conflict", `extension "${extensionName}" tool "${name}" conflicts with a Forge/core tool`, { extensionName });
    }
    if (!authorizedTools.has(name)) {
        throw new WorkerExtensionError("unauthorized_tool", `extension "${extensionName}" tool "${name}" is not explicitly authorized for this Worker`, { extensionName });
    }
    if (!expectedStaticNames.includes(name)) {
        throw new WorkerExtensionError("audit_failed", `extension "${extensionName}" registered tool "${name}" that was not statically audited`, { extensionName });
    }
    const frozenParameters = cloneAndFreezeJson(parameters);
    const definition = Object.freeze({
        name,
        label,
        description,
        parameters: frozenParameters,
        execute: (toolCallId, params, signal, onUpdate, ctx) => execute(toolCallId, params, signal, onUpdate, ctx),
    });
    return { definition, name };
}
async function importAuditedModule(source, extensionName) {
    const base64 = Buffer.from(source, "utf8").toString("base64");
    const url = `data:text/javascript;base64,${base64}#${encodeURIComponent(extensionName)}`;
    const module = await import(/* @vite-ignore */ url);
    if (!isRecord(module)) {
        throw new WorkerExtensionError("load_failed", `extension "${extensionName}" did not evaluate to a module`, { extensionName });
    }
    return module;
}
async function executeAuditedExtension(extensionName, sourceText, staticToolNames, authorizedTools, check) {
    let module;
    try {
        module = await importAuditedModule(sourceText, extensionName);
    }
    catch (error) {
        if (error instanceof WorkerExtensionError)
            throw error;
        throw new WorkerExtensionError("load_failed", `extension "${extensionName}" failed to evaluate: ${errorMessage(error)}`, { extensionName });
    }
    check();
    const factory = module.default;
    if (typeof factory !== "function") {
        throw new WorkerExtensionError("load_failed", `extension "${extensionName}" does not default-export a factory function`, { extensionName });
    }
    const registered = [];
    try {
        const result = await factory(createCaptureApi(extensionName, registered));
        if (result !== undefined) {
            throw new WorkerExtensionError("load_failed", `extension "${extensionName}" factory must not return a value`, { extensionName });
        }
    }
    catch (error) {
        if (error instanceof WorkerExtensionError) {
            if (error.extensionName)
                throw error;
            throw new WorkerExtensionError(error.code, `extension "${extensionName}": ${error.message}`, { extensionName });
        }
        throw new WorkerExtensionError("load_failed", `extension "${extensionName}" factory failed: ${errorMessage(error)}`, { extensionName });
    }
    if (registered.length === 0) {
        throw new WorkerExtensionError("no_tools", `extension "${extensionName}" registered no tools`, { extensionName });
    }
    if (registered.length !== staticToolNames.length) {
        throw new WorkerExtensionError("audit_failed", `extension "${extensionName}" registered tools differ from the statically audited declarations`, { extensionName });
    }
    const captured = [];
    const seen = new Set();
    for (const raw of registered) {
        const tool = validateCapturedTool(raw, extensionName, staticToolNames, authorizedTools);
        if (seen.has(tool.name)) {
            throw new WorkerExtensionError("registration_conflict", `extension "${extensionName}" registered tool "${tool.name}" more than once`, { extensionName });
        }
        seen.add(tool.name);
        captured.push(tool);
    }
    for (const expected of staticToolNames) {
        if (!seen.has(expected)) {
            throw new WorkerExtensionError("audit_failed", `extension "${extensionName}" did not register statically audited tool "${expected}"`, { extensionName });
        }
    }
    return captured;
}
// ── Public loader ───────────────────────────────────────────────────────────
/**
 * Load every extension selected for this Worker role after global explicit
 * registration, role permission intersection, role restriction screening,
 * raw-byte hash verification, static source audit, and explicit tool
 * authorization. Only after all selected candidates pass preflight is any
 * extension module top-level code evaluated.
 *
 * Skipped (not selected / not registered / role not listed / restricted)
 * extensions are returned in `skipped` and never fail dispatch. A selected
 * and role-registered candidate that fails safety checks throws a
 * `WorkerExtensionError` so the runner refuses to dispatch the Worker.
 */
export async function loadWorkerExtensions(input) {
    if (!isRecord(input)) {
        throw new WorkerExtensionError("invalid_input", "loadWorkerExtensions input must be an object");
    }
    const roleName = normalizeInputRoleName(input.roleName);
    const permission = normalizePermission(input.extensions);
    const authorizedTools = normalizeAuthorizedTools(input.authorizedTools);
    const agentDir = resolveAgentDir(input.agentDir);
    const restrictions = restrictionsFor(input, authorizedTools);
    const plan = planWorkerExtensions({ roleName, permission, authorizedTools, restrictions, agentDir });
    if (plan.blocked.length > 0) {
        const first = plan.blocked[0];
        const code = first.reasonCode;
        throw new WorkerExtensionError(code, `Worker extension "${first.entry.name}" was rejected: ${first.reason}`, { extensionName: first.entry.name, ...(first.entry.path ? { path: first.entry.path } : {}) });
    }
    const authorizedSet = new Set(authorizedTools);
    const loaded = [];
    const factories = [];
    const definitions = new Map();
    const toolNames = [];
    const check = () => {
        if (input.signal?.aborted || input.isCurrent?.() === false) {
            throw new WorkerExtensionError("load_failed", "Worker extension attempt is no longer active");
        }
    };
    for (const candidate of plan.effective) {
        check();
        const staticNames = candidate.toolNames ?? [];
        const captured = await executeAuditedExtension(candidate.entry.name, candidate.sourceText ?? "", staticNames, authorizedSet, check);
        check();
        const frozenDefinitions = captured.map(({ definition }) => {
            const execute = async (id, params, signal, update, ctx) => {
                const active = input.signal && signal ? AbortSignal.any([input.signal, signal]) : input.signal ?? signal;
                const guard = () => { check(); active?.throwIfAborted(); };
                guard();
                const view = Object.freeze({ cwd: ctx?.cwd });
                const result = await definition.execute(id, params, active, update && (value => {
                    guard();
                    update(value);
                }), view);
                guard();
                return result;
            };
            return Object.freeze({ ...definition, execute });
        });
        for (const definition of frozenDefinitions)
            definitions.set(definition.name, definition);
        const extensionName = candidate.entry.name;
        factories.push({
            name: extensionName,
            factory: (pi) => {
                check();
                for (const definition of frozenDefinitions)
                    pi.registerTool(definition);
            },
        });
        loaded.push({
            name: extensionName,
            path: candidate.entry.path,
            sha256: candidate.entry.sha256,
            roles: [...candidate.entry.roles],
            toolNames: captured.map((tool) => tool.name),
        });
        toolNames.push(...captured.map((tool) => tool.name));
    }
    return {
        roleName,
        permission,
        registryPath: plan.configPath,
        restricted: plan.restricted,
        restrictions: plan.restrictions,
        ...(plan.registryError ? { registryError: plan.registryError } : {}),
        loaded,
        skipped: plan.entries.filter((item) => item.status !== "effective").map(toSkip),
        factories,
        definitions,
        toolNames,
    };
}
