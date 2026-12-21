/** All hook event types in the subagent lifecycle. */
export type HookEvent = "subagent:start" | "subagent:end" | "subagent:error" | "subagent:spawn" | "subagent:steer" | "tool:call" | "tool:result" | "compaction:start" | "compaction:end" | "turn:start" | "turn:end" | "swarm:join" | "swarm:leave" | "validation:start" | "validation:end";
/** Payload delivered to hook handlers. */
export interface HookPayload {
    event: HookEvent;
    agentId: string;
    data?: Record<string, unknown>;
    /** Timestamp when the event fired. */
    timestamp?: number;
}
/**
 * Response from a blocking hook handler.
 *
 * String forms remain the primary contract. The object form is only for
 * `block` so a quality-gate hook can return revision feedback without a
 * side channel.
 */
export type HookResponse = "allow" | "block" | "modify" | {
    action: "block";
    reason?: string;
    feedback?: string;
};
/** Normalized decision used by the runner and compose helpers. */
export interface NormalizedHookDecision {
    action: "allow" | "block" | "modify";
    reason?: string;
    feedback?: string;
}
/** True when a handler result is a blocking decision (string or object). */
export declare function isBlockResponse(result: HookResponse | undefined): result is "block" | {
    action: "block";
    reason?: string;
    feedback?: string;
};
/** Collapse string/object hook results into a single decision shape. */
export declare function normalizeHookResponse(result: HookResponse | undefined): NormalizedHookDecision;
/** Hook priority: lower numbers run first. */
export type HookPriority = "critical" | "high" | "normal" | "low" | "background";
/** A hook handler function with metadata. */
export interface HookHandler {
    fn: (payload: HookPayload) => Promise<HookResponse | undefined> | HookResponse | undefined;
    priority: number;
    id: string;
}
/** Registry for hook handlers with fail-open semantics. */
export declare class HookRegistry {
    private handlers;
    private handlerEventMap;
    /** Register a handler for a specific event with priority. */
    register(event: HookEvent, handler: HookHandler["fn"], options?: {
        priority?: HookPriority | number;
        id?: string;
    }): string;
    /** Remove a previously registered handler by ID. */
    unregisterById(handlerId: string): boolean;
    /** Remove a previously registered handler by function reference (legacy). */
    unregister(event: HookEvent, handler: HookHandler["fn"]): void;
    /**
     * Dispatch an event to all registered handlers.
     *
     * Handlers run in priority order (critical → background).
     * Short-circuits on "block", aggregates "modify".
     * Each handler runs with timeout protection; failures are caught and logged.
     */
    dispatch(event: HookEvent, agentId: string, data?: Record<string, unknown>, timeoutMs?: number): Promise<HookResponse>;
    private runHandlers;
    /** Get a frozen snapshot of the handler map for inspection/testing. */
    getHandlers(): ReadonlyMap<HookEvent, ReadonlyArray<{
        id: string;
        priority: number;
    }>>;
}
/** Compose multiple hook handlers into a single handler (sequential execution). */
export declare function composeHandlers(...handlers: HookHandler["fn"][]): (payload: HookPayload) => Promise<HookResponse | undefined>;
