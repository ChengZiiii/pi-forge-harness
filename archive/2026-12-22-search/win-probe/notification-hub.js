/**
 * notification-hub.ts — Cancellable completion notifications for index.ts.
 *
 * Owns the pending-nudge debounce (a completed agent's notification is held
 * briefly so get_subagent_result can consume the result first), individual
 * nudge emission, and lifetime usage → event-data mapping. Extracted from
 * index.ts so the entry point shrinks to wiring, not notification logic.
 */
import { logger } from "./logger.js";
import { buildNotificationDetails, formatTaskNotification } from "./tool-result-helpers.js";
import { getLifetimeTotal } from "./usage.js";
export class NotificationHub {
    deps;
    pending = new Map();
    static NUDGE_HOLD_MS = 200;
    constructor(deps) {
        this.deps = deps;
    }
    /**
     * Hold a notification briefly so get_subagent_result can cancel it before
     * it reaches pi.sendMessage (fire-and-forget).
     */
    schedule(key, send, delay = NotificationHub.NUDGE_HOLD_MS) {
        this.cancel(key);
        this.pending.set(key, setTimeout(() => {
            this.pending.delete(key);
            try {
                send();
            }
            catch (err) {
                logger.debug(`Swallowed error: ${err instanceof Error ? err.message : String(err)}`);
            }
        }, delay));
    }
    cancel(key) {
        const timer = this.pending.get(key);
        if (timer != null) {
            clearTimeout(timer);
            this.pending.delete(key);
        }
    }
    emitIndividual(record) {
        if (record.resultConsumed)
            return; // re-check at send time
        const notification = formatTaskNotification(record, 500);
        const footer = record.outputFile ? `\nFull transcript available at: ${record.outputFile}` : "";
        this.deps.pi.sendMessage({
            customType: "subagent-notification",
            content: notification + footer,
            display: true,
            details: buildNotificationDetails(record, 500, this.deps.agentActivity.get(record.id)),
        }, { deliverAs: "followUp" });
    }
    sendIndividual(record) {
        this.deps.agentActivity.delete(record.id);
        const widgets = this.deps.getWidgets();
        if (!widgets)
            return;
        widgets.markFinished(record.id);
        this.schedule(record.id, () => this.emitIndividual(record));
        widgets.update();
    }
    /** Lifetime-accumulated usage → lifecycle event payload. */
    buildEventData(record) {
        const durationMs = record.completedAt
            ? record.completedAt - (record.startedAt ?? 0)
            : Date.now() - (record.startedAt ?? 0);
        // All three fields are lifetime-accumulated (Σ over every assistant message_end),
        // so they survive compaction together — input + output ≤ total always.
        // tokens is omitted when nothing was ever produced (e.g. agent errored before
        // any message_end fired), preserving prior payload shape.
        const u = record.lifetimeUsage;
        const total = getLifetimeTotal(u);
        const tokens = total > 0 ? { input: u.input, output: u.output, total } : undefined;
        return {
            id: record.id,
            type: record.type,
            description: record.description,
            result: record.result,
            error: record.error,
            status: record.status,
            toolUses: record.toolUses,
            durationMs,
            tokens,
        };
    }
    dispose() {
        for (const timer of this.pending.values())
            clearTimeout(timer);
        this.pending.clear();
    }
}
