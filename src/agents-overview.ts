/**
 * agents-overview.ts — Pure projection and narrow read-only source contract
 * for the lightweight `/agents` overview (TUI keyboard + FrostPi RPC buttons).
 *
 * No host state is mutated here: the caller injects an already-collected
 * snapshot; summaries classify it and project one plain-text select payload.
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "./types.js";
import type { WorkflowState } from "./forge/workflows/index.js";
import { parsePlan } from "./forge/workflows/plan-file.js";
import { t } from "./i18n.js";
import { truncateToWidth, visibleWidth } from "./ui/tui-shim.js";

export const OVERVIEW_LINE_WIDTH = 60;

export const OVERVIEW_ACTIONS = [
  { id: "runs", en: "Runs", zh: "运行管理" },
  { id: "roles", en: "Roles", zh: "角色" },
  { id: "workflows", en: "Workflows", zh: "工作流" },
  { id: "settings", en: "Settings & schedules", zh: "设置与定时任务" },
  { id: "diagnostics", en: "Health & diagnostics", zh: "健康检查与诊断" },
  { id: "top-widget", en: "Top widget", zh: "顶部统计栏" },
] as const;

export type OverviewActionId = (typeof OVERVIEW_ACTIONS)[number]["id"];

/** Current-language action labels in fixed order. */
export function overviewActions(): Array<{ id: OverviewActionId; label: string }> {
  return OVERVIEW_ACTIONS.map((entry) => ({ id: entry.id, label: t(entry.en, entry.zh) }));
}

export type SourceResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason?: string };

export interface RawScheduleState {
  active: boolean;
  boundSessionId?: string;
  load?: { readable: boolean; reason?: string };
  jobs?: readonly unknown[];
}

export interface AgentsOverviewSnapshot {
  sessionId?: string;
  projectName?: string;
  /** Opaque source-owned fence; callers must not reinterpret or cache it. */
  fence?: string;
  agents: SourceResult<readonly AgentRecord[]>;
  workflows: SourceResult<readonly WorkflowState[]>;
  schedule: SourceResult<RawScheduleState>;
  schedulingEnabled: SourceResult<boolean>;
  circuit: SourceResult<string>;
  /** Explicit read-only detail callbacks; never invoked by the overview itself. */
  readForgeStatus?: () => unknown;
  readInspector?: () => import("./forge/workflows/inspector.js").Inspection[];
  readDynamicRoots?: () => ReturnType<typeof import("./forge/workflows/dynamic/entry.js").inspectDynamic>;
  showWorkflowStatus?: (
    ctx: ExtensionCommandContext,
    kind: "plan" | "goal" | "crew" | "swarm" | "dynamic",
    alive?: () => boolean,
  ) => Promise<void>;
  readWorkflowStates?: () => SourceResult<readonly WorkflowState[]>;
}

export interface AgentsOverviewSource {
  read(ctx: unknown): AgentsOverviewSnapshot;
  /** Recheck that a snapshot still belongs to the live session/runtime. */
  isCurrent?(ctx: unknown, snapshot: AgentsOverviewSnapshot): boolean;
  /** Full workflow detail read, invoked only after explicit workflow selection. */
  readWorkflowStates?(ctx: unknown, snapshot: AgentsOverviewSnapshot): SourceResult<readonly WorkflowState[]>;
}

export type OverviewScheduleSummary =
  | { kind: "off" }
  | { kind: "unknown"; reason?: string }
  | { kind: "ready"; enabled: number; total: number };

export interface OverviewSummary {
  agents: { kind: "ready"; running: number; queued: number } | { kind: "unknown"; reason?: string };
  workflows: { kind: "ready"; running: number; pendingApproval: number } | { kind: "unknown"; reason?: string };
  schedule: OverviewScheduleSummary;
  health: { kind: "ready"; attention: number; categories: string[] } | { kind: "unknown"; reason?: string };
}

export interface OverviewSelectPayload {
  title: string;
  options: string[];
  actions: Map<string, OverviewActionId>;
}

function formatCount(value: number): string {
  if (!Number.isFinite(value) || value < 0) return t("unknown", "未知");
  if (value > 999) return "999+";
  return String(Math.trunc(value));
}

/** Strip controls, bidi overrides and path separators from a project basename. */
export function sanitizeProjectName(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  // Drop complete escape sequences first so stripping ESC cannot leave
  // fragments such as "[31m" in the plain-text title.
  const noEscapes = raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, " ")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, " ");
  const cleaned = noEscapes
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  const base = parts.length ? parts[parts.length - 1] : cleaned;
  return base.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f]/g, "").trim();
}

function summarizeSchedule(snapshot: AgentsOverviewSnapshot): OverviewScheduleSummary {
  if (!snapshot.schedulingEnabled.ok) {
    return { kind: "unknown", reason: snapshot.schedulingEnabled.reason ?? "scheduling setting unreadable" };
  }
  if (!snapshot.schedulingEnabled.value) return { kind: "off" };
  const raw = snapshot.schedule;
  if (!raw.ok) return { kind: "unknown", reason: raw.reason ?? "schedule source unavailable" };
  const value = raw.value;
  if (!value.active) return { kind: "unknown", reason: "scheduler not active" };
  if (value.boundSessionId !== undefined && snapshot.sessionId !== undefined && value.boundSessionId !== snapshot.sessionId) {
    return { kind: "unknown", reason: "scheduler bound to another session" };
  }
  if (!value.load?.readable) return { kind: "unknown", reason: value.load?.reason ?? "schedule store unreadable" };
  if (!Array.isArray(value.jobs)) return { kind: "unknown", reason: "schedule jobs unavailable" };
  let enabled = 0;
  for (const job of value.jobs) {
    if (!job || typeof job !== "object" || typeof (job as { enabled?: unknown }).enabled !== "boolean") {
      return { kind: "unknown", reason: "schedule job has invalid enabled value" };
    }
    if ((job as { enabled: boolean }).enabled) enabled++;
  }
  return { kind: "ready", enabled, total: value.jobs.length };
}

function summarizeWorkflows(
  states: readonly WorkflowState[],
  records: readonly AgentRecord[] | undefined,
): OverviewSummary["workflows"] {
  const byId = new Map<string, AgentRecord>();
  for (const record of records ?? []) {
    if (!record || typeof record.id !== "string") continue;
    byId.set(record.id, record);
  }
  let runningObjects = 0;
  let pendingApproval = 0;
  const dynamic = new Set<string>();
  for (const state of states) {
    if (!state || typeof state !== "object" || typeof state.object !== "string") {
      return { kind: "unknown", reason: "workflow object malformed" };
    }
    if (state.stopped) continue;
    const root = state.composite?.record;
    if (root?.proposal.adapterId?.startsWith("dynamic.")) {
      if (state.object !== root.objectId || dynamic.has(root.rootId)) continue;
      dynamic.add(root.rootId);
    }
    if (state.plan) {
      try {
        if (parsePlan(state.plan).status === "draft") pendingApproval++;
      } catch {
        return { kind: "unknown", reason: `plan for ${state.object} is unreadable` };
      }
    }
    let objectRunning = false;
    for (const task of state.swarm?.tasks ?? []) {
      const attempt = Array.isArray(task.attempts) ? task.attempts[task.attempts.length - 1] : undefined;
      const stateActive = task.state === "running" || task.state === "unknown";
      const status = attempt?.status;
      const attemptActive = status === "running" || status === "unknown";
      if (task.state === "reported") continue;
      if (!stateActive && !attemptActive) continue;
      if (!attempt || typeof attempt.callId !== "string" || attempt.callId.length === 0) {
        return { kind: "unknown", reason: `workflow ${state.object} has an active task without a call id` };
      }
      const record = byId.get(attempt.callId);
      if (!record) {
        return { kind: "unknown", reason: `workflow ${state.object} worker record is missing` };
      }
      if (record.status === "queued") continue;
      if (record.status === "running") {
        objectRunning = true;
        continue;
      }
      return { kind: "unknown", reason: `workflow ${state.object} worker state conflicts with its task` };
    }
    if (objectRunning) runningObjects++;
  }
  return { kind: "ready", running: runningObjects, pendingApproval };
}

/** Lightweight health categories: agentError, schedulerInactive, circuitOpen. */
export const OVERVIEW_HEALTH_CATEGORIES = ["agentError", "schedulerInactive", "circuitOpen"] as const;

function summarizeHealth(
  snapshot: AgentsOverviewSnapshot,
  agents: OverviewSummary["agents"],
  agentRecords: readonly AgentRecord[] | undefined,
): OverviewSummary["health"] {
  if (agents.kind !== "ready" || !agentRecords) return { kind: "unknown", reason: "agent records unreadable" };
  if (!snapshot.circuit.ok) return { kind: "unknown", reason: snapshot.circuit.reason ?? "circuit state unreadable" };
  if (!snapshot.schedulingEnabled.ok) return { kind: "unknown", reason: snapshot.schedulingEnabled.reason ?? "scheduling setting unreadable" };

  let schedulerAnomaly = false;
  if (snapshot.schedulingEnabled.value) {
    if (!snapshot.schedule.ok) {
      return { kind: "unknown", reason: snapshot.schedule.reason ?? "schedule source unavailable" };
    }
    const value = snapshot.schedule.value;
    const boundElsewhere =
      value.boundSessionId !== undefined &&
      snapshot.sessionId !== undefined &&
      value.boundSessionId !== snapshot.sessionId;
    schedulerAnomaly = value.active !== true || boundElsewhere;
  }

  const categories: string[] = [];
  if (agentRecords.some(record => record?.status === "error")) categories.push("agentError");
  if (schedulerAnomaly) categories.push("schedulerInactive");
  const circuit = snapshot.circuit.value;
  if (circuit === "open" || circuit === "half-open") categories.push("circuitOpen");
  return { kind: "ready", attention: categories.length, categories };
}

/** Build all four overview summary categories from one snapshot. */
export function summarizeAgentsOverview(snapshot: AgentsOverviewSnapshot): OverviewSummary {
  let agents: OverviewSummary["agents"];
  if (!snapshot.agents.ok) {
    agents = { kind: "unknown", reason: snapshot.agents.reason ?? "agent records unreadable" };
  } else {
    let running = 0;
    let queued = 0;
    for (const record of snapshot.agents.value) {
      if (record?.status === "running") running++;
      else if (record?.status === "queued") queued++;
    }
    agents = { kind: "ready", running, queued };
  }
  const agentRecords = snapshot.agents.ok ? snapshot.agents.value : undefined;

  let workflows: OverviewSummary["workflows"];
  if (!snapshot.workflows.ok) {
    workflows = { kind: "unknown", reason: snapshot.workflows.reason ?? "workflow snapshot unavailable" };
  } else if (!agentRecords) {
    workflows = { kind: "unknown", reason: "agent records unreadable" };
  } else {
    workflows = summarizeWorkflows(snapshot.workflows.value, agentRecords);
  }

  const schedule = summarizeSchedule(snapshot);
  const health = summarizeHealth(snapshot, agents, agentRecords);

  return { agents, workflows, schedule, health };
}

function agentsText(summary: OverviewSummary["agents"]): string {
  if (summary.kind !== "ready") return t("Subagents unknown", "子代理 未知");
  return t(
    `Subagents running${formatCount(summary.running)} queued${formatCount(summary.queued)}`,
    `子代理 运行${formatCount(summary.running)} 排队${formatCount(summary.queued)}`,
  );
}

function workflowsText(summary: OverviewSummary["workflows"]): string {
  if (summary.kind !== "ready") return t("Workflows unknown", "工作流 未知");
  return t(
    `Workflows running${formatCount(summary.running)} pending${formatCount(summary.pendingApproval)}`,
    `工作流 执行${formatCount(summary.running)} 待审${formatCount(summary.pendingApproval)}`,
  );
}

function scheduleText(summary: OverviewScheduleSummary): string {
  if (summary.kind === "off") return t("Schedule off", "定时任务 关闭");
  if (summary.kind === "ready") return t(
    `Schedule enabled${formatCount(summary.enabled)}`,
    `定时任务 启用${formatCount(summary.enabled)}`,
  );
  return t("Schedule unknown", "定时任务 未知");
}

function healthText(summary: OverviewSummary["health"]): string {
  if (summary.kind !== "ready") return t("Health unknown", "健康检查 未知");
  return t(
    `Health attention${formatCount(summary.attention)}`,
    `健康检查 注意${formatCount(summary.attention)}`,
  );
}

function fitLine(line: string, width = OVERVIEW_LINE_WIDTH): string {
  if (visibleWidth(line) <= width) return line;
  // truncateToWidth appends an ANSI reset for styled TUI lines; overview
  // payloads must remain plain text for both TUI and RPC consumers.
  return truncateToWidth(line, width, "…").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/** Produce the exact title/options payload shared by TUI and RPC hosts. */
export function buildOverviewSelect(
  snapshot: AgentsOverviewSnapshot,
  fallbackCwd?: string,
): OverviewSelectPayload {
  const summary = summarizeAgentsOverview(snapshot);
  const project = sanitizeProjectName(snapshot.projectName ?? fallbackCwd);
  const prefix = project ? `Pi Forge · ${project}` : "Pi Forge";
  const line1 = fitLine(prefix);
  const agents = agentsText(summary.agents);
  const workflows = workflowsText(summary.workflows);
  const schedule = scheduleText(summary.schedule);
  const health = healthText(summary.health);
  let line2 = `${agents} | ${workflows}`;
  let line3 = `${schedule} | ${health}`;
  if (visibleWidth(line2) > OVERVIEW_LINE_WIDTH) line2 = fitLine(`${agents}|${workflows}`);
  if (visibleWidth(line3) > OVERVIEW_LINE_WIDTH) line3 = fitLine(`${schedule}|${health}`);
  const title = [line1, line2, line3].join("\n");

  const options: string[] = [];
  const actions = new Map<string, OverviewActionId>();
  for (const entry of overviewActions()) {
    const label = entry.label.trim();
    if (!label || /[\r\n]/.test(label) || visibleWidth(label) === 0) {
      throw new Error("overview option label must be non-empty single-line text");
    }
    if (actions.has(label)) throw new Error(`overview option label collision: ${label}`);
    actions.set(label, entry.id);
    options.push(label);
  }
  if (options.length !== 6) throw new Error("overview must expose exactly six options");
  return { title, options, actions };
}
