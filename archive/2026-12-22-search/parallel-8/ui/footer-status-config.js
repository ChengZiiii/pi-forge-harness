export const DEFAULT_FOOTER_STATUS_CONFIG = {
    enabled: true,
    slot: "subagents",
    showWhenIdle: false,
};
export function sanitizeFooterStatusConfig(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return undefined;
    const source = raw;
    const config = {};
    if (typeof source.enabled === "boolean")
        config.enabled = source.enabled;
    if (typeof source.showWhenIdle === "boolean")
        config.showWhenIdle = source.showWhenIdle;
    if (typeof source.slot === "string" && source.slot.length > 0 && source.slot.length <= 64) {
        config.slot = source.slot;
    }
    if (typeof source.template === "string" && source.template.length > 0 && source.template.length <= 256) {
        config.template = source.template;
    }
    return Object.keys(config).length > 0 ? config : undefined;
}
export function resolveFooterStatusConfig(override) {
    return {
        ...DEFAULT_FOOTER_STATUS_CONFIG,
        ...override,
    };
}
export function formatFooterStatusText(config, runningCount, queuedCount) {
    if (!config.enabled)
        return undefined;
    const total = runningCount + queuedCount;
    if (total === 0 && !config.showWhenIdle)
        return undefined;
    if (config.template) {
        return config.template
            .replaceAll("{running}", String(runningCount))
            .replaceAll("{queued}", String(queuedCount))
            .replaceAll("{total}", String(total));
    }
    if (total === 0)
        return "0 agents";
    const parts = [];
    if (runningCount > 0)
        parts.push(`${runningCount} running`);
    if (queuedCount > 0)
        parts.push(`${queuedCount} queued`);
    return `${parts.join(", ")} agent${total === 1 ? "" : "s"}`;
}
