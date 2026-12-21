/**
 * audit-logger.ts — Structured audit logging for cross-extension RPC operations.
 *
 * Records every RPC call with: timestamp, caller identity, operation,
 * parameters, outcome (success/error), and duration.  Entries are written
 * via the shared `logger` and emitted as telemetry events so external
 * consumers can subscribe.
 *
 * The in-memory ring buffer keeps the last N entries (configurable via
 * `AuditLoggerConfig.maxEntries`) for programmatic inspection and the
 * `/agents` diagnostic menu.
 */
import { logger } from "./logger.js";
import { emitTelemetry } from "./telemetry.js";
// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------
let entries = [];
let maxEntries = 200;
let silent = false;
// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
/** (Re)configure the audit logger.  Safe to call multiple times. */
export function configureAuditLogger(config) {
    if (config.maxEntries !== undefined && Number.isFinite(config.maxEntries) && config.maxEntries > 0) {
        maxEntries = config.maxEntries;
    }
    if (config.silent !== undefined) {
        silent = config.silent;
    }
    // Trim the buffer if the cap was lowered.
    if (entries.length > maxEntries) {
        entries = entries.slice(entries.length - maxEntries);
    }
}
/** Record a completed RPC call. */
export function recordAudit(entry) {
    // Shallow-copy entry + deep-copy metadata so external mutation cannot
    // alter the buffered record or vice-versa.
    const stored = {
        ...entry,
        ...(entry.metadata ? { metadata: { ...entry.metadata } } : {}),
    };
    // Append to ring buffer.
    entries.push(stored);
    if (entries.length > maxEntries) {
        entries.shift();
    }
    // Structured log line via the shared logger.
    if (!silent) {
        const level = entry.outcome === "success" ? "info" : "warn";
        logger[level](`rpc:${entry.operation} ${entry.outcome}`, {
            // Spread metadata first so trusted fields cannot be spoofed.
            ...(entry.metadata ?? {}),
            extensionId: entry.extensionId,
            ...(entry.extensionName ? { extensionName: entry.extensionName } : {}),
            durationMs: entry.durationMs,
        });
    }
    // Emit a separate copy so telemetry subscribers cannot mutate the buffer.
    emitTelemetry("rpc:audit", {
        ...stored,
        ...(stored.metadata ? { metadata: { ...stored.metadata } } : {}),
    });
}
/** Return a shallow copy of the current audit log (oldest → newest). */
export function getAuditLog() {
    return [...entries];
}
/** Return only entries matching a given operation. */
export function getAuditLogByOperation(operation) {
    return entries.filter((e) => e.operation === operation);
}
/** Return only entries from a given extension. */
export function getAuditLogByExtension(extensionId) {
    return entries.filter((e) => e.extensionId === extensionId);
}
/** Clear the in-memory buffer (useful in tests). */
export function clearAuditLog() {
    entries = [];
}
/** Reset to defaults (useful in tests). */
export function resetAuditLogger() {
    entries = [];
    maxEntries = 200;
    silent = false;
}
