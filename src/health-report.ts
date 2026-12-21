/**
 * health-report.ts — Build a structured health report for the
 * `/agents → Health check` command.
 *
 * The report is a plain JSON-serializable object (no class instances,
 * no functions) so the TUI view can render it as text without leaking
 * implementation details and the test suite can compare snapshots
 * directly. Pure data + a single builder function.
 *
 * Why a separate module: keeps `output-handler.ts` / `ui/health-view.ts`
 * free of business logic and lets tests pin down the report shape
 * independently of the rendering choice.
 */

import type { AgentManager } from "./agent-manager.js";
import { t } from "./i18n.js";
import {
  getAnimationStyle,
  getDashboardRefreshInterval,
  getOrchestrationMode,
  getPromptCompressionLevel,
  getUiStyle,
  isFreeModelsOnly,
} from "./agent-registry.js";
import { globalCircuitBreaker } from "./agent-runner.js";
import {
  computeDispatchHistogram,
  type DispatchHistogram,
} from "./dispatch-history.js";
import type { SubagentScheduler } from "./schedule.js";
import type { SettingsGetters } from "./settings.js";
import type { SwarmCoordinator } from "./swarm-join.js";
import type { AgentStatus } from "./types.js";

/** Number of recent errors to surface in the health report. */
const RECENT_ERRORS_LIMIT = 5;

export interface HealthReportDeps {
  manager: AgentManager;
  scheduler: SubagentScheduler;
  swarmJoin?: SwarmCoordinator | null;
  getters: SettingsGetters;
  /**
   * Override for tests — when omitted, reads the live global circuit
   * breaker. Accepts a plain object so tests can supply a deterministic
   * snapshot without mutating module state.
   */
  circuitBreakerState?: { state: string; failures: number; lastFailureAt: number };
  /** Override for tests — when omitted, uses `new Date()`. */
  now?: () => Date;
}

export interface HealthReport {
  timestamp: string;
  process: {
    nodeVersion: string;
    platform: string;
    uptimeMs: number;
    memoryRssMB: number;
    memoryHeapUsedMB: number;
  };
  circuitBreaker: {
    state: string;
    failures: number;
    lastFailureAt: number;
  };
  schedule: {
    active: boolean;
    jobCount: number;
    enabled: boolean;
  };
  swarm: {
    available: boolean;
    swarmCount: number;
    totalAgents: number;
    totalDeliveries: number;
  };
  agents: {
    total: number;
    byStatus: Record<AgentStatus, number>;
    running: number;
    queued: number;
    sessionUsage: { spawnedAgents: number; totalTurns: number };
    sessionLimits: { maxAgentsPerSession?: number; maxTotalTurnsPerSession?: number };
  };
  settings: {
    defaultMaxTurns: number | null;
    graceTurns: number;
    maxEndHookRevisions: number;
    defaultJoinMode: string;
    schedulingEnabled: boolean;
    animationStyle: string;
    uiStyle: string;
    orchestrationMode: string;
    dashboardRefreshInterval: number;
    maxConcurrent: number;
    promptCompressionLevel: string;
    freeModelsOnly: boolean;
  };
  recentErrors: Array<{
    id: string;
    type: string;
    error: string;
    completedAt: number;
    correlationId?: string;
  }>;
  /**
   * Histogram of orchestration dispatch decisions over the most recent N
   * spawns (`dispatch-history.ts`). `byKind` and `bySource` give the
   * at-a-glance view; `autoPicks` lets the user answer "of the prompts the
   * auto-heuristic saw, how many did it route to each kind?".
   */
  dispatchHistogram: DispatchHistogram;
}

const EMPTY_STATUS_COUNTS: Record<AgentStatus, number> = {
  queued: 0,
  running: 0,
  completed: 0,
  steered: 0,
  aborted: 0,
  stopped: 0,
  error: 0,
};

/**
 * Build a health report snapshot from the current runtime state. Cheap
 * to call (one `listAgents` walk, one scheduler read, one swarm read)
 * but not free, so the TUI view re-builds on open rather than on every
 * keystroke.
 *
 * Atomicity: every registry-derived field is read into a local at the
 * top of the function, so a hook firing between sections cannot produce
 * a torn read. The locals are the source of truth for the returned object.
 */
export function buildHealthReport(deps: HealthReportDeps): HealthReport {
  const {
    manager,
    scheduler,
    swarmJoin,
    getters,
    circuitBreakerState = globalCircuitBreaker.getState(),
    now = () => new Date(),
  } = deps;

  // Capture the registry snapshot once at the top so the report is
  // atomic — see the JSDoc above for the rationale.
  const schedulingEnabled = getters.isSchedulingEnabled();
  const defaultMaxTurns = getters.getDefaultMaxTurns();
  const graceTurns = getters.getGraceTurns();
  const maxEndHookRevisions = getters.getMaxEndHookRevisions();
  const defaultJoinMode = getters.getDefaultJoinMode();
  const animationStyle = getAnimationStyle();
  const uiStyle = getUiStyle();
  const orchestrationMode = getOrchestrationMode();
  const dashboardRefreshInterval = getDashboardRefreshInterval();
  const promptCompressionLevel = getPromptCompressionLevel();
  const freeModelsOnly = isFreeModelsOnly();
  const mem = process.memoryUsage();

  const records = manager.listAgents();
  const byStatus: Record<AgentStatus, number> = { ...EMPTY_STATUS_COUNTS };
  const recentErrors: HealthReport["recentErrors"] = [];
  for (const r of records) {
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    if (r.error) {
      recentErrors.push({
        id: r.id,
        type: r.type,
        error: r.error,
        completedAt: r.completedAt ?? r.spawnedAt,
        correlationId: r.correlationId,
      });
    }
  }
  // Newest first; cap to RECENT_ERRORS_LIMIT.
  recentErrors.sort((a, b) => b.completedAt - a.completedAt);
  recentErrors.length = Math.min(recentErrors.length, RECENT_ERRORS_LIMIT);

  let swarmSection: HealthReport["swarm"];
  if (swarmJoin) {
    const swarms = swarmJoin.listSwarms();
    let totalAgents = 0;
    let totalDeliveries = 0;
    for (const s of swarms) {
      totalAgents += s.agentCount;
      const m = swarmJoin.getSwarmMetrics(s.swarmId);
      totalDeliveries += m.totalDeliveries;
    }
    swarmSection = {
      available: true,
      swarmCount: swarms.length,
      totalAgents,
      totalDeliveries,
    };
  } else {
    swarmSection = { available: false, swarmCount: 0, totalAgents: 0, totalDeliveries: 0 };
  }

  const sessionLimits = manager.getSessionLimits();
  const sessionUsage = manager.getSessionUsage();

  return {
    timestamp: now().toISOString(),
    process: {
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      uptimeMs: Math.round(process.uptime() * 1000),
      memoryRssMB: Math.round((mem.rss / 1024 / 1024) * 10) / 10,
      memoryHeapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10,
    },
    circuitBreaker: {
      state: circuitBreakerState.state,
      failures: circuitBreakerState.failures,
      lastFailureAt: circuitBreakerState.lastFailureAt,
    },
    schedule: {
      active: scheduler.isActive(),
      jobCount: scheduler.list().length,
      enabled: schedulingEnabled,
    },
    swarm: swarmSection,
    agents: {
      total: records.length,
      byStatus,
      running: byStatus.running,
      queued: byStatus.queued,
      sessionUsage,
      sessionLimits: {
        ...(sessionLimits.maxAgentsPerSession !== undefined
          ? { maxAgentsPerSession: sessionLimits.maxAgentsPerSession }
          : {}),
        ...(sessionLimits.maxTotalTurnsPerSession !== undefined
          ? { maxTotalTurnsPerSession: sessionLimits.maxTotalTurnsPerSession }
          : {}),
      },
    },
    settings: {
      defaultMaxTurns: defaultMaxTurns ?? null,
      graceTurns,
      maxEndHookRevisions,
      defaultJoinMode,
      schedulingEnabled,
      animationStyle,
      uiStyle,
      orchestrationMode,
      dashboardRefreshInterval,
      maxConcurrent: manager.getMaxConcurrent(),
      promptCompressionLevel,
      freeModelsOnly,
    },
    recentErrors,
    // Snapshot the dispatch histogram now (single read) rather than letting
    // the renderer mutably traverse module state. Mirrors the registry-capture
    // atomicity pattern used for the rest of the report.
    dispatchHistogram: computeDispatchHistogram(),
  };
}

/**
 * Render a `HealthReport` as a fixed-width text block suitable for
 * `ctx.ui.editor(...)`. Sections are separated by a single blank line
 * and a comment header so the user can scroll the report in their
 * editor buffer.
 */
export function formatHealthReport(r: HealthReport): string {
  const lines: string[] = [];
  const push = (s: string) => lines.push(s);

  push(t(`# /agents health — ${r.timestamp}`, `# /agents 健康报告 — ${r.timestamp}`));
  push("");

  push(t("## Process", "## 进程"));
  push(`  node      : ${r.process.nodeVersion}`);
  push(`  platform  : ${r.process.platform}`);
  push(`  uptime    : ${formatDuration(r.process.uptimeMs)}`);
  push(`  rss       : ${r.process.memoryRssMB} MB`);
  push(`  heapUsed  : ${r.process.memoryHeapUsedMB} MB`);
  push("");

  push(t("## Circuit Breaker", "## 模型熔断器"));
  push(`  ${t("state", "状态")}          : ${r.circuitBreaker.state.toUpperCase()}`);
  push(`  ${t("failures", "失败次数")}       : ${r.circuitBreaker.failures}`);
  push(`  ${t("lastFailureAt", "最近失败时间")}  : ${r.circuitBreaker.lastFailureAt === 0 ? t("never", "从未") : new Date(r.circuitBreaker.lastFailureAt).toISOString()}`);
  push("");

  push(t("## Schedule", "## 调度"));
  push(`  ${t("feature", "功能")}  : ${r.schedule.enabled ? t("enabled", "已启用") : t("disabled", "已关闭")}`);
  push(`  ${t("runtime", "运行时")}  : ${r.schedule.active ? t("running", "运行中") : t("stopped", "已停止")}`);
  push(`  ${t("jobs", "任务")}     : ${r.schedule.jobCount}`);
  push("");

  push(t("## Swarm", "## 蜂群"));
  if (r.swarm.available) {
    push(`  ${t("coordinator", "协调器")}   : ${t("present", "可用")}`);
    push(`  ${t("swarms", "蜂群数")}        : ${r.swarm.swarmCount}`);
    push(`  ${t("agents", "代理数")}        : ${r.swarm.totalAgents}`);
    push(`  ${t("deliveries", "投递数")}    : ${r.swarm.totalDeliveries}`);
  } else {
    push(`  ${t("coordinator", "协调器")}   : ${t("not configured", "未配置")}`);
  }
  push("");

  push(t("## Agents", "## 代理"));
  push(`  ${t("total", "总数")}         : ${r.agents.total}`);
  push(`  ${t("running", "运行中")}       : ${r.agents.running}`);
  push(`  ${t("queued", "排队")}        : ${r.agents.queued}`);
  push(`  ${t("by status", "按状态")}     :`);
  for (const status of Object.keys(r.agents.byStatus) as AgentStatus[]) {
    const n = r.agents.byStatus[status];
    if (n > 0) push(`    ${status.padEnd(10)} : ${n}`);
  }
  push(`  ${t("session", "会话用量")}       : ${r.agents.sessionUsage.spawnedAgents} ${t("agents", "代理")}, ${r.agents.sessionUsage.totalTurns} ${t("turns", "轮次")}`);
  const limitParts: string[] = [];
  if (r.agents.sessionLimits.maxAgentsPerSession !== undefined) {
    limitParts.push(`${t("agents", "代理")}≤${r.agents.sessionLimits.maxAgentsPerSession}`);
  }
  if (r.agents.sessionLimits.maxTotalTurnsPerSession !== undefined) {
    limitParts.push(`${t("turns", "轮次")}≤${r.agents.sessionLimits.maxTotalTurnsPerSession}`);
  }
  push(`  ${t("session limits", "会话限额")}: ${limitParts.length === 0 ? t("unlimited", "不限") : limitParts.join(", ")}`);
  push("");

  push(t("## Settings", "## 设置"));
  push(`  maxConcurrent              : ${r.settings.maxConcurrent}`);
  push(`  defaultMaxTurns            : ${r.settings.defaultMaxTurns ?? t("unlimited", "不限")}`);
  push(`  graceTurns                 : ${r.settings.graceTurns}`);
  push(`  maxEndHookRevisions        : ${r.settings.maxEndHookRevisions}`);
  push(`  defaultJoinMode            : ${r.settings.defaultJoinMode}`);
  push(`  schedulingEnabled          : ${r.settings.schedulingEnabled}`);
  push(`  animationStyle             : ${r.settings.animationStyle}`);
  push(`  uiStyle                    : ${r.settings.uiStyle}`);
  push(`  orchestrationMode          : ${r.settings.orchestrationMode} (${t("legacy setting; ordinary Agent dispatch is fixed single", "兼容旧设置；普通 Agent 派发固定为 single")})`);
  push(`  dashboardRefreshInterval   : ${r.settings.dashboardRefreshInterval}ms`);
  push(`  promptCompressionLevel     : ${r.settings.promptCompressionLevel}`);
  push(`  freeModelsOnly             : ${r.settings.freeModelsOnly ? t("yes (session-only)", "是（仅本次会话）") : t("no", "否")}`);
  push("");

  push(t("## Recent Errors", "## 最近错误"));
  if (r.recentErrors.length === 0) {
    push(`  ${t("(none)", "（无）")}`);
  } else {
    for (const e of r.recentErrors) {
      const corr = e.correlationId ? ` [corr=${e.correlationId}]` : "";
      push(`  ${e.id} (${e.type})${corr}`);
      push(`    ${new Date(e.completedAt).toISOString()}: ${e.error}`);
    }
  }
  push("");

  push(t("## Dispatch Decisions (recent)", "## 调度决策（最近）"));
  const h = r.dispatchHistogram;
  if (h.total === 0) {
    push(`  ${t(`(none — empty ring buffer, capacity ${h.bufferCapacity})`, `（无 — 环形缓冲区为空，容量 ${h.bufferCapacity}）`)}`);
  } else {
    push(`  ${t("total", "总数")}       : ${h.total} (${t(`last ${Math.min(h.total, h.bufferCapacity)} of ${h.bufferCapacity}-slot ring`, `最近 ${Math.min(h.total, h.bufferCapacity)} 条，共 ${h.bufferCapacity} 个槽位`)})`);
    push(`  ${t("by kind", "按类型")}     :`);
    push(`    single    : ${h.byKind.single}`);
    push(`    swarm     : ${h.byKind.swarm}`);
    push(`    crew      : ${h.byKind.crew}`);
    push(`  ${t("by source", "按来源")}   :`);
    push(`    explicit  : ${h.bySource.explicit} (${t("user pinned single/swarm/crew", "用户显式指定 single/swarm/crew")})`);
    push(`    auto      : ${h.bySource.autoHeuristic} (${t("heuristic picked under auto mode", "自动模式下由启发式选择")})`);
    if (h.bySource.autoHeuristic > 0) {
      push(`  ${t("auto picks", "自动选择")}  :`);
      push(`    →single   : ${h.autoPicks.single}`);
      push(`    →swarm    : ${h.autoPicks.swarm}`);
      push(`    →crew     : ${h.autoPicks.crew}`);
    }
    push(`  ${t("last decision", "最近决策")}: ${h.lastDecisionAt === null ? t("n/a", "无") : new Date(h.lastDecisionAt).toISOString()}`);
  }

  return lines.join("\n");
}

/** Format a duration in ms as a compact `1d2h3m4s` string (no spaces between units, drops zero-leading units, always shows all units from the highest non-zero down to seconds). */
function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}d`);
  // Always show smaller units when a larger unit is present, so `1h` is
  // rendered as `1h0m0s` (not `1h0s`). The seconds unit is always shown.
  if (days > 0 || hours > 0) parts.push(`${hours}h`);
  if (days > 0 || hours > 0 || minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join("");
}

// Re-exported for tests and the UI view.
export { formatDuration };
