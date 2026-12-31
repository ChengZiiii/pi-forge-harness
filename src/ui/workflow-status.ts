import { countedTask, executionFacts } from "../forge/workflows/execution-facts.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecord } from "../types.js";
import { stripVTControlCharacters } from "node:util";
import { t } from "../i18n.js";
import { currentTrust } from "../current-trust.js";
import { workflowBackend } from "../forge/workflows/workflow-backend.js";
import { WorkflowLaunchService } from "../forge/workflows/launch-service.js";
import { dynamicRoots, inspectDynamic, type DynamicHost } from "../forge/workflows/dynamic/entry.js";
import type { WorkflowInspectProjection } from "../forge/workflows/workflow-launch-types.js";
import type { PreparedWorkflow } from "../forge/workflows/launch-control.js";
import type { WorkflowState } from "../forge/workflows/workflow-types.js";
import type { RootControl } from "../forge/workflows/dynamic/control.js";
import { matchesKey, truncateToWidth, wrapTextWithAnsi, type TUI } from "./tui-shim.js";
import { workflowFrame } from "./workflow-panel.js";

import { executionPhase, goalPresentation, goalViewStates, type GoalViewState } from "../forge/workflows/goal-dashboard.js";
import { parsePlanLoose } from "../forge/workflows/plan-file.js";
import { approvalDigest } from "../forge/workflows/index.js";
import type { WorkflowProjectKind as Kind } from "./workflow-project.js";

const WIDGET = "pi-forge-workflow-status";
const widgetOptions = { placement: "aboveEditor" } as const;
type WorkflowRegistry = ReturnType<typeof import("../forge/workflows/index.js").registerWorkflows>;
type Row = {
  key: string;
  objectId: string;
  rootId?: string;
  ref?: string;
  kind: Kind;
  generation?: number;
  prepared: boolean;
  paused: boolean;
  stopped: boolean;
  draft?: boolean;
  executionEnded?: boolean;
  category: "running" | "waiting" | "other";
  waiting: boolean;
  active: boolean;
  title: string;
  tuiTitle?: string;
  workerId?: string;
  summary: string;
  details: string[];
};
type StatusData = { kind: Kind; rows: Row[]; counts: { running: number; waiting: number; history: number }; error?: string };
type DynamicSummary = { status?: string; nextAction?: string; dynamic?: import("../forge/workflows/dynamic/entry.js").DynamicProgress | null; active?: boolean; stopPending?: boolean };
type BrowserEvent = { type: "preview" | "actions" | "project" | "close"; key?: string; objectId?: string; rootId?: string; ref?: string };

let currentRelease: (() => void) | undefined;
export function disposeWorkflowStatus(): void { currentRelease?.(); }

function clean(value: unknown, fallback = "unknown"): string {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  return stripVTControlCharacters(String(value)).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim() || fallback;
}
function objectiveOf(prepared: PreparedWorkflow): string {
  const raw = prepared.proposal.objective;
  if (!prepared.proposal.adapterId?.startsWith("dynamic.")) return clean(raw, clean(prepared.objectId));
  try { return clean(JSON.parse(raw)?.objective, clean(prepared.objectId)); }
  catch { return clean(prepared.objectId); } // Never use a serialized program as its title.
}

function rowTitle(object: string, objective: string) {
  const id = clean(object);
  return { title: objective === id ? id : `${objective} · ${id}`,
    tuiTitle: objective === id ? id : `${truncateToWidth(objective, 28)} · ${id}` };
}

function latestByObject(states: readonly WorkflowState[], session: string): WorkflowState[] {
  const latest = new Map<string, WorkflowState>();
  for (const state of states) {
    if (state.session !== session || typeof state.object !== "string" || !state.object.trim()) continue;
    const previous = latest.get(state.object);
    if (!previous || state.generation > previous.generation ||
      (state.generation === previous.generation && (state.revision ?? 0) >= (previous.revision ?? 0))) latest.set(state.object, state);
  }
  return [...latest.values()];
}

function stopUnverified(state: WorkflowState, view?: WorkflowInspectProjection, dynamic?: DynamicSummary): boolean {
  return Boolean(dynamic?.stopPending || dynamic?.dynamic?.waiting === "verification" || state.swarm?.ownedChildren?.length || state.swarm?.tasks?.some(task => task.state === "unknown" || task.attempts?.at(-1)?.status === "unknown") ||
    view?.reasons.some(reason => /worker state unknown|requires reconciliation|not yet confirmed stopped/i.test(reason)));
}
function statusFor(state: WorkflowState, view?: WorkflowInspectProjection, dynamic?: DynamicSummary): string {
  if (state.stopped || state.swarm?.state === "stopped" || view?.stop === "stopped" || dynamic?.status === "cancelled") return stopUnverified(state, view, dynamic)
    ? t("Cancelled dispatch · stop unverified", "派发已取消 · 停止待核实") : t("Cancelled", "已取消");
  if (state.swarm?.state === "closed" || dynamic?.status === "completed") return t("Execution closed", "执行已关闭");
  if (state.paused || view?.dispatch === "paused") return t("Dispatch paused", "派发已暂停");
  if (dynamic?.dynamic?.waiting === "verification") return `${t("Blocked", "受阻")} · ${clean(dynamic.dynamic.reason, t("verify original checkpoint", "核实原检查点"))}`;
  if (dynamic?.status === "blocked" || view?.dispatch === "blocked") return t("Blocked", "受阻");

  if (dynamic?.active) return dynamic.dynamic?.waiting
    ? `${t("Running", "运行中")} · ${t("Waiting", "等待")} ${clean(dynamic.dynamic.waiting)}` : t("Running", "运行中");
  if ((view?.tasks?.running ?? 0) > 0 || dynamic?.status === "running") return t("Running", "运行中");
  if (dynamic?.dynamic?.waiting) return `${t("Waiting", "等待")} · ${clean(dynamic.dynamic.waiting)}`;
  if ((view?.tasks?.pendingVerification ?? 0) > 0) return t("Pending verification", "待核验");
  if (state.plan && !state.executionAuthorization) return executionPhase(state);
  if (state.swarm?.tasks?.some(task => task.state === "reported")) return t("Pending verification", "待核验");
  if (state.swarm?.tasks?.filter(countedTask).some(task => task.state === "failed" || task.state === "unknown")) return t("Blocked", "受阻");

  if (state.executionAuthorization) return t("Ready", "已准备");
  if (state.plan || state.swarm || state.composite) return t("Prepared", "已准备");
  return t("History", "历史");
}

function stateDetails(state: WorkflowState, view?: WorkflowInspectProjection, dynamic?: DynamicSummary): string[] {
  const lines = [
    `${t("Object", "工作流对象")}: ${clean(state.object)}`,
    `${t("Run", "运行")}: ${clean(state.rootId ?? state.swarm?.runId, "—")}`,
    `${t("Status", "状态")}: ${statusFor(state, view, dynamic)}`,
    `${t("Type", "类型")}: ${dynamic ? "Dynamic" : state.mode === "crew" ? "Crew" : state.mode === "swarm" ? "Swarm" : "Plan / solo"}`,
  ];
  if (dynamic?.dynamic) {
    const d = dynamic.dynamic;
    lines.push(`${t("Progress", "进度")}: ${clean(d.accepted, "?")} ${t("accepted", "已验收")} / ${clean(d.expanded, "?")} ${t("expanded", "已展开")}`);
    lines.push(`${t("Artifacts", "成果")}: ${clean(d.artifacts, "?")}`);
    if (d.stage) lines.push(`${t("Current", "当前")}: ${clean(d.stage)}`);
    if (d.waiting) lines.push(`${t("Waiting reason", "等待原因")}: ${clean(d.waiting)}`);
  } else if (view) {
    const accepted = view.progress.accepted;
    const total = view.progress.total;
    if (accepted !== null) lines.push(`${t("Progress", "进度")}: ${accepted} ${t("accepted", "已验收")}${total === null ? ` · ${t("total unknown", "总量未知")}` : ` / ${total}`}`);
    else lines.push(`${t("Progress", "进度")}: ${t("not available", "暂无")}`);
    if (view.progress.currentTask) lines.push(`${t("Current", "当前")}: ${clean(view.progress.currentTask)}`);
    if (view.dispatch) lines.push(`${t("Dispatch", "派发")}: ${clean(view.dispatch)}`);
    for (const reason of view.reasons) lines.push(`${t("Record", "记录")}: ${clean(reason)}`);
  } else if (state.swarm) {
    const tasks = state.swarm.tasks.filter(countedTask);
    const accepted = tasks.filter(row => row.state === "accepted").length;
    lines.push(`${t("Progress", "进度")}: ${accepted} ${t("accepted", "已验收")} / ${tasks.length}`);
    const current = tasks.find(row => row.state === "running" || row.state === "reserved" || row.state === "reported");
    if (current) lines.push(`${t("Current", "当前")}: ${clean(current.description, clean(current.id))} · ${clean(current.state)}`);
    const waiting = tasks.find(row => row.waitReason || row.state === "reported" || row.state === "unknown");
    if (waiting) lines.push(`${t("Waiting reason", "等待原因")}: ${clean(waiting.waitReason, clean(waiting.state))}`);
  } else lines.push(`${t("Progress", "进度")}: ${t("not available", "暂无")}`);
  if (!dynamic && state.swarm) {
    for (const task of state.swarm.tasks.filter(countedTask)) {
      const wave = state.mode === "crew" && state.wave?.[task.id] !== undefined ? ` · ${t("Wave", "波次")} ${state.wave[task.id]}` : "";
      const deps = task.dependencies.length ? ` · ${t("Dependencies", "依赖")}: ${task.dependencies.map(id => clean(id)).join(", ")}` : "";
      lines.push(`${t("Task", "任务")} ${clean(task.id)} · ${clean(task.description)} · ${clean(task.state)}${wave}${deps}`);
      if (task.waitReason) lines.push(`${t("Waiting reason", "等待原因")}: ${clean(task.waitReason)}`);
      const attempt = task.attempts.at(-1);
      if (attempt?.report) lines.push(`${t("Receipt", "回执")}: ${clean(attempt.report)}`);
    }
  }
  lines.push(`${t("Generation", "代次")}: ${clean(state.generation)}`);
  if (dynamic?.nextAction) lines.push(`${t("Next action", "后续动作")}: ${clean(dynamic.nextAction)}`);
  else if (view?.nextAction) lines.push(`${t("Next action", "后续动作")}: ${clean(view.nextAction)}`);
  return lines;
}

/** Read-only state projection. DynamicHost.details is intentionally excluded because it can renew local waits. */
export function projectWorkflowStatus(
  kind: Kind,
  session: string,
  states: readonly WorkflowState[],
  preparations: readonly PreparedWorkflow[] = [],
  service?: WorkflowLaunchService,
  host?: DynamicHost,
  stopPending?: (rootId: string) => boolean,
  scopeStatus?: WorkflowRegistry["scopeStatus"],
): StatusData {
  const latest = latestByObject(states, session);
  const dynamicByRoot = dynamicRoots(latest, session);
  const dynamicStates = [...dynamicByRoot.values()];
  const dynamicChildren = new Set(dynamicStates.map(state => state.rootId).filter((id): id is string => Boolean(id)));
  const topObjects = new Map<string, string>();
  for (const state of latest) {
    const record = state.composite?.record;
    if (record?.sessionId === session && record.rootId === state.rootId && record.objectId === state.object && state.rootId) {
      topObjects.set(state.rootId, state.object);
    }
  }

  const selectedStates = kind === "dynamic" ? dynamicStates : latest.filter(state => {
    if (kind === "goal") return Boolean(state.goal);
    if (kind === "plan") return Boolean(state.plan);
    if (state.mode !== kind) return false;
    const record = state.composite?.record;
    if (record?.proposal.adapterId?.startsWith("dynamic.")) return false;
    if (state.rootId && dynamicChildren.has(state.rootId)) return false;
    if (state.rootId && topObjects.has(state.rootId) && topObjects.get(state.rootId) !== state.object) return false;
    return true;
  });
  const dynamicViews = new Map<string, DynamicSummary>();
  if (kind === "dynamic" && service) {
    // details() renews local Dynamic waits; the browser only needs validated inspection and progress.
    const readOnlyHost = host ? { ...host, details: undefined } as DynamicHost : undefined;
    for (const view of inspectDynamic(service, session, dynamicStates, readOnlyHost)) {
      const state = dynamicStates.find(item => item.object === view.objectId);
      const progress = view.dynamic;
      dynamicViews.set(view.objectId, { ...view, active: Boolean(progress && progress.waiting !== "verification" && state?.executionAuthorization && !state.paused && !state.stopped) });
    }
  } else if (kind === "dynamic") {
    for (const state of dynamicStates) {
      const progress = host?.progress?.(session, state.rootId!);
      dynamicViews.set(state.object, { status: state.stopped ? "cancelled" : state.paused ? "blocked" : state.swarm?.state === "closed" ? "completed" : "running",
        active: Boolean(progress && progress.waiting !== "verification" && !state.paused && !state.stopped),
        nextAction: state.stopped ? t("verify original stop", "核实原运行已停止") : t("continue through existing workflow control", "通过现有工作流控制继续"), dynamic: progress ?? null });
    }
  }
  const stateRows = selectedStates.map(state => {
    const dynamic = kind === "dynamic" ? dynamicViews.get(state.object) : undefined;
    if (dynamic && (state.stopped || state.swarm?.state === "stopped") && state.rootId) {
      // Dynamic workers live in the root checkpoint, not the outer Swarm task list.
      try { dynamic.stopPending = stopPending?.(state.rootId) ?? true; }
      catch { dynamic.stopPending = true; }
    }
    const plan = state.plan ? parsePlanLoose(state.plan) : undefined;
    const objective = kind === "goal" ? clean(state.goal?.description, state.object) : kind === "plan" ? clean(plan?.goal, state.object) : state.composite?.record ? objectiveOf(state.composite.record) : clean(state.swarm?.objective, clean(state.object));
    let view: WorkflowInspectProjection | undefined;
    if ((kind === "crew" || kind === "swarm") && service) try { view = workflowBackend(service, session).inspect(state.object); } catch { /* Damaged peers stay visible as fallback rows. */ }
    const status = statusFor(state, view, dynamic);
    const progress = dynamic?.dynamic
      ? `${dynamic.dynamic.accepted} ${t("accepted", "已验收")} / ${dynamic.dynamic.expanded} ${t("expanded", "已展开")}`
      : view?.progress.accepted !== null && view?.progress.accepted !== undefined
        ? `${view.progress.accepted} ${t("accepted", "已验收")}${view.progress.total === null ? ` · ${t("total unknown", "总量未知")}` : ` / ${view.progress.total}`}`
        : state.swarm ? `${state.swarm.tasks.filter(row => row.state === "accepted").length} ${t("accepted", "已验收")} / ${state.swarm.tasks.filter(countedTask).length}`
        : dynamic ? t("progress unavailable", "进度暂无") : t("progress unavailable", "进度暂无");
    const current = dynamic?.dynamic?.stage ?? view?.progress.currentTask;
    const phase = executionPhase(state);
    const stopped = phase === "stopped" || view?.stop === "stopped" || dynamic?.status === "cancelled";
    const executionEnded = stopped || phase === "closed" || dynamic?.status === "completed";
    const agreement = [
      `${t("Run revision / generation", "运行版本／代次")}: ${clean(state.revision)} / ${state.generation}`,
      ...(state.mappedPlans ?? []).map(plan => {
        const current = latest.find(row => row.object === plan.objectId);
        let version = t("unverified", "待核实");
        if (current?.plan) try {
          const digest = approvalDigest(current);
          version = `${clean(current.revision)} · ${digest.slice(0, 12)}`;
          if (digest !== plan.digest || current.revision !== plan.revision) version += ` · ${t("changed", "已变化")}`;
        } catch { /* A damaged document cannot erase the run's original scope. */ }
        return `Plan ${clean(plan.objectId)} · ${t("Bound revision", "运行绑定版本")} ${plan.revision} · ${clean(plan.digest).slice(0, 12)} · ${t("Current session revision", "会话当前版本")} ${version} · ${plan.links.map(link => `${clean(link.task)} ↔ #${link.entry}`).join(", ")}`;
      }),
      ...(state.workRecord?.sources ?? []).map(source => `${t("Document", "文档")} ${clean(source.id)} · ${clean(source.revision)}`),
      ...(state.workRecord?.stopPoint ? [`${t("Stop point", "停点")}: ${clean(state.workRecord.stopPoint)}`] : []),
      ...(state.workRecord?.tentative ?? []).map(text => `${t("Tentative · not dispatched", "暂定 · 未派发")}: ${clean(text)}`),
      ...(state.swarm?.tasks ?? []).flatMap(task => task.intervention ? [
        `${t("In-flight change", "在途变更")} ${clean(task.id)} · ${clean(task.intervention.action)} · ${clean(task.intervention.delivery)} · ${clean(task.intervention.reason)} · ${task.intervention.stopped ? t("Stopped", "已停工") : t("Stop unverified", "停工待核实")}`,
      ] : []),
      ...(state.arrangement?.history ?? []).map(change => `${t("Adjustment", "调整")} #${change.generation}: ${clean(change.reason)} +[${change.added.map(id => clean(id))}] −[${change.removed.map(id => clean(id))}]`),
    ];
    if (state.goal?.scope) {
      agreement.push(`Goal · ${t("Scope version", "监督范围版本")} ${state.goal.scope.version}`);
      for (const source of state.goal.scope.plans) agreement.push(`${clean(source.path)} · ${clean(source.stop)} · ${clean(source.digest).slice(0, 12)}`);
      if (!state.goal.completed && scopeStatus) try {
        const report = scopeStatus(state.goal);
        agreement.push(...report.progress.map(line => clean(line)), ...report.failures.map(reason => `${t("Goal gap", "目标缺口")}: ${clean(reason)}`));
      } catch { agreement.push(t("Goal scope unverified", "监督范围待核实")); }
    }
    const goal = state.goal, supervision = goal ? goalPresentation(state) : undefined;
    const goalStatus = supervision?.status;
    const goalWait = !!goalStatus && !["complete", "stopped", "active", "queued"].includes(goalStatus);
    const tasks = state.swarm?.tasks.filter(countedTask) ?? [];
    const waiting = stopped ? stopUnverified(state, view, dynamic) : goalWait || (!executionEnded && Boolean(
      state.paused || dynamic?.dynamic?.waiting || dynamic?.status === "blocked" || view?.dispatch === "blocked" ||
      view?.tasks?.pendingVerification || view?.tasks?.blocked || view?.tasks?.failed || state.swarm?.state === "reconciling" ||
      tasks.some(task => ["unknown", "failed", "reported"].includes(task.state) || task.state === "ready" && (task.waitReason || task.decision === "needs-decision" || task.decision === "unknown")) ||
      ["pending approval", "awaiting run authorization", "pending checks", "unknown"].includes(phase)));
    const active = !stopped && (goalStatus === "active" || (kind !== "goal" && !executionEnded && dynamic?.dynamic?.waiting !== "verification" && Boolean(
      dynamic?.active || dynamic?.status === "running" || view?.tasks?.running || phase === "executing" || tasks.some(task => task.state === "running"))));
    const relation = state.plan || state.swarm || state.rootId ? t("attached", "挂载") : t("standalone", "独立");
    const facets = [
      ...(state.plan && !plan ? [t("Plan document unverified", "Plan 文档待核实")] : []),
      ...(state.swarm && !dynamic ? executionFacts(state.swarm.tasks, state.swarm.state, t) : []),
      ...(!dynamic ? (["running", "reported", "failed", "unknown"] as const).flatMap(key => {
        const n = tasks.filter(task => task.state === key || key === "running" && task.state === "reserved").length;
        const label = { running: t("in flight", "在途"), reported: t("reported · pending review", "报告已返回 · 待验收"), failed: t("failed", "失败"), unknown: t("unverified", "待核实") }[key];
        return n ? [`${n} ${label}`] : [];
      }) : []),
      ...(plan ? [`Plan ${plan.status} · ${t("session snapshot; press p for current project original", "会话快照；按 p 查看当前项目原件")} · ${state.mode} · ${approvalDigest(state).slice(0, 10)} · ${plan.tasks.filter(task => task.done).length}/${plan.tasks.length}`] : []),
      ...(kind === "plan" || kind === "goal" ? [`${t("Execution", "执行")}: ${stopped ? status : phase}`] : []),
      ...(goal && supervision ? [`Goal ${goalStatus} · ${relation} · ${goal.turnsUsed}/${goal.maxTurns} ${t("turns", "轮")} · ${Number.isFinite(supervision.elapsed) ? Number(supervision.elapsed.toFixed(2)) : "?"}/${goal.maxMinutes} ${t("min", "分")}`,
        ...(!goal.completed && goal.completionFailures?.length && (goal.supervisionPaused || state.paused) ? [t("check failed", "检查失败")] : [])] : []),
    ];
    const summary = [...(kind === "plan" || kind === "goal" ? [] : [status, progress, current ? `${t("current", "当前")}: ${clean(current)}` : ""]), ...facets].filter(Boolean).join(" · ");
    return {
      key: `workflow:${state.object}`, objectId: state.object, rootId: state.rootId ?? state.swarm?.runId, kind, prepared: false,
      generation: state.generation, paused: state.paused, stopped, executionEnded,
      category: waiting ? "waiting" : active ? "running" : "other", waiting, active,
      ...rowTitle(state.object, objective),
      summary,
      details: [...(kind === "goal" || kind === "plan" ? [`${t("Object", "工作流对象")}: ${clean(state.object)} · ${state.mode} · ${(state as GoalViewState).sessionMode ?? "—"}`] : stateDetails(state, view, dynamic)),
        ...facets, ...(plan && kind === "plan" ? [t("Snapshot tasks only. Open Edit Plan progress for the current project file.", "下列任务仅属会话快照。请打开“编辑计划进度”查看当前项目原文。") ] : []), ...(plan ? plan.tasks.map(task => `${task.done ? "[x]" : "[ ]"} ${clean(task.text)}`) : []),
        ...agreement, ...(goal?.completionFailures ?? []).map(reason => clean(reason)), `${t("Objective", "目标")}: ${objective}`],
    } satisfies Row;
  });

  const drafts: Row[] = latest.flatMap(state => {
    const draft = state.projectDraft;
    if (!draft || draft.kind !== kind || kind === "goal" || kind === "plan" || state.rootId || state.swarm || state.stopped) return [];
    const summary = t("File draft · rebind required · not started", "文件草稿 · 待重绑 · 尚未启动");
    return [{ key: `draft:${state.object}`, objectId: state.object, kind, prepared: false, draft: true,
      paused: false, stopped: false, category: "waiting", waiting: true, active: false,
      ...rowTitle(state.object, clean(draft.title)), summary,
      details: [summary, `${t("Object", "工作流对象")}: ${clean(state.object)}`, ...draft.missing.map(item => clean(item))] }];
  });
  const started = new Set(stateRows.flatMap(row => row.rootId ? [`${row.objectId}\0${row.rootId}`] : []));
  const preparedRows = kind === "dynamic" || kind === "crew" || kind === "swarm"
    ? preparations.filter(p => p.sessionId === session && (kind === "dynamic"
      ? p.proposal.adapterId?.startsWith("dynamic.")
      : p.proposal.mode === kind && !p.proposal.adapterId?.startsWith("dynamic.")))
      .filter(p => !started.has(`${p.objectId}\0${p.rootId}`))
      .map(p => ({
        key: `prepared:${p.ref}`, objectId: p.objectId, rootId: p.rootId, ref: p.ref, kind, prepared: true,
        paused: false, stopped: false, category: "other", waiting: false, active: false,
        ...rowTitle(p.objectId, objectiveOf(p)),
        summary: `${t("pending preview", "待预览")} · ${p.proposal.adapterId?.startsWith("dynamic.") ? "Dynamic" : p.proposal.mode} · ${p.proposal.tasks.length} ${t("tasks", "项任务")} · ${t("not started", "尚未启动")}`,
        details: [
          `${t("Preparation", "准备记录")}: ${clean(p.ref)}`,
          `${t("Object", "工作流对象")}: ${clean(p.objectId)}`,
          `${t("Run", "运行")}: ${clean(p.rootId)}`,
          `${t("Status", "状态")}: ${t("Pending preview; not started", "待预览；尚未启动")}`,
          `${t("Mode", "模式")}: ${p.proposal.adapterId?.startsWith("dynamic.") ? "Dynamic" : clean(p.proposal.mode)}`,
          `${t("Objective", "目标")}: ${objectiveOf(p)}`,
          `${t("Tasks", "任务")}: ${p.proposal.tasks.length}`,
          `${t("Budget", "预算")}: ${clean(p.proposal.seats, "?")} ${t("seats", "席位")}${p.proposal.maxMinutes ? ` · ${p.proposal.maxMinutes} min` : ""}${p.proposal.maxTurns ? ` · ${p.proposal.maxTurns} turns` : ""}`,
        ],
      } satisfies Row)) : [];
  const rows = [...stateRows, ...drafts, ...preparedRows].sort((a, b) => Number(a.prepared) - Number(b.prepared) || Number(b.waiting) - Number(a.waiting) || Number(b.active) - Number(a.active) || a.title.localeCompare(b.title));
  const running = stateRows.filter(row => row.active).length;
  const waiting = stateRows.filter(row => row.waiting).length + drafts.length;
  return { kind, rows, counts: { running, waiting, history: stateRows.length } };
}

function examples(kind: Kind): string[] {
  if (kind === "plan") return [t("Example: /plan review the loader", "示例：/plan 检查资源加载")];
  if (kind === "goal") return [t("Example: /goal audit in 3 turns", "示例：/goal 用 3 轮检查资源加载")];
  const prefix = `/${kind}`;
  return [t(`Example: ${prefix} inspect the resource loader`, `示例：${prefix} 检查资源加载`)];
}

function headline(data: StatusData): string {
  const label = data.kind === "dynamic" ? "Dynamic" : data.kind[0].toUpperCase() + data.kind.slice(1);
  if (data.error) return `${label} · ${data.error}`;
  const empty = data.rows.length === 0 ? ` · ${t("No active runs", "暂无运行")}` : "";
  return `${label} · ${t("running", "运行中")} ${data.counts.running} · ${t("waiting", "等待")} ${data.counts.waiting} · ${t("session history", "会话记录")} ${data.counts.history}${empty}`;
}

class WorkflowStatusBrowser {
  private focusKey?: string;
  private detailKey?: string;
  private offset = 0;
  private pageSize = 1;
  private rows: Row[];
  private data: StatusData;
  constructor(private readonly tui: TUI, initial: StatusData,
    private readonly accent: (value: string) => string, private readonly done: (event: BrowserEvent) => void, focus?: string) {
    this.data = initial;
    this.rows = initial.rows;
    this.focusKey = this.rows.find(row => row.key === focus)?.key ?? this.rows[0]?.key;
  }
  invalidate() {}
  update(data: StatusData): void {
    this.data = data;
    this.rows = data.rows;
    if (!this.focusKey || !this.rows.some(row => row.key === this.focusKey)) this.focusKey = this.rows[0]?.key;
    if (this.detailKey && !this.rows.some(row => row.key === this.detailKey)) { this.detailKey = undefined; this.offset = 0; }
    this.tui.requestRender();
  }
  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      if (this.detailKey) { this.detailKey = undefined; this.offset = 0; this.tui.requestRender(); }
      else this.done({ type: "close" });
      return;
    }
    if (matchesKey(data, "p")) { this.done({ type: "project", key: this.focusKey }); return; }
    if (this.detailKey) {
      if (matchesKey(data, "up") || matchesKey(data, "k")) this.offset = Math.max(0, this.offset - 1);
      else if (matchesKey(data, "down") || matchesKey(data, "j")) this.offset++;
      else if (matchesKey(data, "pageup")) this.offset = Math.max(0, this.offset - this.pageSize);
      else if (matchesKey(data, "pagedown")) this.offset += this.pageSize;
      else if (matchesKey(data, "enter")) {
        const row = this.rows.find(item => item.key === this.detailKey);
        if (row) this.done({ type: "actions", key: row.key, objectId: row.objectId, rootId: row.rootId, ref: row.ref });
      }
      this.tui.requestRender();
      return;
    }
    const current = Math.max(0, this.rows.findIndex(row => row.key === this.focusKey));
    if (matchesKey(data, "up") || matchesKey(data, "k")) this.focusKey = this.rows[Math.max(0, current - 1)]?.key;
    else if (matchesKey(data, "down") || matchesKey(data, "j")) this.focusKey = this.rows[Math.min(this.rows.length - 1, current + 1)]?.key;
    else if (matchesKey(data, "pageUp")) this.focusKey = this.rows[Math.max(0, current - this.pageSize)]?.key;
    else if (matchesKey(data, "pageDown")) this.focusKey = this.rows[Math.min(this.rows.length - 1, current + this.pageSize)]?.key;
    else if (matchesKey(data, "enter")) {
      const row = this.rows.find(item => item.key === this.focusKey) ?? this.rows[current];
      if (row?.prepared) this.done({ type: "preview", key: row.key, objectId: row.objectId, rootId: row.rootId, ref: row.ref });
      else if (row) { this.detailKey = row.key; this.offset = 0; }
    }
    this.tui.requestRender();
  }
  render(width: number): string[] {
    if (width < 1) return [];
    const dataTitle = headline(this.data);
    const row = this.detailKey ? this.rows.find(item => item.key === this.detailKey) : undefined;
    const headerText = row ? `${t("Workflow details", "工作流详情")} · ${row.tuiTitle ?? row.title}` : dataTitle;
    const rows = this.rows.map(item => `${item.key === this.focusKey ? "> " : "  "}${item.tuiTitle ?? item.title} · ${item.summary}`);
    const help = row
      ? t("↑↓/j/k scroll · Enter actions · Esc back", "↑↓/j/k 滚动 · Enter 操作 · Esc 返回")
      : t("↑↓/j/k select · Enter details / preview · p project data · Esc close", "↑↓/j/k 选择 · Enter 详情／预览 · p 项目资料 · Esc 关闭");
    const { header, footer, height } = workflowFrame(headerText, help, this.tui.terminal.rows, width, this.accent);
    this.pageSize = height;
    let body: string[];
    if (row) {
      const lines = row.details.flatMap(line => wrapTextWithAnsi(line, width));
      // Other host widgets can clip the bottom of the dock after layout.
      // Keep the last detail line reachable even when the visible viewport is shorter.
      const max = Math.max(0, lines.length - 1);
      this.offset = Math.min(this.offset, max);
      body = lines.slice(this.offset, this.offset + height);
    } else if (rows.length) {
      const wrapped = rows.map(line => wrapTextWithAnsi(line, width));
      const selected = Math.max(0, this.rows.findIndex(item => item.key === this.focusKey));
      const before = wrapped.slice(0, selected).reduce((total, item) => total + item.length, 0);
      const all = wrapped.flat();
      const start = Math.max(0, Math.min(before, all.length - height));
      body = all.slice(start, start + height);
    } else body = this.data.error ? [] : examples(this.data.kind).flatMap(line => wrapTextWithAnsi(line, width)).slice(0, height);
    return [...header, ...body, ...footer];
  }
}

function plainLines(data: StatusData, row?: Row): string[] {
  return row
    ? [`${t("Workflow details", "工作流详情")} · ${row.title}${data.error ? ` · ${data.error}` : ""}`, ...row.details]
    : [headline(data), ...data.rows.map(item => `${item.title} · ${item.summary}`), ...(data.rows.length || data.error ? [] : examples(data.kind))];
}

function controlOptions(row: Row): Array<{ label: string; action: "pause-dispatch" | "resume-dispatch" | "cancel" }> {
  if (row.draft || row.kind === "plan" || row.kind === "goal" || row.stopped || row.executionEnded) return [];
  return [
    ...(row.paused ? [{ label: t("Resume dispatch", "恢复派发"), action: "resume-dispatch" as const }]
      : [{ label: t("Pause dispatch", "暂停派发"), action: "pause-dispatch" as const }]),
    { label: t("Cancel workflow", "取消工作流"), action: "cancel" },
  ];
}

export async function showWorkflowStatus(
  ctx: ExtensionContext,
  kind: Kind,
  workflows: WorkflowRegistry,
  actions: {
    alive: () => boolean;
    preview: (ref: string) => Promise<void>;
    control: (action: "pause-dispatch" | "resume-dispatch" | "cancel", objectId: string) => Promise<void>;
    project: () => Promise<void>;
    runLimit?: (root: string) => Promise<void>;
    planProgress?: (object: string) => Promise<void>;
    workers?: () => ReadonlyArray<import("../forge/workflows/work-context.js").WorkerView>;
    workerSeatHeld?: (id: string, kind: "crew" | "swarm") => boolean;
    stopWorker?: (id: string) => Promise<boolean>;
  },
): Promise<void> {
  if (ctx.hasUI !== true || !ctx.ui || !actions.alive()) return;
  disposeWorkflowStatus();
  const cwd = ctx.cwd;
  const session = ctx.sessionManager.getSessionId();
  if (!session) return;
  const controller = new AbortController();
  let mounted = true;
  let component: WorkflowStatusBrowser | undefined;
  let releaseCustom: (() => void) | undefined;
  let rpcRowKey: string | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const valid = () => {
    try {
      return mounted && currentRelease === release && actions.alive() && ctx.cwd === cwd && ctx.sessionManager.getSessionId() === session
        && (typeof ctx.isProjectTrusted !== "function" || currentTrust(ctx));
    } catch { return false; }
  };
  const release = () => {
    if (!mounted) return;
    mounted = false;
    if (currentRelease === release) currentRelease = undefined;
    controller.abort();
    if (timer) clearInterval(timer);
    try { releaseCustom?.(); } catch { /* The host may already have closed the panel. */ }
    try { ctx.ui.setWidget(WIDGET, undefined, widgetOptions); } catch { /* Display is optional. */ }
  };
  currentRelease = release;
  if (!valid()) { release(); return; }
  const read = (): StatusData => {
    let data: StatusData = { kind, rows: [], counts: { running: 0, waiting: 0, history: 0 } };
    try {
      const serviceValue = workflows.getLaunchService();
      const service = serviceValue instanceof WorkflowLaunchService ? serviceValue : undefined;
      const preparations = service?.inspectorPreparations(session) ?? [];
      const snapshot = workflows.snapshotView ? workflows.snapshotView(session) : { states: workflows.snapshot(session), errors: [] };
      const states = snapshot.states;
      let incomplete = snapshot.errors.length > 0;
      const historyUnavailable = snapshot.errors.includes("Workflow history unavailable: ledger is not open");
      let queue: ReturnType<NonNullable<WorkflowRegistry["goalDecision"]>>["queue"] = [];
      if (states.some(s => s.goal)) try { queue = workflows.goalDecision?.(session).queue ?? []; } catch { incomplete = true; }
      const projected = goalViewStates(states, workflows.getMode?.(session).mode, () => queue);
      data = projectWorkflowStatus(kind, session, projected, preparations, service, workflows.getDynamicHost(), root => {
        const { control } = workflows.dynamicStore<{ control: RootControl }>(session).read(root).state;
        return control.flights.length > 0;
      }, workflows.scopeStatus);
      if (incomplete) data.error = historyUnavailable ? t("Workflow history unavailable · ledger not open", "工作流历史不可用 · 账本未打开")
        : t("Some records unavailable · data incomplete", "部分记录不可用 · 数据不完整");
    } catch {
      data.error = t("Workflow history unavailable · Refresh failed", "工作流历史不可用 · 刷新失败");
    }
    if (kind === "crew" || kind === "swarm") {
      let workers: ReturnType<NonNullable<typeof actions.workers>> = [];
      try { workers = actions.workers?.() ?? []; }
      catch { data.error = [data.error, t("Worker facts unavailable", "子代理事实不可用")].filter(Boolean).join(" · "); }
      for (const worker of workers) {
        const association = worker.cooperation as (AgentRecord["cooperation"] & { sessionId?: string });
        if (association?.sessionId !== session || association.method !== kind) continue;
        const active = worker.status === "running" || worker.status === "queued";
        let seat: boolean | undefined;
        if (worker.status === "stopped") try { seat = actions.workerSeatHeld?.(worker.id, kind); } catch { /* Seat status is independent of the receipt. */ }
        const status = worker.status === "unknown" ? `${t("unverified", "待核实")} (${t("last known", "最后记录")}: ${clean(worker.lastKnown)})`
          : worker.status === "stopped" ? `${t("Stop requested", "已请求停止")} · ${seat === true ? t("seat held", "仍占席位") : seat === false ? t("seat released · stop unverified", "席位已释放 · 停工待核实") : t("seat and stop unverified", "席位及停工待核实")}` : clean(worker.status);
        const summary = `${status} · ${t("total unknown", "总量未知")} · ${t("not automatically accepted", "未自动验收")}`;
        data.rows.push({ key: `worker:${worker.id}`, objectId: association.workId, workerId: worker.id, kind,
          prepared: false, paused: false, stopped: worker.status === "stopped", active, waiting: false,
          category: active ? "running" : "other", title: `${clean(worker.description)} · ${clean(worker.id)}`,
          summary, details: [`${t("Work", "工作")}: ${clean(association.workId)}`, `${t("Worker", "子代理")}: ${clean(worker.id)}`,
            `${t("Status", "状态")}: ${status}`, summary,
            ...("type" in worker && worker.type ? [`${t("Role", "角色")}: ${clean(worker.type)}`] : []),
            ...(worker.status !== "stopped" && "startedAt" in worker && typeof worker.startedAt === "number" && "completedAt" in worker && typeof worker.completedAt === "number" ? [`${t("Elapsed", "耗时")}: ${(worker.completedAt - worker.startedAt) / 1000} s`] : []),
            ...(worker.outcome ? [`${t("Outcome", "执行结果")}: ${clean(worker.outcome)}`] : []),
            ...(worker.error ? [`${t("Error", "错误")}: ${clean(worker.error)}`] : []),
            ...(worker.result ? [`${t("Receipt", "回执")}: ${clean(worker.result)}`] : [])] });
        if (active) data.counts.running++;
      }
    }
    return data;
  };
  let latest: StatusData = { kind, rows: [], counts: { running: 0, waiting: 0, history: 0 } };
  const refresh = () => {
    try { latest = read(); }
    catch { latest = { ...latest, error: t("Refresh failed · previous data may be stale", "刷新失败 · 先前数据可能过期") }; }
  };
  let lastRpc = "";
  const paintRpc = () => {
    if (!valid()) return;
    const selected = rpcRowKey ? latest.rows.find(row => row.key === rpcRowKey) : undefined;
    const lines = plainLines(latest, selected);
    const serialized = JSON.stringify(lines);
    if (serialized === lastRpc) return;
    try { ctx.ui.setWidget(WIDGET, lines, widgetOptions); lastRpc = serialized; } catch { /* Optional RPC text output. */ }
  };
  const stopTimer = () => { if (timer) clearInterval(timer); timer = undefined; };
  const startTimer = () => {
    if (timer) return;
    timer = setInterval(() => {
      if (!valid()) { release(); return; }
      refresh();
      if (component) component.update(latest);
      else if (ctx.mode === "rpc") paintRpc();
    }, 1000);
    timer.unref?.();
  };
  const choose = async (title: string, options: string[]): Promise<string | undefined> => {
    if (!valid() || typeof ctx.ui.select !== "function") return undefined;
    try { return await ctx.ui.select(title, options, { signal: controller.signal }); } catch { return undefined; }
  };
  const runPreview = async (row: Row) => {
    if (!row.ref || !valid()) return;
    try { await actions.preview(row.ref); } catch { try { ctx.ui.notify(t("Could not open workflow preview", "无法打开工作流预览"), "warning"); } catch { /* Optional feedback. */ } }
  };
  const runProject = async () => {
    if (!valid()) return;
    try { await actions.project(); } catch { try { ctx.ui.notify(t("Could not open project information", "无法打开项目资料"), "warning"); } catch { /* Optional feedback. */ } }
  };
  const runControl = async (row: Row) => {
    const options = controlOptions(row);
    if (!options.length || !valid()) return;
    const selected = await choose(t("Run control", "运行控制"), options.map(option => option.label));
    const action = options.find(option => option.label === selected)?.action;
    if (!action || !valid()) return;
    // The control callback owns any existing confirmation and is addressed by top-level object id.
    try {
      const current = read().rows.find(item => item.key === row.key && item.objectId === row.objectId && item.rootId === row.rootId);
      if (!current || current.generation !== row.generation || !controlOptions(current).some(option => option.action === action)) {
        ctx.ui.notify(t("Run changed. Select the current run again.", "运行已变化，请重新选择当前运行。"), "warning");
        return;
      }
      await actions.control(action, row.objectId);
    }
    catch { try { ctx.ui.notify(t("Workflow control was not applied", "工作流控制未应用"), "warning"); } catch { /* Optional feedback. */ } }
  };
  const runRowActions = async (row: Row) => {
    const title = `${t("Workflow details", "工作流详情")} · ${row.title}`;
    const detailTitle = ctx.mode === "rpc" ? [title, ...row.details].join("\n") : title;
    if (row.workerId) {
      const stop = t("Stop worker", "停止子代理"), back = t("Back", "返回");
      const selected = await choose(detailTitle, [...(row.active && actions.stopWorker ? [stop] : []), back]);
      if (selected === stop && valid()) {
        const current = read().rows.find(item => item.key === row.key && item.workerId === row.workerId);
        if (!current?.active) { ctx.ui.notify(t("Worker changed; reopen its details.", "子代理状态已变化，请重新打开详情。"), "warning"); return; }
        const confirm = t("Confirm stop", "确认停止");
        if (await choose(t("Stop this worker?", "停止此子代理？"), [back, confirm]) !== confirm || !valid()) return;
        const stopped = await actions.stopWorker!(row.workerId);
        ctx.ui.notify(stopped ? t("Stop requested; verify the worker has stopped.", "已请求停止；请核实子代理已停工。") : t("Worker was not stopped.", "子代理未停止。"), stopped ? "info" : "warning");
      }
      return;
    }
    if (row.prepared) {
      const choices = [t("Open preview", "打开预览"), t("Back", "返回")];
      if (await choose(detailTitle, choices) === choices[0]) await runPreview(row);
      return;
    }
    const controlLabel = t("Run control", "运行控制");
    const projectLabel = t("Project information", "项目资料");
    const backLabel = t("Back", "返回");
    const progressLabel = t("Edit Plan progress", "编辑计划进度");
    const limitLabel = t("Adjust run concurrency", "调整本次并发");
    const options = [...(row.kind === "plan" && actions.planProgress ? [progressLabel] : []), ...(controlOptions(row).length ? [controlLabel] : []), ...(row.rootId && actions.runLimit && controlOptions(row).length ? [limitLabel] : []), projectLabel, backLabel];
    const selected = await choose(detailTitle, options);
    if (selected === progressLabel && valid()) { try { await actions.planProgress?.(row.objectId); } catch (error) { if (valid()) ctx.ui.notify(String(error), "error"); } }
    else if (selected === controlLabel) await runControl(row);
    else if (selected === limitLabel && row.rootId && options.includes(limitLabel) && valid()) {
      try {
        const live = read().rows.find(item => item.key === row.key && item.rootId === row.rootId);
        if (!live || live.generation !== row.generation || !controlOptions(live).length) {
          ctx.ui.notify(t("Run changed. Select the current run again.", "运行已变化，请重新选择当前运行。"), "warning");
          return;
        }
        await actions.runLimit?.(row.rootId);
      } catch (error) { if (valid()) ctx.ui.notify(clean(String(error)), "error"); }
    }
    else if (selected === projectLabel) await runProject();
  };
  const runRpc = async () => {
    startTimer();
    while (valid()) {
      const displayedRows = [...latest.rows];
      rpcRowKey = undefined;
      const emptyTitle = displayedRows.length ? headline(latest) : `${headline(latest)} · ${examples(kind)[0]}`;
      paintRpc();
      const options = displayedRows.map((row, index) => `${index + 1}. ${row.title} · ${row.summary}`);
      const projectLabel = t("Project information", "项目资料");
      const closeLabel = t("Close status", "关闭状态");
      const selected = await choose(emptyTitle, [...options, projectLabel, closeLabel]);
      if (!selected || selected === closeLabel || !valid()) break;
      if (selected === projectLabel) { await runProject(); continue; }
      const index = options.indexOf(selected);
      const shownRow = index >= 0 ? displayedRows[index] : undefined;
      if (!shownRow) continue;
      let currentRow: Row | undefined;
      try {
        const currentData = read();
        currentRow = currentData.rows.find(row => row.key === shownRow.key && row.objectId === shownRow.objectId && row.rootId === shownRow.rootId && row.ref === shownRow.ref);
        latest = currentData;
      } catch { currentRow = undefined; }
      if (!currentRow) continue;
      rpcRowKey = currentRow.key;
      paintRpc();
      await runRowActions(currentRow);
      rpcRowKey = undefined;
    }
  };
  const runTui = async () => {
    let focus: string | undefined;
    while (valid()) {
      startTimer();
      const event = await ctx.ui.custom<BrowserEvent>((tui, theme, _keybindings, done) => {
        const browser = new WorkflowStatusBrowser(tui, latest, value => theme.fg("accent", value), done, focus);
        component = browser;
        releaseCustom = () => done({ type: "close" });
        return browser;
      });
      component = undefined;
      releaseCustom = undefined;
      stopTimer();
      if (!event || event.type === "close" || !valid()) break;
      focus = event.key;
      if (event.type === "project") { await runProject(); continue; }
      const row = latest.rows.find(item => item.key === event.key && item.objectId === event.objectId && item.rootId === event.rootId && item.ref === event.ref);
      if (!row) continue;
      if (event.type === "preview") await runPreview(row);
      else await runRowActions(row);
    }
  };
  try {
    refresh();
    if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
      try { await runTui(); }
      catch { component = undefined; releaseCustom = undefined; await runRpc(); }
    } else if (typeof ctx.ui.select === "function") await runRpc();
  } catch { /* Optional UI must not affect workflows or their state. */ }
  finally { release(); }
}
