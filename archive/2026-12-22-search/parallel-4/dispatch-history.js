import { emitTelemetry } from "./telemetry.js";
// ---- Module state ----
const DEFAULT_MAX_ENTRIES = 200;
let entries = [];
let maxEntries = DEFAULT_MAX_ENTRIES;
// ---- Configuration ----
/** (Re)configure the ring buffer. Mirrors `configureAuditLogger` shape. */
export function configureDispatchHistory(config = {}) {
    if (config.maxEntries !== undefined &&
        Number.isFinite(config.maxEntries) &&
        config.maxEntries > 0) {
        maxEntries = config.maxEntries;
    }
    // Trim the buffer if the cap was lowered.
    if (entries.length > maxEntries) {
        entries = entries.slice(entries.length - maxEntries);
    }
}
// ---- Recording ----
/**
 * Record one dispatch decision. Called by the Agent tool's execute path
 * immediately after `resolveOrchestrationMode(...)` resolves the decision.
 *
 * Records are appended at the tail; older entries slide off the head when the
 * cap (`maxEntries`, default 200) is exceeded — a true FIFO ring, so the most
 * recent N are always preserved for the histogram.
 *
 * Side effect: emits `subagent:dispatch_decision` via `emitTelemetry(...)`
 * so downstream consumers (sentry / splunk / Go cinematic sidecar) see the
 * same decision flow as the in-memory ring buffer. The emit happens AFTER
 * the ring-buffer write so a telemetry handler that throws cannot corrupt
 * the histogram (the `emitTelemetry` helper itself logs + swallows handler
 * errors, see `src/telemetry.ts`).
 */
export function recordDispatchDecision(decision) {
    // Shallow-copy so external mutation cannot corrupt the buffered record.
    const stored = { ...decision, timestamp: Date.now() };
    entries.push(stored);
    if (entries.length > maxEntries) {
        entries.shift();
    }
    // Telemetry: hand subscribers a defensive copy so a handler that mutates
    // its argument cannot reach back into the buffer.
    emitTelemetry("subagent:dispatch_decision", {
        kind: stored.kind,
        configuredMode: stored.configuredMode,
        source: stored.source,
        promptLength: stored.promptLength,
        description: stored.description,
    });
}
// ---- Read helpers ----
/**
 * Newest → oldest. Returned array is a defensive copy so callers cannot mutate
 * the buffer. The name carries the ordering because the audit-logger's
 * sibling (`getAuditLog`) returns oldest-first — the difference is intentional,
 * and a contributor landing on this module should read both JSDocs before
 * swapping them.
 */
export function getDispatchHistory() {
    // The buffer itself is `[push, push, push]` (chronological). A shallow copy
    // reversed yields newest-first in one extra alloc — fine for our default cap.
    return [...entries].reverse();
}
/** Ordered oldest → newest. Defensive copy. */
export function getDispatchHistoryOldestFirst() {
    return [...entries].sort((a, b) => a.timestamp - b.timestamp);
}
/**
 * Compute the histogram from the current buffer.
 *
 * Pure / side-effect free — safe to call from any reader (no need for a
 * snapshotting lock since the only writer is `recordDispatchDecision` and we
 * accept that two adjacent reads might see one new entry each other missed).
 */
export function computeDispatchHistogram() {
    const byKind = { single: 0, swarm: 0, crew: 0 };
    const bySource = { explicit: 0, autoHeuristic: 0 };
    const autoPicks = { single: 0, swarm: 0, crew: 0 };
    let lastDecisionAt = null;
    for (const e of entries) {
        byKind[e.kind]++;
        if (e.source === "auto-heuristic") {
            bySource.autoHeuristic++;
            autoPicks[e.kind]++;
        }
        else {
            bySource.explicit++;
        }
        if (lastDecisionAt === null || e.timestamp > lastDecisionAt) {
            lastDecisionAt = e.timestamp;
        }
    }
    return {
        total: entries.length,
        byKind,
        bySource,
        autoPicks,
        bufferCapacity: maxEntries,
        lastDecisionAt,
    };
}
// ---- Test hooks ----
/** Clear all buffered decisions. Test-only. */
export function clearDispatchHistory() {
    entries = [];
}
/** Reset to defaults. Test-only. */
export function resetDispatchHistory() {
    entries = [];
    maxEntries = DEFAULT_MAX_ENTRIES;
}
