import { randomUUID } from "node:crypto";
import { logger } from "./logger.js";
/** True when a handler result is a blocking decision (string or object). */
export function isBlockResponse(result) {
    return result === "block" || (typeof result === "object" && result !== null && result.action === "block");
}
/** Collapse string/object hook results into a single decision shape. */
export function normalizeHookResponse(result) {
    if (result === "block")
        return { action: "block" };
    if (result === "modify")
        return { action: "modify" };
    if (typeof result === "object" && result !== null && result.action === "block") {
        return {
            action: "block",
            ...(result.reason !== undefined ? { reason: result.reason } : {}),
            ...(result.feedback !== undefined ? { feedback: result.feedback } : {}),
        };
    }
    return { action: "allow" };
}
const PRIORITY_MAP = {
    critical: 0,
    high: 25,
    normal: 50,
    low: 75,
    background: 100,
};
/** Default timeout for individual hook handlers (5 seconds). */
const DEFAULT_HANDLER_TIMEOUT_MS = 5_000;
/**
 * Execute a single handler with timeout and error protection.
 * Handler failures are logged and treated as "allow" (fail-open).
 */
async function executeHandler(handler, payload, timeoutMs) {
    let timeoutId;
    const handlerPromise = (async () => {
        try {
            return await handler.fn(payload);
        }
        catch (err) {
            logger.warn(`Handler "${handler.id}" threw on "${payload.event}":`, {
                error: err instanceof Error ? err.message : String(err),
            });
            return undefined;
        }
    })();
    const timeoutPromise = new Promise((resolve) => {
        timeoutId = setTimeout(() => {
            logger.warn(`Handler "${handler.id}" timed out after ${timeoutMs}ms on "${payload.event}"`);
            resolve(undefined);
        }, timeoutMs);
    });
    const result = await Promise.race([handlerPromise, timeoutPromise]);
    if (timeoutId)
        clearTimeout(timeoutId);
    return result;
}
/** Registry for hook handlers with fail-open semantics. */
export class HookRegistry {
    handlers = new Map();
    handlerEventMap = new Map();
    /** Register a handler for a specific event with priority. */
    register(event, handler, options) {
        // `id` is the primary key for `handlerEventMap`; reject explicit
        // collisions so every registered handler remains removable by ID.
        let id = options?.id;
        if (id && this.handlerEventMap.has(id)) {
            throw new Error(`A hook handler with id "${id}" is already registered`);
        }
        if (!id) {
            do {
                id = `${event}-${Date.now().toString(36)}-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
            } while (this.handlerEventMap.has(id));
        }
        const priority = typeof options?.priority === "number"
            ? options.priority
            : PRIORITY_MAP[options?.priority ?? "normal"];
        const hookHandler = {
            fn: handler,
            priority,
            id,
        };
        const list = this.handlers.get(event);
        if (list) {
            list.push(hookHandler);
            list.sort((a, b) => a.priority - b.priority);
        }
        else {
            this.handlers.set(event, [hookHandler]);
        }
        this.handlerEventMap.set(id, event);
        return id;
    }
    /** Remove a previously registered handler by ID. */
    unregisterById(handlerId) {
        const event = this.handlerEventMap.get(handlerId);
        if (!event)
            return false;
        const list = this.handlers.get(event);
        if (list) {
            const idx = list.findIndex((h) => h.id === handlerId);
            if (idx !== -1) {
                list.splice(idx, 1);
                this.handlerEventMap.delete(handlerId);
                if (list.length === 0)
                    this.handlers.delete(event);
                return true;
            }
        }
        return false;
    }
    /** Remove a previously registered handler by function reference (legacy). */
    unregister(event, handler) {
        const list = this.handlers.get(event);
        if (!list)
            return;
        const idx = list.findIndex((h) => h.fn === handler);
        if (idx !== -1) {
            const id = list[idx].id;
            this.handlerEventMap.delete(id);
            list.splice(idx, 1);
        }
        if (list.length === 0)
            this.handlers.delete(event);
    }
    /**
     * Dispatch an event to all registered handlers.
     *
     * Handlers run in priority order (critical → background).
     * Short-circuits on "block", aggregates "modify".
     * Each handler runs with timeout protection; failures are caught and logged.
     */
    async dispatch(event, agentId, data, timeoutMs = DEFAULT_HANDLER_TIMEOUT_MS) {
        const list = this.handlers.get(event);
        if (!list || list.length === 0)
            return "allow";
        const payload = {
            event,
            agentId,
            data,
            timestamp: Date.now(),
        };
        return this.runHandlers(list, payload, timeoutMs);
    }
    async runHandlers(list, payload, timeoutMs) {
        let hasModify = false;
        for (const handler of list) {
            const result = await executeHandler(handler, payload, timeoutMs);
            if (isBlockResponse(result)) {
                return typeof result === "object" ? result : "block";
            }
            if (result === "modify")
                hasModify = true;
        }
        return hasModify ? "modify" : "allow";
    }
    /** Get a frozen snapshot of the handler map for inspection/testing. */
    getHandlers() {
        const snapshot = new Map();
        for (const [event, handlers] of this.handlers) {
            snapshot.set(event, handlers.map((h) => ({ id: h.id, priority: h.priority })));
        }
        return snapshot;
    }
}
/** Compose multiple hook handlers into a single handler (sequential execution). */
export function composeHandlers(...handlers) {
    return async (payload) => {
        let hasModify = false;
        for (const handler of handlers) {
            const result = await handler(payload);
            if (isBlockResponse(result)) {
                return typeof result === "object" ? result : "block";
            }
            if (result === "modify")
                hasModify = true;
        }
        return hasModify ? "modify" : "allow";
    };
}
