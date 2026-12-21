import type { AgentRecord } from "../../types.js";
import { t } from "../../i18n.js";
import { getLifetimeTotal } from "../../usage.js";
import {
  describeActivity,
  formatDuration,
  formatTokens,
  formatTurns,
  getDisplayName,
} from "../agent-format.js";
import type { AgentActivity } from "../agent-ui-types.js";
import { getAgentSpinnerFrame, getSpinnerFrameForStyle } from "../animation.js";
import type { DashboardTheme } from "../theme.js";

export { getDisplayName };

export function statusIcon(rec: AgentRecord, frame: number): string {
  if (rec.status === "running") return getAgentSpinnerFrame(rec.id, frame, "agent", rec.type);
  if (rec.status === "queued") return getAgentSpinnerFrame(rec.id, frame, "queue");
  if (rec.status === "completed" || rec.status === "steered") return "✓";
  if (rec.status === "stopped") return "■";
  if (rec.status === "error" || rec.status === "aborted") return "✕";
  return getSpinnerFrameForStyle("pulse", frame);
}

const STATUS_ZH: Record<string, string> = {
  running: "运行中",
  queued: "排队中",
  completed: "已完成",
  steered: "已引导",
  stopped: "已停止",
  error: "错误",
  aborted: "已中止",
};

/** Localized display text for a raw AgentRecord status value. */
export function localizedStatus(status: string): string {
  return t(status, STATUS_ZH[status] ?? status);
}

export function statusLabel(rec: AgentRecord): string {
  if (rec.status === "running") return t("RUN", "运行");
  if (rec.status === "queued") return t("QUEUE", "排队");
  if (rec.status === "completed") return t("DONE", "完成");
  if (rec.status === "steered") return t("STEERED", "已引导");
  if (rec.status === "stopped") return t("STOPPED", "已停止");
  return t("FAILED", "失败");
}

export function statusColor(rec: AgentRecord, th: DashboardTheme): string {
  if (rec.status === "running") return th.accent;
  if (rec.status === "completed" || rec.status === "steered") return th.success;
  if (rec.status === "error" || rec.status === "aborted") return th.error;
  if (rec.status === "queued") return th.highlight;
  return th.dim;
}

export function agentStats(rec: AgentRecord, activity?: AgentActivity): string {
  const parts: string[] = [];
  if (activity) parts.push(formatTurns(activity.turnCount, activity.maxTurns));
  if (activity?.lifetimeUsage) parts.push(formatTokens(getLifetimeTotal(activity.lifetimeUsage)));
  if (rec.toolUses > 0) {
    const toolLabel = `${rec.toolUses} tool${rec.toolUses === 1 ? "" : "s"}`;
    parts.push(t(toolLabel, `${rec.toolUses} 个工具`));
  }
  if (rec.startedAt) parts.push(formatDuration(rec.startedAt, rec.completedAt));
  return parts.filter(Boolean).join(" · ");
}

export function activityText(rec: AgentRecord, activity?: AgentActivity): string {
  if (activity && rec.status === "running") return describeActivity(activity.activeTools, activity.responseText);
  if (rec.result && (rec.status === "completed" || rec.status === "steered")) {
    return rec.result.replace(/\n/g, " ").slice(0, 120);
  }
  if (rec.error) return `${t("Error:", "错误：")} ${rec.error.slice(0, 100)}`;
  if (rec.status === "queued") return t("waiting for an available execution slot", "等待可用的执行槽位");
  return localizedStatus(rec.status);
}
