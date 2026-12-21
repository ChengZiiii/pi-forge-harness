import { getConfig } from "../agent-types.js";
import { t } from "../i18n.js";
import type { AgentInvocation, SubagentType } from "../types.js";
import type { Theme } from "./theme.js";

type ToolDisplay = {
  label(): string;
  unit?: "patterns" | "files";
};

const TOOL_DISPLAY: Record<string, ToolDisplay> = {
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

export function formatTokens(count: number): string {
  const unit = t("token", "个 token");
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M ${unit}`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k ${unit}`;
  return `${count} ${unit}`;
}

export function formatSessionTokens(
  tokens: number,
  percent: number | null,
  theme: Theme,
  compactions = 0,
): string {
  const tokenStr = formatTokens(tokens);
  const annot: string[] = [];
  if (percent !== null) {
    const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
    annot.push(theme.fg(color, `${Math.round(percent)}%`));
  }
  if (compactions > 0) {
    annot.push(theme.fg("dim", `↻${compactions}`));
  }
  if (annot.length === 0) return tokenStr;
  return `${tokenStr} (${annot.join(" · ")})`;
}

export function formatTurns(turnCount: number, maxTurns?: number | null): string {
  return maxTurns == null ? `⟳${turnCount}` : `⟳${turnCount}≤${maxTurns}`;
}

export function formatMs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatDuration(startedAt: number, completedAt?: number): string {
  if (completedAt) return formatMs(completedAt - startedAt);
  const elapsed = formatMs(Date.now() - startedAt);
  return t(`${elapsed} (running)`, `${elapsed}（运行中）`);
}

export function getDisplayName(type: SubagentType): string {
  return getConfig(type).displayName;
}

export function getPromptModeLabel(type: SubagentType): string | undefined {
  const config = getConfig(type);
  return config.promptMode === "append" ? t("twin", "孪生") : undefined;
}

export function buildInvocationTags(
  invocation: AgentInvocation | undefined,
): { modelName?: string; tags: string[] } {
  const tags: string[] = [];
  if (!invocation) return { tags };
  if (invocation.thinking) tags.push(t(`thinking: ${invocation.thinking}`, `思考：${invocation.thinking}`));
  if (invocation.isolated) tags.push(t("isolated", "隔离"));
  if (invocation.isolation === "worktree") tags.push(t("worktree", "工作树"));
  if (invocation.inheritContext) tags.push(t("inherit context", "继承上下文"));
  if (invocation.runInBackground) tags.push(t("background", "后台"));
  if (invocation.maxTurns != null) tags.push(t(`max turns: ${invocation.maxTurns}`, `最大轮次：${invocation.maxTurns}`));
  return { modelName: invocation.modelName, tags };
}

function truncateLine(text: string, len = 60): string {
  const line = text.split("\n").find(l => l.trim())?.trim() ?? "";
  if (line.length <= len) return line;
  return `${line.slice(0, len)}…`;
}

export function describeActivity(activeTools: Map<string, string>, responseText?: string): string {
  if (activeTools.size > 0) {
    const groups = new Map<string, { count: number; unit: "patterns" | "files" }>();
    for (const toolName of activeTools.values()) {
      const display = TOOL_DISPLAY[toolName];
      const action = display ? display.label() : toolName;
      const existing = groups.get(action);
      if (existing) {
        existing.count++;
      } else {
        groups.set(action, { count: 1, unit: display?.unit ?? "files" });
      }
    }

    const parts: string[] = [];
    for (const [action, group] of groups) {
      if (group.count > 1) {
        const unit = group.unit === "patterns" ? t("patterns", "模式") : t("files", "文件");
        parts.push(`${action} ${group.count} ${unit}`);
      } else {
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
