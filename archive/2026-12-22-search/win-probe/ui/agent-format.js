import { getConfig } from "../agent-types.js";
import { t } from "../i18n.js";
const TOOL_DISPLAY = {
    read: { label: () => t("reading", "读取中") },
    bash: { label: () => t("running command", "运行命令") },
    edit: { label: () => t("editing", "编辑中") },
    write: { label: () => t("writing", "写入中") },
    grep: { label: () => t("searching", "搜索中"), unit: "patterns" },
    find: { label: () => t("finding files", "查找文件") },
    ls: { label: () => t("listing", "列出中") },
    glob: { label: () => t("matching patterns", "匹配模式") },
    webSearch: { label: () => t("searching web", "搜索网页") },
    webFetch: { label: () => t("fetching URL", "获取 URL") },
};
export function formatTokens(count) {
    const unit = t("token", "个 token");
    if (count >= 1_000_000)
        return `${(count / 1_000_000).toFixed(1)}M ${unit}`;
    if (count >= 1_000)
        return `${(count / 1_000).toFixed(1)}k ${unit}`;
    return `${count} ${unit}`;
}
export function formatSessionTokens(tokens, percent, theme, compactions = 0) {
    const tokenStr = formatTokens(tokens);
    const annot = [];
    if (percent !== null) {
        const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
        annot.push(theme.fg(color, `${Math.round(percent)}%`));
    }
    if (compactions > 0) {
        annot.push(theme.fg("dim", `↻${compactions}`));
    }
    if (annot.length === 0)
        return tokenStr;
    return `${tokenStr} (${annot.join(" · ")})`;
}
export function formatTurns(turnCount, maxTurns) {
    return maxTurns == null ? `⟳${turnCount}` : `⟳${turnCount}≤${maxTurns}`;
}
export function formatMs(ms) {
    return `${(ms / 1000).toFixed(1)}s`;
}
export function formatDuration(startedAt, completedAt) {
    if (completedAt)
        return formatMs(completedAt - startedAt);
    const elapsed = formatMs(Date.now() - startedAt);
    return t(`${elapsed} (running)`, `${elapsed}（运行中）`);
}
export function getDisplayName(type) {
    return getConfig(type).displayName;
}
export function getPromptModeLabel(type) {
    const config = getConfig(type);
    return config.promptMode === "append" ? t("twin", "孪生") : undefined;
}
export function buildInvocationTags(invocation) {
    const tags = [];
    if (!invocation)
        return { tags };
    if (invocation.thinking)
        tags.push(t(`thinking: ${invocation.thinking}`, `思考：${invocation.thinking}`));
    if (invocation.isolated)
        tags.push(t("isolated", "隔离"));
    if (invocation.isolation === "worktree")
        tags.push(t("worktree", "工作树"));
    if (invocation.inheritContext)
        tags.push(t("inherit context", "继承上下文"));
    if (invocation.runInBackground)
        tags.push(t("background", "后台"));
    if (invocation.maxTurns != null)
        tags.push(t(`max turns: ${invocation.maxTurns}`, `最大轮次：${invocation.maxTurns}`));
    return { modelName: invocation.modelName, tags };
}
function truncateLine(text, len = 60) {
    const line = text.split("\n").find(l => l.trim())?.trim() ?? "";
    if (line.length <= len)
        return line;
    return `${line.slice(0, len)}…`;
}
export function describeActivity(activeTools, responseText) {
    if (activeTools.size > 0) {
        const groups = new Map();
        for (const toolName of activeTools.values()) {
            const display = TOOL_DISPLAY[toolName];
            const action = display ? display.label() : toolName;
            const existing = groups.get(action);
            if (existing) {
                existing.count++;
            }
            else {
                groups.set(action, { count: 1, unit: display?.unit ?? "files" });
            }
        }
        const parts = [];
        for (const [action, group] of groups) {
            if (group.count > 1) {
                const unit = group.unit === "patterns" ? t("patterns", "模式") : t("files", "文件");
                parts.push(`${action} ${group.count} ${unit}`);
            }
            else {
                parts.push(action);
            }
        }
        return `${parts.join(", ")}…`;
    }
    if (responseText && responseText.trim().length > 0) {
        return truncateLine(responseText);
    }
    return t("thinking…", "思考中…");
}
