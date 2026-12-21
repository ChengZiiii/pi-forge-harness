/**
 * types.ts — Type definitions for the subagent system.
 */
/** Canonical ThinkingLevel allowlist (matches `@earendil-works/pi-agent-core`). */
export const THINKING_LEVELS = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];
/** Parse a thinking level string; returns undefined for unknown values. */
export function parseThinkingLevel(value) {
    if (typeof value !== "string")
        return undefined;
    return THINKING_LEVELS.includes(value)
        ? value
        : undefined;
}
/** Names of the four embedded default agents. */
export const DEFAULT_AGENT_NAMES = [
    "general-purpose",
    "Explore",
    "Plan",
    "Analysis",
];
