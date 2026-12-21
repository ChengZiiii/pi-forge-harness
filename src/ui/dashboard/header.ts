import type { AgentManager } from "../../agent-manager.js";
import { getAnimationStyle, getUiStyle } from "../../agent-registry.js";
import { t } from "../../i18n.js";
import { getAgentSpinnerFrame } from "../animation.js";
import {
  type BoxChars,
  borderLine,
  type DashboardTheme,
  fastTruncate,
  framedRow,
  padVisible,
} from "../theme.js";
import { visibleWidth } from "../tui-shim.js";
import type { DashboardRenderState } from "./types.js";

type DashboardCounts = {
  running: number;
  queued: number;
  completed: number;
  errored: number;
};

function countAgents(state: DashboardRenderState): DashboardCounts {
  const counts: DashboardCounts = { running: 0, queued: 0, completed: 0, errored: 0 };
  for (const agent of state.agents) {
    if (agent.status === "running") counts.running++;
    else if (agent.status === "queued") counts.queued++;
    else if (agent.status === "completed" || agent.status === "steered") counts.completed++;
    else if (agent.status === "error" || agent.status === "aborted") counts.errored++;
  }
  return counts;
}

function compactMeter(value: number, maximum: number, width: number, th: DashboardTheme): string {
  if (maximum <= 0) return "";
  const ratio = Math.max(0, Math.min(1, value / maximum));
  const filled = Math.min(width, Math.round(ratio * width));
  const color = ratio >= 0.9 ? th.error : ratio >= 0.75 ? th.highlight : th.accent;
  return `${color}${"■".repeat(filled)}${th.reset}${th.dim}${"·".repeat(width - filled)}${th.reset}`;
}

function capacitySummary(manager: AgentManager | undefined, th: DashboardTheme, compact: boolean): string {
  if (!manager) return "";
  const usage = manager.getSessionUsage();
  const maxAgents = manager.getSessionMaxSpawns();
  const maxTurns = manager.getSessionMaxTurns();
  const pieces: string[] = [];

  if (maxAgents > 0) {
    const label = compact ? t("A", "代") : t("agents", "代理");
    pieces.push(`${th.dim}${label}${th.reset} ${compactMeter(usage.spawnedAgents, maxAgents, compact ? 4 : 6, th)} ${usage.spawnedAgents}/${maxAgents}`);
  }
  if (maxTurns > 0) {
    const label = compact ? t("T", "轮") : t("turns", "轮次");
    pieces.push(`${th.dim}${label}${th.reset} ${compactMeter(usage.totalTurns, maxTurns, compact ? 4 : 6, th)} ${usage.totalTurns}/${maxTurns}`);
  }
  return pieces.join(` ${th.border}│${th.reset} `);
}

function responsiveJoin(left: string, right: string, width: number): string {
  if (!right) return padVisible(fastTruncate(left, width), width);
  const gap = width - visibleWidth(left) - visibleWidth(right);
  if (gap >= 2) return `${left}${" ".repeat(gap)}${right}`;
  return padVisible(fastTruncate(left, width), width);
}

function dashboardSummaryBar(
  state: DashboardRenderState,
  innerW: number,
  th: DashboardTheme,
  manager?: AgentManager,
): string {
  const counts = countAgents(state);
  const compact = innerW < 94;
  const separator = `  ${th.border}│${th.reset}  `;
  const activityGlyph = getAgentSpinnerFrame("dashboard-summary", state.frame, "header");
  const activity = counts.running > 0
    ? `${th.accent}${activityGlyph || "●"} ${compact ? counts.running : t(`${counts.running} running`, `${counts.running} 运行中`)}${th.reset}`
    : `${th.dim}○ ${compact ? "0" : t("no active runs", "无活跃运行")}${th.reset}`;
  const items = [
    activity,
    `${th.highlight}◌ ${compact ? counts.queued : t(`${counts.queued} queued`, `${counts.queued} 排队`)}${th.reset}`,
    `${th.success}✓ ${compact ? counts.completed : t(`${counts.completed} done`, `${counts.completed} 完成`)}${th.reset}`,
  ];

  if (counts.errored > 0) {
    items.push(`${th.error}✕ ${compact ? counts.errored : t(`${counts.errored} failed`, `${counts.errored} 失败`)}${th.reset}`);
  }
  if (state.selectedIds.size > 0) {
    const selected = compact
      ? `${state.selectedIds.size}`
      : t(`${state.selectedIds.size} selected`, `${state.selectedIds.size} 已选`);
    items.push(`${th.highlight}◆ ${selected}${th.reset}`);
  }

  const left = items.join(separator);
  const right = capacitySummary(manager, th, compact);
  return responsiveJoin(` ${left}`, right, innerW - 2);
}

export function renderDashboardHeader(
  width: number,
  th: DashboardTheme,
  box: BoxChars,
  state: DashboardRenderState,
  manager?: AgentManager,
): string[] {
  const innerW = Math.max(1, width - 4);
  const style = getUiStyle();
  const motion = getAnimationStyle();
  const counts = countAgents(state);
  const live = counts.running > 0 || counts.queued > 0;
  const liveGlyph = live ? (getAgentSpinnerFrame("dashboard-header", state.frame, "header") || "●") : "○";
  const liveColor = live ? th.success : th.dim;
  const brand = `${th.title}${t("◈ PI ORCHESTRATOR", "◈ PI 编排器")}${th.reset}`;
  const mode = `${liveColor}${liveGlyph} ${live ? t("LIVE", "实时") : t("IDLE", "空闲")}${th.reset}`;
  const agentLabel = `${state.agents.length} agent${state.agents.length === 1 ? "" : "s"}`;
  const total = `${th.dim}${t(agentLabel, `${state.agents.length} 个代理`)}${th.reset}`;
  const profileLabel = `${th.dim}${style} · ${motion}${th.reset}`;
  const titleRight = innerW < 70
    ? mode
    : innerW < 100
      ? `${mode}  ${th.border}│${th.reset}  ${total}`
      : `${mode}  ${th.border}│${th.reset}  ${total}  ${th.border}│${th.reset}  ${profileLabel}`;
  const title = responsiveJoin(brand, titleRight, innerW);
  const summary = dashboardSummaryBar(state, innerW, th, manager);
  const bg = th.bgHeader || "";
  const wrapBackground = (line: string): string => {
    if (!bg) return line;
    return `${bg}${line.replaceAll(th.reset, `${th.reset}${bg}`)}${th.reset}`;
  };

  return [
    wrapBackground(borderLine(width, th, box, "top")),
    wrapBackground(framedRow(title, innerW, th, box)),
    wrapBackground(`${th.border}${box.ml}${th.reset}${th.dim}${box.h.repeat(Math.max(0, width - 2))}${th.reset}${th.border}${box.mr}${th.reset}`),
    wrapBackground(framedRow(summary, innerW, th, box)),
    wrapBackground(borderLine(width, th, box, "mid")),
  ];
}
