// SPDX-License-Identifier: MIT
// Adapted from opencode-forge/plugin.ts search wiring (MIT).
import { searchPermission, searchPrompt } from "../permission-policy.js";
import { channel } from "node:diagnostics_channel";
import { lstat, opendir, realpath, open } from "node:fs/promises";
import { Type } from "@sinclair/typebox";
import { authorizedSearch, SearchStopped } from "./search-authorized.js";
import { resolveRgBinaryAsync } from "./search-core.js";
import { readBounded } from "./search-engine.js";
import { createFastSearchSeams, fastSearchEnabled } from "./search-fast.js";
import { MAX_FILE_BYTES } from "./search-js.js";
import { acquireEngineSlot, releaseEngineSlot } from "./search-pool.js";
import { SearchSession } from "./search-session.js";
import { SearchLimit, SearchResults } from "./search-results.js";
import { JsGrepEngine } from "./search-worker.js";
export { runCheck, runChecks, outcomesAllOk, formatOutcomes } from "./run-check.js";
const schema = Type.Object({
    pattern: Type.String(), path: Type.Optional(Type.String()), glob: Type.Optional(Type.String()),
    ignoreCase: Type.Optional(Type.Boolean()), literal: Type.Optional(Type.Boolean()),
    hidden: Type.Optional(Type.Boolean()), follow: Type.Optional(Type.Boolean()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 5000 })),
    context: Type.Optional(Type.Integer({ minimum: 0, maximum: 50 })),
});
// Diagnostic-only publication of the structured result metadata (provider sees
// text only). Publishing happens only when a subscriber is attached.
const searchResultChannel = channel("pi-forge:search-result");
/** Runs the same authorized traversal for Pi and for isolated integration tests. */
export async function runForgeSearch(kind, input, cwd, callId, assert, external, options = {}) {
    const started = performance.now();
    const timeoutMs = Math.min(options.timeoutMs ?? 30_000, 30_000);
    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort(new SearchStopped("aborted"));
    const expire = () => controller.abort(new SearchStopped("timed_out"));
    const check = () => {
        if (!(performance.now() - started < timeoutMs))
            expire();
        signal.throwIfAborted();
    };
    const timer = setTimeout(expire, timeoutMs);
    if (external?.aborted)
        abort();
    else
        external?.addEventListener("abort", abort, { once: true });
    const js = new JsGrepEngine();
    const results = new SearchResults(kind, input, cwd);
    let rg, slot = false, engine = "not started";
    // Fast seam lifecycle spans the whole run so every terminal state (success,
    // validation failure, cancel, timeout, early stop, engine failure) settles
    // through the same finally block: cancel flags -> drain worker replies ->
    // snapshot metadata -> release engine slot only after that settle.
    const baseRealpath = realpath;
    const baseStat = async (path) => {
        const info = await lstat(path, { bigint: true });
        return { dev: info.dev, ino: info.ino, size: Number(info.size), isFile: () => info.isFile(),
            isDirectory: () => info.isDirectory(), isSymbolicLink: () => info.isSymbolicLink() };
    };
    const baseRead = (path, info) => readBounded({ open, realpath }, path, MAX_FILE_BYTES, info, check);
    const fast = createFastSearchSeams({
        base: { stat: baseStat, realpath: baseRealpath, read: (path, info) => baseRead(path, info) },
        signal,
        check,
        enabled: fastSearchEnabled(options.fastPath),
    });
    const execute = async () => {
        check();
        if (kind === "grep" && (!input.pattern || /[\n\0]/.test(input.pattern)))
            throw new Error("Unsupported empty, multiline or NUL search pattern");
        // rg's JSON submatches for absolute anchors depend on the stream offset,
        // even in line mode. A multi-file stream cannot preserve that dialect.
        if (kind === "grep" && !input.literal && /\\[Az]/.test(input.pattern.replaceAll("\\\\", ""))) {
            throw new Error("Unsupported absolute regex anchor in multi-file search; use ^ and $ for line boundaries");
        }
        await acquireEngineSlot(signal);
        slot = true;
        check();
        const binary = kind === "grep" && options.engine !== "builtin-js" && await resolveRgBinaryAsync(options);
        check();
        if (binary && binary.ok) {
            engine = "ripgrep";
            rg = new SearchSession(binary.binary, input, js);
            // Probe with an empty frame. This also validates regexes for empty roots.
            await rg.scan([Buffer.alloc(0)], () => { throw new Error("Invalid ripgrep probe"); }, () => { });
        }
        else {
            engine = "builtin-js";
            if (kind === "grep" && !input.literal)
                new RegExp(input.pattern, "u");
        }
        check();
        await authorizedSearch(kind, input, { sessionID: "pi", agent: "pi", messageID: callId, id: callId }, cwd, cwd, {
            realpath: fast.realpath,
            stat: fast.stat,
            async *list(path) {
                check();
                const dir = await opendir(path, { bufferSize: 32 });
                try {
                    while (true) {
                        check();
                        const entry = await dir.read();
                        if (!entry)
                            break;
                        yield entry.name;
                    }
                }
                finally {
                    await dir.close();
                }
            },
            read: (path, info) => fast.read(path, info),
            assert, check, signal, matcher: js,
            async grep(files, remaining, emit, complete) {
                check();
                if (rg)
                    return rg.scan(files, emit, complete);
                for (const [i, bytes] of files.entries()) {
                    check();
                    let failure;
                    const rows = await js.run(bytes, { ...input, limit: remaining() }, { signal, onNotice: message => { failure = message; } });
                    if (failure)
                        throw new Error(failure);
                    for (const row of rows)
                        emit(i, row);
                    complete();
                }
            },
            globalIgnore: { home: (process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME) ?? "", xdg: process.env.XDG_CONFIG_HOME },
        }, results);
        check();
        await rg?.finish();
        check();
    };
    let rejectAbort;
    const cancelled = new Promise((_, reject) => { rejectAbort = () => reject(signal.reason); });
    signal.addEventListener("abort", rejectAbort, { once: true });
    let failure;
    let fastResult;
    try {
        await Promise.race([execute(), cancelled]);
    }
    catch (e) {
        if (!(e instanceof SearchLimit))
            failure = signal.reason ?? (e instanceof Error ? e : new Error(String(e)));
    }
    finally {
        try {
            fast.dispose();
        }
        catch { /* metadata snapshot below still runs */ }
        clearTimeout(timer);
        external?.removeEventListener("abort", abort);
        signal.removeEventListener("abort", rejectAbort);
        controller.abort();
    }
    const cleanup = Promise.all([rg?.stop(), js.terminate(), fast.drain()]);
    const released = cleanup.then(() => { if (slot)
        releaseEngineSlot(); return true; }, () => false);
    let grace;
    const confirmed = await Promise.race([released, new Promise(resolve => { grace = setTimeout(() => resolve(false), 1750); })]);
    clearTimeout(grace);
    if (!confirmed)
        failure ??= new Error("Search engine did not confirm shutdown");
    try {
        fastResult = fast.snapshot();
    }
    catch {
        fastResult = undefined;
    }
    const status = !confirmed ? "unconfirmed" : failure instanceof SearchStopped ? (failure.kind === "aborted" ? "cancelled" : "timeout") : failure ? "failed" : undefined;
    const result = results.result(engine, started, timeoutMs, status, failure?.message);
    if (fastResult)
        Object.assign(result.metadata, { ...fastResult });
    if (searchResultChannel.hasSubscribers) {
        searchResultChannel.publish({ callId, kind, metadata: structuredClone(result.metadata) });
    }
    if (failure) {
        const error = failure instanceof SearchStopped ? failure : new Error(result.content, { cause: failure });
        throw Object.assign(error, { result, message: result.content });
    }
    return result;
}
/** Independent search coverage switch: off means Pi native grep/find stay in charge. */
export function forgeSearchEnabled() {
    return process.env.PI_FORGE_SEARCH_ENABLED !== "0";
}
export function registerForgeTools(pi) {
    if (!forgeSearchEnabled())
        return;
    for (const kind of ["grep", "find"]) {
        pi.registerTool({
            name: kind, label: kind === "grep" ? "Search contents" : "Find files",
            description: kind === "grep"
                ? 'Search file contents by regex or literal. Prefer a narrow path and file type, e.g. path="src", glob="*.ts", literal=true. Links followed by default; external targets are subject to the search permission policy. 30s total; partial results may not exhaust the tree.'
                : 'Locate filenames by glob before reading contents, e.g. path="src", pattern="**/*.ts". Narrow the directory first. Links followed by default; external targets are subject to the search permission policy. 30s total; partial results may not exhaust the tree.',
            parameters: schema,
            async execute(id, params, signal, _update, ctx) {
                const access = searchPermission({
                    project: ctx.cwd, sessionId: ctx.sessionManager?.getSessionId?.() ?? "", principal: "main",
                    action: kind === "grep" ? "grep" : "glob", owner: signal,
                    ask: ctx.hasUI ? (resources, signal, purpose) => ctx.ui.confirm("Allow external search?", searchPrompt(resources, purpose), { signal }) : undefined,
                });
                const format = (result) => ({
                    content: [{ type: "text", text: result.content }], details: { ...result.metadata, output: result.output },
                });
                try {
                    return format(await runForgeSearch(kind === "grep" ? "grep" : "glob", { pattern: params.pattern, path: params.path, include: params.glob, literal: params.literal, caseSensitive: !params.ignoreCase, hidden: params.hidden, follow: params.follow, limit: params.limit, ...(kind === "grep" && params.context !== undefined ? { context: params.context } : {}) }, ctx.cwd, id, access.assert, access.signal));
                }
                catch (error) {
                    const result = error.result;
                    if (!result)
                        throw error;
                    return { ...format(result), isError: true };
                }
            },
        });
    }
}
