/**
 * public-api.ts — Single entry point for the orchestrator's typed public API.
 *
 * Re-exports all RPC, hook, and event types that peer extensions and tests
 * need to consume, and provides a Symbol-based discovery mechanism so that
 * consumers don't need direct module references.
 *
 * Usage from a peer extension:
 *
 * ```ts
 * import { getSubagentsApi, type TypedHookPayload } from "@groeponline/pi-agent-orchestrator/public-api";
 *
 * const api = getSubagentsApi();
 * if (!api) throw new Error("pi-agent-orchestrator extension is not loaded");
 *
 * // Typed RPC
 * const { id } = await api.rpc.spawn({ type: "Explore", prompt: "scan deps" });
 *
 * // Typed lifecycle subscription — handler gets the exact data shape
 * // the extension emits for "subagent:start", not a `Record<string, unknown>`.
 * api.hooks.on("subagent:start", async (payload) => {
 *   //    ^? TypedHookPayload<"subagent:start">  →  { event, agentId, data: AgentStartData, ... }
 *   console.log(payload.data.type, payload.data.description);
 *   return "allow";
 * });
 * ```
 *
 * **Symbol registry contract:** the orchestrator publishes its API on
 * `globalThis[Symbol.for("pi-subagents:api")]` and its raw `HookRegistry` on
 * `globalThis[Symbol.for("pi-subagents:hooks")]`. The latter name is
 * documented in `docs/api-reference.md` but was previously not actually
 * implemented — this module closes that drift.
 */
import { createSubagentsRpcClient, PROTOCOL_VERSION, } from "./cross-extension-rpc.js";
// ---------------------------------------------------------------------------
// Symbol-based discovery keys.
//
// We reuse the names already advertised in `docs/api-reference.md` so this
// module is additive (not breaking) for consumers that already know those
// symbols. We also add `pi-subagents:api` for the new typed surface.
// ---------------------------------------------------------------------------
/** Symbol under which the orchestrator publishes its typed public API. */
export const SUBAGENTS_API_SYMBOL = Symbol.for("pi-subagents:api");
/** Symbol under which the orchestrator publishes its raw `HookRegistry`. */
export const SUBAGENTS_HOOKS_SYMBOL = Symbol.for("pi-subagents:hooks");
/** Symbol under which the orchestrator publishes its read-only `SubagentManagerHandle`. */
export const SUBAGENTS_MANAGER_SYMBOL = Symbol.for("pi-subagents:manager");
// `satisfies` enforces exhaustiveness over the `HookEvent` union — adding a
// new `HookEvent` to `src/hooks.ts` without a matching row here fails the build.
export const TYPED_HOOK_PAYLOAD_MAP = {
    "subagent:start": { type: "", description: "" },
    "subagent:end": { status: "completed" },
    "subagent:error": { error: "" },
    "subagent:spawn": { type: "", description: "" },
    "subagent:steer": { instruction: "" },
    "tool:call": { toolName: "", input: null },
    "tool:result": { toolName: "", result: null },
    "compaction:start": { reason: "threshold" },
    "compaction:end": { reason: "threshold", tokensBefore: 0 },
    "turn:start": { turnNumber: 0 },
    "turn:end": { turnNumber: 0 },
    "swarm:join": { swarmId: "", agentId: "" },
    "swarm:leave": { swarmId: "", agentId: "" },
    "validation:start": { criteria: [] },
    "validation:end": { passed: false, summary: "" },
};
/**
 * Maximum length of the `description` field exposed on the sanitized manager
 * record. Hardcoded to keep the security contract (don't leak full prompts
 * / long context to peer extensions) obvious; bump in a follow-up if a
 * legitimate consumer needs more.
 */
export const SUBAGENT_MANAGER_MAX_DESCRIPTION_CHARS = 200;
// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------
// Derived from the payload map keys, so adding a new `HookEvent` to
// `src/hooks.ts` plus a row in the map is enough — `onAll` picks it up
// automatically and exhaustiveness is enforced by `satisfies` above.
const ALL_HOOK_EVENTS = Object.keys(TYPED_HOOK_PAYLOAD_MAP);
function buildTypedSubscription(registry) {
    // Adapter for `on`: explicit return type so the casted handler's return
    // is not widened to `void` by contextual typing.
    const onAdapter = (handler) => {
        return (payload) => handler(payload);
    };
    // Adapter for `onAll`: same shape, wider payload type.
    // Drops `void` from the handler return — the underlying registry requires a
    // concrete HookResponse-ish return, and `void` is not assignable to it.
    const onAllAdapter = (handler) => {
        return (payload) => handler(payload);
    };
    return {
        on(event, handler) {
            // `HookRegistry.register` returns a string id, not a function — wrap
            // it with `unregisterById` to give consumers a real unsubscribe.
            const id = registry.register(event, onAdapter(handler));
            return () => {
                registry.unregisterById(id);
            };
        },
        onAll(handler) {
            const ids = [];
            for (const event of ALL_HOOK_EVENTS) {
                ids.push(registry.register(event, onAllAdapter(handler)));
            }
            return () => {
                for (const id of ids)
                    registry.unregisterById(id);
            };
        },
        registry,
    };
}
/**
 * Wrap a real `AgentManager` in the read-only `SubagentManagerHandle`. The
 * handle exposes only the four observation methods and intentionally drops
 * every mutating surface (`spawn`, `stop`, `abort`, `clearCompleted`, etc.).
 * `getRecord` returns a sanitized projection of the internal `AgentRecord` so
 * peer extensions cannot see full prompts, results, or error stacks.
 */
function buildManagerHandle(manager) {
    return {
        waitForAll: () => manager.waitForAll(),
        hasRunning: () => manager.hasRunning(),
        getRecord: (id) => {
            const r = manager.getRecord(id);
            if (!r)
                return undefined;
            return {
                id: r.id,
                type: r.type,
                status: r.status,
                description: r.description?.slice(0, SUBAGENT_MANAGER_MAX_DESCRIPTION_CHARS),
            };
        },
        listAgentIds: (type) => manager.listAgents().filter((a) => a.type === type).map((a) => a.id),
    };
}
// ---------------------------------------------------------------------------
// Publish / discover
// ---------------------------------------------------------------------------
/**
 * Publish the orchestrator's typed API on `globalThis[Symbol.for("pi-subagents:api")]`,
 * its raw `HookRegistry` on `globalThis[Symbol.for("pi-subagents:hooks")]`, and
 * its read-only `SubagentManagerHandle` on `globalThis[Symbol.for("pi-subagents:manager")]`.
 *
 * Called once by the extension on load. **Idempotent** — last registration wins,
 * matching the pattern documented for `registerRpcHandlers` in
 * `src/cross-extension-rpc.ts`.
 */
export function registerSubagentsApi(events, hooks, manager, options = {}) {
    const managerHandle = buildManagerHandle(manager);
    const api = {
        protocolVersion: PROTOCOL_VERSION,
        rpc: createSubagentsRpcClient(events, options),
        hooks: buildTypedSubscription(hooks),
        manager: managerHandle,
    };
    const store = globalThis;
    store[SUBAGENTS_API_SYMBOL] = api;
    store[SUBAGENTS_HOOKS_SYMBOL] = hooks;
    store[SUBAGENTS_MANAGER_SYMBOL] = managerHandle;
    return api;
}
/** Forget the published API, hook registry, and manager handle. Test-only / opt-in cleanup. */
export function clearSubagentsApi() {
    const store = globalThis;
    // Assign `undefined` instead of `delete` — Symbol-keyed globalThis
    // properties are not always configurable, and the getters already
    // treat `=== undefined` as "not registered".
    store[SUBAGENTS_API_SYMBOL] = undefined;
    store[SUBAGENTS_HOOKS_SYMBOL] = undefined;
    store[SUBAGENTS_MANAGER_SYMBOL] = undefined;
}
/**
 * Discover the orchestrator's typed API on globalThis.
 * Returns `undefined` if the extension is not loaded.
 */
export function getSubagentsApi() {
    return globalThis[SUBAGENTS_API_SYMBOL];
}
/** Discover the orchestrator's raw `HookRegistry`. Returns `undefined` if not loaded. */
export function getSubagentsHooks() {
    return globalThis[SUBAGENTS_HOOKS_SYMBOL];
}
/** Discover the orchestrator's read-only `SubagentManagerHandle`. Returns `undefined` if not loaded. */
export function getSubagentsManager() {
    return globalThis[SUBAGENTS_MANAGER_SYMBOL];
}
// ---------------------------------------------------------------------------
// Re-exports — the full public surface in one place.
//
// Internal callers may continue to import from the source modules directly;
// peer extensions should prefer this entry point for a stable contract.
// ---------------------------------------------------------------------------
export { createSubagentsRpcClient, createTokenAuthProvider, PROTOCOL_VERSION, SAFE_EXTENSION_ID, sanitizeRpcSpawnOptions, } from "./cross-extension-rpc.js";
export { composeHandlers, HookRegistry, isBlockResponse, normalizeHookResponse, } from "./hooks.js";
