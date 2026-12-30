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
import { planAccelerationSync } from "./forge/shell/accelerate.js";
import {
  BUILD_DEFAULT_SECONDS,
  BUILD_MAX_SECONDS,
  ORDINARY_DEFAULT_SECONDS,
  ORDINARY_MAX_SECONDS,
  SEARCH_DEFAULT_SECONDS,
  SEARCH_MAX_SECONDS,
} from "./forge/shell/policy.js";
import { forgeSearchEnabled } from "./forge/tools/index.js";
import type { SubagentScheduler } from "./schedule.js";
import type { SettingsGetters } from "./settings.js";
import type { SwarmCoordinator } from "./swarm-join.js";
import type { AgentStatus } from "./types.js";

/** Number of recent errors to surface in the health report. */
const RECENT_ERRORS_LIMIT = 5;

/** Canonical provable shape probed for search acceleration availability (no tree reads). */
const ACCELERATION_PROBE_COMMAND = "grep -raFqsU -- needle .";

export type BashRegistrar = "forge" | "other" | "unknown";
export type BashBackgroundApproval = "explicit" | "full-yolo" | "unknown";

export interface BashCapacitySnapshot {
  active: number;
  max: number | "unlimited";
  running: number;
  starting: number;
  commands: number;
}

export interface BashAccelerationObservation {
  searchEnabled?: boolean;
  available?: boolean;
  backend?: string | null;
  failureReason?: string;
  blockedByShellSettings?: boolean;
}

export interface BashBackgroundObservation {
  capacity?: BashCapacitySnapshot;
  tasks?: ReadonlyArray<{ status: string }>;
  approval?: BashBackgroundApproval;
  permissionMode?: string;
  permissionSource?: string;
  interactiveConfirm?: boolean | null;
  failureReasons?: string[];
}

/**
 * Observed Bash takeover/runtime facts supplied by a host adapter. Every field
 * is optional; absent fields are reported as unknown instead of guessed.
 * Callers MUST NOT place environment variable values in any field.
 */
export interface BashHealthObservation {
  /** Current owner label of the `bash` tool definition (e.g. "forge", "builtin"). */
  source?: string;
  /** Tool-registry source path for the current definition, when the host exposes it. */
  sourcePath?: string;
  registrar?: BashRegistrar;
  /** Whether `bash` is active in the host tool selection (declared to the model). */
  enabled?: boolean | null;
  /** Whether Pi Web project-environment cleanup applies to Forge's taken-over Bash. */
  webProjectEnv?: boolean;
  /** Source/ownership/enablement failure or non-takeover reasons (sanitized text). */
  failureReasons?: string[];
  acceleration?: BashAccelerationObservation;
  background?: BashBackgroundObservation;
  /** Working directory for the read-only acceleration availability probe. */
  cwd?: string;
}

export interface BashHealthSection {
  source: string;
  sourcePath?: string;
  registrar: BashRegistrar;
  enabled: boolean | null;
  webProjectEnv?: boolean;
  failureReasons: string[];
  timeouts: {
    search: { defaultSeconds: number; maxSeconds: number };
    ordinary: { defaultSeconds: number; maxSeconds: number };
    build: { defaultSeconds: number; maxSeconds: number };
  };
  background: {
    available: boolean;
    approval: BashBackgroundApproval;
    permissionMode?: string;
    permissionSource?: string;
    interactiveConfirm: boolean | null;
    capacity: BashCapacitySnapshot | null;
    tasks: {
      observed: boolean;
      total: number;
      running: number;
      stopping: number;
      completed: number;
      stopped: number;
      error: number;
      unknown: number;
      lost: number;
    };
    failureReasons: string[];
  };
  acceleration: {
    searchEnabled: boolean;
    available: boolean;
    backend: string | null;
    blockedByShellSettings: boolean;
    failureReason?: string;
  };
}

export interface HealthReportDeps {
  manager: AgentManager;
  scheduler: SubagentScheduler;
  swarmJoin?: SwarmCoordinator | null;
  getters: SettingsGetters;
  /**
   * Observed Bash source/enablement/background/acceleration facts. When
   * omitted, limits are read from the real shell policy, background capacity
   * from the manager and acceleration from the read-only planner; source
   * ownership remains explicitly unknown rather than guessed.
   */
  bash?: BashHealthObservation;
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
  bash: BashHealthSection;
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
    maxConcurrent: number | "unlimited";
    concurrency?: Record<string, number | "unlimited">;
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
 * Keep acceleration refusal reasons diagnostic without ever echoing PATH
 * entries or environment values. Known planner reasons map to fixed text;
 * anything unfamiliar collapses to a generic label.
 */
function sanitizeAccelerationReason(reason: string | undefined): string {
  if (!reason) return "acceleration unavailable";
  const environment = "environment suspect:";
  if (reason.startsWith(environment)) {
    const inner = reason.slice(environment.length).trim();
    if (inner.startsWith("BASH_ENV")) return "environment suspect: BASH_ENV is set";
    if (inner.startsWith("exported grep function")) return "environment suspect: exported grep function";
    if (inner.startsWith("GREP_OPTIONS")) return "environment suspect: GREP_OPTIONS is set";
    if (inner.startsWith("grep entry in cwd")) return "environment suspect: grep entry in cwd";
    if (inner.startsWith("grep shim earlier on PATH")) return "environment suspect: grep shim earlier on PATH than pinned grep";
    if (inner.startsWith("pinned grep dir not reachable")) return "pinned grep dir not reachable on PATH";
    return "environment suspect";
  }
  switch (reason) {
    case "non-Windows host: MSYS grep -U/-a semantics not applicable":
      return "non-Windows host";
    case "rg not found on PATH":
      return "rg not found on PATH";
    case "pinned GNU grep not found in Git install":
      return "pinned GNU grep not found in Git install";
    case "backend unavailable":
      return "backend unavailable";
    case "shape outside provable subset":
      return "shape outside provable subset";
    default:
      return "acceleration unavailable";
  }
}

function readBackgroundCapacity(manager: AgentManager): BashCapacitySnapshot | null {
  try {
    const read = (manager as unknown as { getBackgroundCapacity?: () => BashCapacitySnapshot }).getBackgroundCapacity;
    if (typeof read !== "function") return null;
    const capacity = read.call(manager);
    if (!capacity || typeof capacity !== "object") return null;
    return {
      active: typeof capacity.active === "number" ? capacity.active : 0,
      max: capacity.max === "unlimited" || typeof capacity.max === "number" ? capacity.max : 0,
      running: typeof capacity.running === "number" ? capacity.running : 0,
      starting: typeof capacity.starting === "number" ? capacity.starting : 0,
      commands: typeof capacity.commands === "number" ? capacity.commands : 0,
    };
  } catch {
    return null;
  }
}

function buildBashBackground(
  observation: BashBackgroundObservation | undefined,
  manager: AgentManager,
): BashHealthSection["background"] {
  const capacity = observation?.capacity ?? readBackgroundCapacity(manager);
  const approval: BashBackgroundApproval = observation?.approval ?? "unknown";
  const interactiveConfirm = observation?.interactiveConfirm === undefined
    ? null
    : observation.interactiveConfirm;
  const tasks = {
    observed: observation?.tasks !== undefined,
    total: observation?.tasks?.length ?? 0,
    running: 0,
    stopping: 0,
    completed: 0,
    stopped: 0,
    error: 0,
    unknown: 0,
    lost: 0,
  };
  for (const task of observation?.tasks ?? []) {
    const status = task?.status;
    if (status === "running" || status === "stopping" || status === "completed" ||
        status === "stopped" || status === "error" || status === "unknown" || status === "lost") {
      tasks[status] += 1;
    }
  }
  const failureReasons = [...(observation?.failureReasons ?? [])];
  const capacityFull = capacity !== null && typeof capacity.max === "number" && capacity.max > 0 && capacity.active >= capacity.max;
  if (capacity === null) failureReasons.push("background capacity is unavailable");
  else if (capacityFull) failureReasons.push(`background capacity is full (${capacity.active}/${capacity.max})`);
  if (approval === "explicit" && interactiveConfirm === false) {
    failureReasons.push("background execution requires interactive confirmation; no confirmation UI is available");
  }
  const available = capacity !== null
    && !capacityFull
    && !(approval === "explicit" && interactiveConfirm === false);
  return {
    available,
    approval,
    ...(observation?.permissionMode !== undefined ? { permissionMode: observation.permissionMode } : {}),
    ...(observation?.permissionSource !== undefined ? { permissionSource: observation.permissionSource } : {}),
    interactiveConfirm,
    capacity,
    tasks,
    failureReasons,
  };
}

function buildBashAcceleration(
  observation: BashAccelerationObservation | undefined,
  cwd: string | undefined,
): BashHealthSection["acceleration"] {
  const searchEnabled = observation?.searchEnabled ?? forgeSearchEnabled();
  const blockedByShellSettings = observation?.blockedByShellSettings === true;
  if (blockedByShellSettings) {
    return {
      searchEnabled,
      available: false,
      backend: null,
      blockedByShellSettings: true,
      failureReason: "shell path or command prefix is configured",
    };
  }
  if (!searchEnabled) {
    return {
      searchEnabled: false,
      available: false,
      backend: null,
      blockedByShellSettings: false,
      failureReason: "Forge search tools are disabled",
    };
  }
  if (observation && observation.available !== undefined) {
    const available = observation.available === true;
    return {
      searchEnabled,
      available,
      backend: available ? (observation.backend ?? null) : null,
      blockedByShellSettings: false,
      ...(available ? {} : { failureReason: sanitizeAccelerationReason(observation.failureReason) }),
    };
  }
  try {
    const plan = planAccelerationSync(ACCELERATION_PROBE_COMMAND, cwd ?? process.cwd());
    if (plan.accelerated) {
      return {
        searchEnabled,
        available: true,
        backend: plan.backend ?? null,
        blockedByShellSettings: false,
      };
    }
    return {
      searchEnabled,
      available: false,
      backend: null,
      blockedByShellSettings: false,
      failureReason: sanitizeAccelerationReason(plan.refused),
    };
  } catch {
    return {
      searchEnabled,
      available: false,
      backend: null,
      blockedByShellSettings: false,
      failureReason: "acceleration probe failed",
    };
  }
}

function buildBashSection(deps: HealthReportDeps): BashHealthSection {
  const observation = deps.bash ?? {};
  const failureReasons = [...(observation.failureReasons ?? [])];
  const registrar: BashRegistrar = observation.registrar ?? "unknown";
  const source = observation.source ?? (registrar === "forge" ? "forge" : "unknown");
  const enabled = observation.enabled === undefined ? null : observation.enabled;
  if (source === "unknown" && failureReasons.length === 0) {
    failureReasons.push("bash source is not observable from this context");
  }
  if (enabled === false && failureReasons.length === 0) {
    failureReasons.push("bash is not active in the host tool selection");
  }
  return {
    source,
    ...(observation.sourcePath !== undefined ? { sourcePath: observation.sourcePath } : {}),
    registrar,
    enabled,
    ...(observation.webProjectEnv !== undefined ? { webProjectEnv: observation.webProjectEnv } : {}),
    failureReasons,
    timeouts: {
      search: { defaultSeconds: SEARCH_DEFAULT_SECONDS, maxSeconds: SEARCH_MAX_SECONDS },
      ordinary: { defaultSeconds: ORDINARY_DEFAULT_SECONDS, maxSeconds: ORDINARY_MAX_SECONDS },
      build: { defaultSeconds: BUILD_DEFAULT_SECONDS, maxSeconds: BUILD_MAX_SECONDS },
    },
    background: buildBashBackground(observation.background, deps.manager),
    acceleration: buildBashAcceleration(observation.acceleration, observation.cwd),
  };
}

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
    bash: buildBashSection(deps),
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
      maxConcurrent: manager.getConcurrency?.("agent").value ?? manager.getMaxConcurrent(),
      concurrency: manager.getConcurrency && Object.fromEntries((["agent", "crew", "swarm", "dynamic"] as const).map(kind => [kind, manager.getConcurrency(kind).value])),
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

  push(t("## Bash / Shell", "## Bash / Shell（Shell 工具）"));
  const bash = r.bash;
  push(`  ${t("source", "来源")}        : ${bash.source}${bash.sourcePath ? ` (${bash.sourcePath})` : ""}`);
  push(`  ${t("registrar", "注册方")}     : ${bash.registrar}`);
  push(`  ${t("enabled", "启用状态")}    : ${bash.enabled === null ? t("unknown", "未知") : bash.enabled ? t("yes", "是") : t("no", "否")}`);
  if (bash.webProjectEnv !== undefined) {
    push(`  ${t("web project env cleanup", "Pi Web 项目环境清理")} : ${bash.webProjectEnv ? t("applied", "已应用") : t("not applied", "未应用")}`);
  }
  const timeouts = bash.timeouts;
  push(`  ${t("timeouts", "时限")}      : search ${timeouts.search.defaultSeconds}s/${timeouts.search.maxSeconds}s; ordinary ${timeouts.ordinary.defaultSeconds}s/${timeouts.ordinary.maxSeconds}s; build ${timeouts.build.defaultSeconds}s/${timeouts.build.maxSeconds}s (${t("default/max", "默认/上限")})`);
  const background = bash.background;
  const capacityText = background.capacity === null
    ? t("n/a", "无")
    : `${background.capacity.active}/${background.capacity.max} (running ${background.capacity.running}, starting ${background.capacity.starting}, commands ${background.capacity.commands})`;
  const tasksText = background.tasks.observed
    ? `${background.tasks.total} (running ${background.tasks.running}, stopping ${background.tasks.stopping}, completed ${background.tasks.completed}, stopped ${background.tasks.stopped}, error ${background.tasks.error}, unknown ${background.tasks.unknown}, lost ${background.tasks.lost})`
    : t("not observed", "未观测");
  const approvalText = background.approval === "full-yolo"
    ? t("full YOLO auto-approval", "full YOLO 自动批准")
    : background.approval === "explicit"
      ? t("explicit confirmation per run", "每次运行需显式确认")
      : t("unknown", "未知");
  const permissionText = background.permissionMode
    ? `; ${t("permission", "权限")}: ${background.permissionMode}${background.permissionSource ? ` (${background.permissionSource})` : ""}`
    : "";
  push(`  ${t("background", "后台")}    : ${background.available ? t("available", "可用") : t("unavailable", "不可用")}; ${t("approval", "批准")}: ${approvalText}; ${t("interactive confirm", "交互确认")}: ${background.interactiveConfirm === null ? t("unknown", "未知") : background.interactiveConfirm ? t("yes", "是") : t("no", "否")}${permissionText}; ${t("capacity", "容量")}: ${capacityText}; ${t("session tasks", "会话任务")}: ${tasksText}`);
  const acceleration = bash.acceleration;
  const accelerationText = acceleration.available
    ? `${t("available", "可用")}${acceleration.backend ? ` (${acceleration.backend})` : ""}`
    : `${t("unavailable", "不可用")}${acceleration.failureReason ? ` — ${acceleration.failureReason}` : ""}`;
  push(`  ${t("acceleration", "加速")}  : ${accelerationText}; ${t("search tools", "搜索工具")}: ${acceleration.searchEnabled ? t("enabled", "已启用") : t("disabled", "已关闭")}; ${t("shell settings block", "Shell 设置阻断")}: ${acceleration.blockedByShellSettings ? t("yes", "是") : t("no", "否")}`);
  const bashReasons = [
    ...bash.failureReasons,
    ...background.failureReasons.map(reason => `background: ${reason}`),
  ];
  push(`  ${t("failure reasons", "失败原因")}: ${bashReasons.length === 0 ? t("(none)", "（无）") : ""}`);
  for (const reason of bashReasons) push(`    - ${reason}`);
  push("");

  push(t("## Settings", "## 设置"));
  push(`  concurrency                : ${JSON.stringify(r.settings.concurrency ?? {agent: r.settings.maxConcurrent})}`);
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
