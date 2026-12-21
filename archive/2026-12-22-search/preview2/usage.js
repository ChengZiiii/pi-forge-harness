/** * usage.ts — Token usage: shapes, accumulator operators, session-stats readers.
 */
/** Sum of lifetime usage components, or 0 if undefined. */
export function getLifetimeTotal(u) {
    return u ? u.input + u.output + u.cacheWrite : 0;
}
/** Add a usage delta into a target accumulator (mutates target). */
export function addUsage(into, delta) {
    into.input += delta.input;
    into.output += delta.output;
    into.cacheWrite += delta.cacheWrite;
}
/**
 * Session-scoped token count: input + output + cacheWrite as reported by
 * upstream `getSessionStats().tokens`.
 *
 * On Pi 0.81+, these totals aggregate assistant, toolResult, compaction, and
 * branch-summary usage across the session (they do not reset at compaction).
 * For the orchestrator's own accumulator, use `getLifetimeTotal`.
 */
export function getSessionTokens(session) {
    try {
        const t = session?.getSessionStats?.()?.tokens;
        return t ? t.input + t.output + t.cacheWrite : 0;
    }
    catch {
        return 0;
    }
}
/**
 * Context-window utilization (0–100), or null when unavailable.
 */
export function getSessionContextPercent(session) {
    try {
        return session?.getSessionStats?.()?.contextUsage?.percent ?? null;
    }
    catch {
        return null;
    }
}
