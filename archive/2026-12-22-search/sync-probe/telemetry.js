import { createHash } from "node:crypto";
import { logger } from "./logger.js";
import { getTelemetryRegistry, setTelemetryRegistry } from "./ui/global-registry.js";
/** Security-relevant events that always warn when no listeners are registered. */
const SECURITY_EVENTS = new Set([
    "agent:validation-failed",
    "agent:unknown-tools",
]);
/** Routine lifecycle events retained for opt-in diagnostics without polluting normal stderr. */
const DEBUG_FALLBACK_EVENTS = new Set([
    "agent:loaded",
]);
function getRegistry() {
    let registry = getTelemetryRegistry();
    if (!registry) {
        registry = new Map();
        setTelemetryRegistry(registry);
    }
    return registry;
}
/**
 * Subscribe to a telemetry event.
 * Returns an unsubscribe function.
 */
export function onTelemetry(event, handler) {
    const registry = getRegistry();
    let handlers = registry.get(event);
    if (!handlers) {
        handlers = new Set();
        registry.set(event, handlers);
    }
    handlers.add(handler);
    return () => {
        handlers?.delete(handler);
    };
}
/**
 * Emit a telemetry event.
 * If no listeners are registered, security events warn and routine lifecycle
 * events are emitted at debug level only.
 */
export function emitTelemetry(event, payload) {
    const registry = getRegistry();
    const handlers = registry.get(event);
    if (handlers && handlers.size > 0) {
        for (const handler of handlers) {
            try {
                handler(payload);
            }
            catch (err) {
                // Handler errors are logged but don't break the emitter
                logger.warn(`Telemetry handler error for ${event}:`, { error: err instanceof Error ? err.message : String(err) });
            }
        }
    }
    else if (SECURITY_EVENTS.has(event)) {
        logger.warn(`[telemetry] security event: ${event}`, { payload });
    }
    else if (DEBUG_FALLBACK_EVENTS.has(event)) {
        logger.debug(`[telemetry] lifecycle event: ${event}`, { payload });
    }
}
/**
 * Compute SHA-256 hash of a string (hex-encoded).
 * Used for agent content integrity logging.
 */
export async function hashContent(content) {
    const encoder = new TextEncoder();
    const data = encoder.encode(content);
    const hashBuffer = await crypto.subtle.digest("SHA-256", data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, "0")).join("");
}
/**
 * Synchronous hash using Node.js crypto (fallback for non-browser environments).
 * Used when async hash is not convenient.
 */
export function hashContentSync(content) {
    return createHash("sha256").update(content).digest("hex");
}
