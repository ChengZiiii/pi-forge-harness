/**
 * tool-result-helpers.ts — Shared helpers for formatting tool results,
 * notifications, and agent status used by index.ts tools.
 */
import { formatTokens, } from "./ui/agent-format.js";
import { addUsage, getLifetimeTotal, getSessionContextPercent } from "./usage.js";
/** Tool execute return value for a text response. */
export function textResult(msg, details) {
    return { content: [{ type: "text", text: msg }], details: details };
}
/** Format an agent's lifetime token total, or "" when zero. */
export function formatLifetimeTokens(o) {
    const t = getLifetimeTotal(o.lifetimeUsage);
    return t > 0 ? formatTokens(t) : "";
}
/**
 * Create an AgentActivity state and spawn callbacks for tracking tool usage.
 * Used by both foreground and background paths to avoid duplication.
 */
export function createActivityTracker(maxTurns, onStreamUpdate) {
    const state = {
        activeTools: new Map(),
        toolUses: 0,
        turnCount: 1,
        maxTurns,
        responseText: "",
        session: undefined,
        lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
        lastSeenMs: Date.now(),
    };
    const callbacks = {
        onToolActivity: (activity) => {
            if (activity.type === "start") {
                state.activeTools.set(`${activity.toolName}_${Date.now()}`, activity.toolName);
            }
            else {
                for (const [key, name] of state.activeTools) {
                    if (name === activity.toolName) {
                        state.activeTools.delete(key);
                        break;
                    }
                }
                state.toolUses++;
            }
            state.lastSeenMs = Date.now();
            onStreamUpdate?.();
        },
        onTextDelta: (_delta, fullText) => {
            state.responseText = fullText;
            state.lastSeenMs = Date.now();
            onStreamUpdate?.();
        },
        onTurnEnd: (turnCount) => {
            state.turnCount = turnCount;
            state.lastSeenMs = Date.now();
            onStreamUpdate?.();
        },
        onSessionCreated: (session) => {
            state.session = session;
        },
        onAssistantUsage: (usage) => {
            addUsage(state.lifetimeUsage, usage);
            onStreamUpdate?.();
        },
    };
    return { state, callbacks };
}
/** Human-readable status label for agent completion. */
export function getStatusLabel(status, error) {
    switch (status) {
        case "error": return `Error: ${error ?? "unknown"}`;
        case "aborted": return "Aborted (max turns exceeded)";
        case "steered": return "Wrapped up (turn limit)";
        case "stopped": return "Stopped";
        default: return "Done";
    }
}
/** Parenthetical status note for completed agent result text. */
export function getStatusNote(status) {
    switch (status) {
        case "aborted": return " (aborted — max turns exceeded, output may be incomplete)";
        case "steered": return " (wrapped up — reached turn limit)";
        case "stopped": return " (stopped by user)";
        default: return "";
    }
}
/** Escape XML special characters to prevent injection in structured notifications. */
export function escapeXml(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
/** Format a structured task notification matching Claude Code's <task-notification> XML. */
export function formatTaskNotification(record, resultMaxLen) {
    const status = getStatusLabel(record.status, record.error);
    const durationMs = record.completedAt ? record.completedAt - (record.startedAt ?? 0) : 0;
    const totalTokens = getLifetimeTotal(record.lifetimeUsage);
    const contextPercent = getSessionContextPercent(record.session);
    const ctxXml = contextPercent === null ? "" : `<context_percent>${Math.round(contextPercent)}</context_percent>`;
    const compactXml = record.compactionCount ? `<compactions>${record.compactionCount}</compactions>` : "";
    // Explicit outcome contract (R4): budget cuts and silent runs name their
    // outcome and structured reason, and an empty result previews the reason
    // instead of a bare "No output.".
    const outcomeXml = record.outcome ? `<outcome>${escapeXml(record.outcome)}</outcome>` : null;
    const outcomeReasonXml = record.outcomeReason
        ? `<outcome_reason>${escapeXml(record.outcomeReason)}</outcome_reason>`
        : null;
    const resultPreview = record.result
        ? record.result.length > resultMaxLen
            ? `${record.result.slice(0, resultMaxLen)}\n...(truncated, use get_subagent_result for full output)`
            : record.result
        : record.outcomeReason ?? "No output.";
    return [
        `<task-notification>`,
        `<task-id>${record.id}</task-id>`,
        record.toolCallId ? `<tool-use-id>${escapeXml(record.toolCallId)}</tool-use-id>` : null,
        record.outputFile ? `<output-file>${escapeXml(record.outputFile)}</output-file>` : null,
        `<status>${escapeXml(status)}</status>`,
        outcomeXml,
        outcomeReasonXml,
        `<summary>Agent "${escapeXml(record.description)}" ${record.status}</summary>`,
        `<result>${escapeXml(resultPreview)}</result>`,
        `<usage><total_tokens>${totalTokens}</total_tokens><tool_uses>${record.toolUses}</tool_uses>${ctxXml}${compactXml}<duration_ms>${durationMs}</duration_ms></usage>`,
        `</task-notification>`,
    ].filter(Boolean).join('\n');
}
/** Build AgentDetails from a base + record-specific fields. */
export function buildDetails(base, record, activity, overrides) {
    return {
        ...base,
        toolUses: record.toolUses,
        tokens: formatLifetimeTokens(record),
        turnCount: activity?.turnCount,
        maxTurns: activity?.maxTurns,
        durationMs: (record.completedAt ?? Date.now()) - (record.startedAt ?? 0),
        status: record.status,
        agentId: record.id,
        error: record.error,
        validated: record.validated,
        ...overrides,
    };
}
/** Build notification details for the custom message renderer. */
export function buildNotificationDetails(record, resultMaxLen, activity) {
    const totalTokens = getLifetimeTotal(record.lifetimeUsage);
    return {
        id: record.id,
        description: record.description,
        status: record.status,
        toolUses: record.toolUses,
        turnCount: activity?.turnCount ?? 0,
        maxTurns: activity?.maxTurns,
        totalTokens,
        durationMs: record.completedAt ? record.completedAt - (record.startedAt ?? 0) : 0,
        outputFile: record.outputFile,
        error: record.error,
        validated: record.validated,
        resultPreview: record.result
            ? record.result.length > resultMaxLen
                ? `${record.result.slice(0, resultMaxLen)}…`
                : record.result
            : "No output.",
    };
}
