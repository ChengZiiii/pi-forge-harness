/**
 * Cross-extension RPC handlers for the subagents extension.
 *
 * Exposes ping, spawn, and stop RPCs over the pi.events event bus,
 * using per-request scoped reply channels.
 *
 * Reply envelope follows pi-mono convention:
 *   success → { success: true, data?: T }
 *   error   → { success: false, error: string }
 */
import { randomUUID } from "node:crypto";
import { recordAudit } from "./audit-logger.js";
import { resolveModel } from "./model-resolver.js";
export class RpcError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = "RpcError";
        this.code = code;
    }
}
/** RPC protocol version — bumped when the envelope or method contracts change. */
export const PROTOCOL_VERSION = 2;
/** Safe extension id for rate-limit buckets (no path separators / traversal). */
export const SAFE_EXTENSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/**
 * Allowlisted spawn option keys for cross-extension RPC.
 * Privilege escalators (`bypassQueue`, callbacks, `cwd`, `signal`) are excluded.
 */
const RPC_SPAWN_OPTION_KEYS = new Set([
    "description",
    "model",
    "maxTurns",
    "isolated",
    "inheritContext",
    "thinkingLevel",
    "isBackground",
    "isolation",
    "currentLevel",
]);
/**
 * Build an authProvider that requires a host-issued token and only then
 * accepts a sanitized caller `extensionId` for rate-limit attribution.
 * Spoofed extensionIds without the token are rejected.
 */
export function createTokenAuthProvider(expectedToken) {
    return (_requestId, payload) => {
        if (!payload || typeof payload !== "object")
            return undefined;
        const authContext = payload.authContext;
        if (!authContext || typeof authContext !== "object")
            return undefined;
        const ctx = authContext;
        if (typeof ctx.authToken !== "string" || ctx.authToken !== expectedToken) {
            return undefined;
        }
        if (typeof ctx.extensionId !== "string" || !SAFE_EXTENSION_ID.test(ctx.extensionId)) {
            return undefined;
        }
        const result = { extensionId: ctx.extensionId };
        if (typeof ctx.extensionName === "string" && ctx.extensionName.length > 0 && ctx.extensionName.length <= 200) {
            result.extensionName = ctx.extensionName;
        }
        return result;
    };
}
/** Strip non-allowlisted keys from an RPC spawn `options` object. */
export function sanitizeRpcSpawnOptions(options) {
    if (!options || typeof options !== "object" || Array.isArray(options))
        return {};
    const src = options;
    const out = {};
    for (const key of RPC_SPAWN_OPTION_KEYS) {
        if (Object.hasOwn(src, key))
            out[key] = src[key];
    }
    return out;
}
const DEFAULT_RATE_LIMIT_WINDOW = 60_000;
const DEFAULT_RATE_LIMIT_MAX = 10;
let rateLimitWindow = DEFAULT_RATE_LIMIT_WINDOW;
let rateLimitMax = DEFAULT_RATE_LIMIT_MAX;
const rateLimitMap = new Map();
/** Apply rate-limit configuration. Safe to call multiple times. */
export function configureRateLimit(config) {
    let windowChanged = false;
    if (config.windowMs !== undefined && Number.isFinite(config.windowMs) && config.windowMs > 0) {
        rateLimitWindow = config.windowMs;
        windowChanged = true;
    }
    if (config.maxPerWindow !== undefined && Number.isFinite(config.maxPerWindow) && config.maxPerWindow > 0) {
        rateLimitMax = config.maxPerWindow;
    }
    // Restart cleanup timer when the window changes so the interval stays aligned.
    if (windowChanged) {
        clearInterval(rateLimitCleanup);
        rateLimitCleanup = setInterval(() => {
            const now = Date.now();
            for (const [key, entry] of rateLimitMap.entries()) {
                if (now > entry.resetAt) {
                    rateLimitMap.delete(key);
                }
            }
        }, Math.max(1_000, Math.floor(rateLimitWindow / 2)));
        rateLimitCleanup.unref?.();
    }
}
const MAX_RATE_LIMIT_ENTRIES = 1000;
function checkRateLimit(extensionId, operation) {
    if (typeof extensionId !== "string" || extensionId.length > 200)
        return false;
    const now = Date.now();
    const key = `${extensionId}:${operation}`;
    const entry = rateLimitMap.get(key);
    if (!entry || now > entry.resetAt) {
        if (rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES) {
            const oldestKey = rateLimitMap.keys().next().value;
            if (oldestKey)
                rateLimitMap.delete(oldestKey);
        }
        rateLimitMap.set(key, { count: 1, resetAt: now + rateLimitWindow });
        return true;
    }
    if (entry.count >= rateLimitMax) {
        return false;
    }
    entry.count++;
    return true;
}
// Clean up old rate limit entries periodically.
// Derive interval from the configured window so expired entries don't linger
// when the window is shorter than the old hardcoded 60 s.
let rateLimitCleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of rateLimitMap.entries()) {
        if (now > entry.resetAt) {
            rateLimitMap.delete(key);
        }
    }
}, Math.max(1_000, Math.floor(rateLimitWindow / 2)));
rateLimitCleanup.unref?.();
export function resetRpcRateLimitsForTests() {
    rateLimitMap.clear();
    rateLimitWindow = DEFAULT_RATE_LIMIT_WINDOW;
    rateLimitMax = DEFAULT_RATE_LIMIT_MAX;
}
/** Return current effective rate-limit settings (useful in tests & diagnostics). */
export function getRateLimitConfig() {
    return { windowMs: rateLimitWindow, maxPerWindow: rateLimitMax };
}
/**
 * Wire a single RPC handler: listen on `channel`, run `fn(params)`,
 * emit the reply envelope on `channel:reply:${requestId}`.
 */
function handleRpc(events, channel, fn) {
    return events.on(channel, async (raw) => {
        try {
            if (typeof raw !== "object" || raw === null) {
                throw new RpcError("INVALID_PARAMS", "Expected object payload");
            }
            const rawObj = raw;
            if (typeof rawObj.requestId !== "string" || !rawObj.requestId) {
                throw new RpcError("INVALID_PARAMS", "Missing or empty requestId");
            }
            const params = raw;
            const data = await fn(params);
            const reply = { success: true };
            if (data !== undefined)
                reply.data = data;
            events.emit(`${channel}:reply:${params.requestId}`, reply);
        }
        catch (err) {
            const requestId = raw?.requestId;
            events.emit(`${channel}:reply:${requestId}`, {
                success: false, error: err instanceof Error ? err.message : String(err),
            });
        }
    });
}
function createRequestId() {
    return `rpc-${randomUUID()}`;
}
function requestRpc(events, channel, payload, timeoutMs) {
    const requestId = createRequestId();
    const replyChannel = `${channel}:reply:${requestId}`;
    return new Promise((resolve, reject) => {
        const unsub = events.on(replyChannel, (raw) => {
            clearTimeout(timer);
            unsub();
            const reply = raw;
            if (reply.success)
                resolve(reply.data);
            else
                reject(new Error(reply.error));
        });
        const timer = setTimeout(() => {
            unsub();
            reject(new Error(`RPC timeout waiting for ${channel}`));
        }, timeoutMs);
        events.emit(channel, { ...payload, requestId });
    });
}
export function createSubagentsRpcClient(events, options = {}) {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const authContext = {
        extensionId: options.extensionId ?? "legacy",
        ...(options.authToken ? { authToken: options.authToken } : {}),
    };
    return {
        ping: () => requestRpc(events, "subagents:rpc:ping", { authContext }, timeoutMs),
        spawn: (request) => requestRpc(events, "subagents:rpc:spawn", { ...request, authContext }, timeoutMs),
        stop: async (request) => {
            await requestRpc(events, "subagents:rpc:stop", { ...request, authContext }, timeoutMs);
        },
        sessionUsage: () => requestRpc(events, "subagents:rpc:sessionUsage", { authContext }, timeoutMs),
    };
}
function resolveAuth(deps, requestId, payload) {
    if (!deps.authProvider) {
        return { extensionId: "legacy" };
    }
    const auth = deps.authProvider(requestId, payload);
    if (!auth?.extensionId) {
        throw new RpcError("UNAUTHORIZED", "Unauthorized RPC request");
    }
    return auth;
}
function authorizeRpcMutation(deps, requestId, operation, payload) {
    const auth = resolveAuth(deps, requestId, payload);
    if (!checkRateLimit(auth.extensionId, operation)) {
        throw new RpcError("RATE_LIMITED", `Rate limit exceeded for extension ${auth.extensionId}`);
    }
    return auth;
}
function auditedRpc(deps, operation, fn) {
    return async (params) => {
        const start = Date.now();
        let outcome = "success";
        // Eagerly resolve caller identity so the audit entry is attributed
        // even when the handler throws (rate-limit, unauthorized, etc.).
        let auth;
        try {
            auth = resolveAuth(deps, params.requestId, params);
        }
        catch {
            auth = { extensionId: "unknown" };
        }
        let metadata;
        try {
            const out = fn(params);
            auth = out.auth;
            const result = await out.result;
            return result;
        }
        catch (err) {
            if (err instanceof RpcError) {
                outcome = err.code === "RATE_LIMITED"
                    ? "rate_limited"
                    : err.code === "UNAUTHORIZED"
                        ? "unauthorized"
                        : "error";
            }
            else {
                outcome = "error";
            }
            metadata = { error: err instanceof Error ? err.message : String(err) };
            throw err;
        }
        finally {
            recordAudit({
                timestamp: new Date().toISOString(),
                extensionId: auth.extensionId,
                extensionName: auth.extensionName,
                operation,
                outcome,
                durationMs: Date.now() - start,
                metadata,
            });
        }
    };
}
/**
 * Register ping, spawn, stop, and sessionUsage RPC handlers on the event bus.
 * Returns unsub functions for cleanup.
 *
 * **Global rate-limit state:** Calling this function with `deps.rateLimit` will
 * mutate module-level globals (`rateLimitWindow`, `rateLimitMax`) via
 * {@link configureRateLimit}. Multiple registrations in the same process share
 * and override these settings — the last registration wins. This is intentional
 * for the expected single-registration pattern; callers registering multiple
 * times should be aware of the side effect.
 */
export function registerRpcHandlers(deps) {
    const { events, pi, getCtx, manager, sessionManager, swarmCoordinator } = deps;
    // Apply caller-provided rate-limit tunables (if any).
    if (deps.rateLimit)
        configureRateLimit(deps.rateLimit);
    const unsubPing = handleRpc(events, "subagents:rpc:ping", auditedRpc(deps, "ping", (params) => {
        const auth = resolveAuth(deps, params.requestId, params);
        return { auth, result: { version: PROTOCOL_VERSION } };
    }));
    const unsubSpawn = handleRpc(events, "subagents:rpc:spawn", auditedRpc(deps, "spawn", (params) => {
        const { requestId, type, prompt, options } = params;
        const ctx = getCtx();
        if (!ctx) {
            throw new Error(`No active session for rpc:spawn (type=${type}, requestId=${requestId})`);
        }
        // Forward the full params (including authContext) so token auth can validate.
        const auth = authorizeRpcMutation(deps, requestId, "spawn", params);
        // Cross-extension RPC callers (e.g. pi-tasks TaskExecute) naturally
        // forward serializable values, so options.model can be a string like
        // "openai-codex/gpt-5.5". Resolve it to a real Model instance here
        // — same pattern the scheduler path already uses — so the spawned
        // agent's auth lookup doesn't crash with "No API key found for
        // undefined".
        let normalizedOptions = sanitizeRpcSpawnOptions(options);
        if (typeof normalizedOptions.model === "string") {
            const registry = ctx.modelRegistry;
            if (!registry) {
                throw new Error(`Model override "${normalizedOptions.model}" provided but ctx.modelRegistry is unavailable`);
            }
            const resolved = resolveModel(normalizedOptions.model, registry);
            if (typeof resolved === "string") {
                throw new Error(resolved);
            }
            normalizedOptions = { ...normalizedOptions, model: resolved };
        }
        const id = manager.spawn(pi, ctx, type, prompt, { ...normalizedOptions, origin: "rpc" });
        return { auth, result: { id } };
    }));
    const unsubStop = handleRpc(events, "subagents:rpc:stop", auditedRpc(deps, "stop", (params) => {
        const auth = authorizeRpcMutation(deps, params.requestId, "stop", params);
        const ctx = getCtx();
        if (ctx && manager.ownsAgent && !manager.ownsAgent(params.agentId, ctx)) {
            throw new Error("Agent belongs to a different session");
        }
        if (!manager.abort(params.agentId))
            throw new Error("Agent not found");
        return { auth, result: undefined };
    }));
    const unsubSessionUsage = sessionManager
        ? handleRpc(events, "subagents:rpc:sessionUsage", auditedRpc(deps, "sessionUsage", (params) => {
            const auth = resolveAuth(deps, params.requestId, params);
            return {
                auth,
                result: {
                    usage: sessionManager.getSessionUsage(),
                    limits: {
                        maxAgents: sessionManager.getSessionMaxSpawns(),
                        maxTurns: sessionManager.getSessionMaxTurns(),
                    },
                },
            };
        }))
        : () => { };
    const unsubSwarmHealth = swarmCoordinator
        ? handleRpc(events, "subagents:rpc:swarmHealth", auditedRpc(deps, "swarmHealth", (params) => {
            const auth = resolveAuth(deps, params.requestId, params);
            return {
                auth,
                result: {
                    swarms: swarmCoordinator.listSwarms(),
                    metrics: swarmCoordinator.getSwarmMetrics(),
                },
            };
        }))
        : () => { };
    return { unsubPing, unsubSpawn, unsubStop, unsubSessionUsage, unsubSwarmHealth };
}
