import { countedTask, executionFacts } from "./execution-facts.js";
import { fit, goalPresentation, type GoalViewState } from "./goal-dashboard.js";
import { executionAuthorized } from "./index.js";
import { parsePlanLoose } from "./plan-file.js";
import type { SwarmTask } from "./swarm-scheduler.js";

/** Optional presentation facts only. Never infer recovery from a failure or display free-form diagnostics. */
export type WidgetState = GoalViewState & {
  dynamic?: import("./dynamic/entry.js").DynamicProgress | null;
  repair?: {
    status: "analyzing" | "continued" | "blocked";
    predecessor?: string;
    reused?: number;
    action?: "approve" | "review" | "resume";
  };
};

type Translate = (en: string, zh: string) => string;
type Row = { text: string; priority: number; ticking?: boolean };
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : "?";
const minutes = (n: number) => Number.isFinite(n) && n >= 0 ? Number(n.toFixed(2)) : "?";

// Only short identifiers are eligible; no task descriptions, prompts, reports or check output.
function identifier(value: string, fallback: string): string {
  return /^[\p{L}\p{N}_-]{1,12}$/u.test(value) && !/^(sk-|ghp_|token|secret|password|api[_-]?key)/i.test(value)
    ? value : fallback;
}

function verificationLabel(reason: string | undefined, t: Translate): string {
  const label = t("verify original receipt", "核实原回执");
  // Only known public diagnostics belong on the persistent widget.
  const cause = reason === "seconds" ? t("time budget exhausted", "时间耗尽")
    : reason === "clock" ? t("invalid budget clock", "预算时钟异常")
    : reason === "controller inactive" ? t(reason, "控制器未运行")
    : reason === "invalid or failed result" ? t(reason, "结果无效或失败") : undefined;
  return cause ? `${label}: ${cause}` : label;
}

function repairText(repair: WidgetState["repair"], t: Translate): string {
  if (!repair) return "";
  const status = repair.status === "analyzing" ? t("analyzing", "分析中")
    : repair.status === "continued" ? t("revised and continued", "已修订接续")
    : repair.status === "blocked" ? t("blocked: user action required", "阻塞：需用户处理") : "";
  if (!status) return "";
  const action = repair.action === "approve" ? t("approve", "审批") : repair.action === "review" ? t("review", "复核")
    : repair.action === "resume" ? t("resume", "恢复") : "";
  return [status, repair.reused !== undefined && count(repair.reused) !== "?" ? `${t("reused", "复用")} ${repair.reused}` : "", action].filter(Boolean).join(" ");
}

function goalRow(state: WidgetState, id: string, now: number, t: Translate, width?: number): Row {
  const goal = state.goal!;
  const view = goalPresentation(state, now);
  const labels: Record<string, string> = {
    "blocked: delivery-pending": "阻塞：投递待确认", "blocked: supervision-in-flight": "阻塞：监督进行中",
    "blocked: supervision unverified": "监督待核实",
    planning: "规划中", "blocked: session mode": "阻塞：会话模式异常",
    active: "运行中", queued: "排队中", unapproved: "待批准", paused: "派发暂停", "supervision paused": "监督暂停",
    "pending checks": "等待检查", "blocked: invalid budget": "阻塞：预算无效", "blocked: plan not approved": "阻塞：计划待批准",
    "blocked: time budget": "阻塞：时间耗尽", "blocked: turn budget": "阻塞：轮次耗尽", "blocked: no progress": "阻塞：无进展",
  };
  const status = view.status;
  const failed = Boolean((state.paused || goal.supervisionPaused) && goal.completionFailures?.length);
  const turns = `${count(goal.turnsUsed)}/${count(goal.maxTurns)}`;
  const label = t(status, labels[status] ?? "未知");
  const narrow = width !== undefined && width < 48;
  const parts = [narrow ? `Goal ${turns} ${label} ${id}` : `Goal ${id} ${label} ${turns} ${t("turns", "轮")}`];
  if (state.swarm?.state === "closed") parts.push(t("execution closed", "执行已关闭"));
  if (state.paused && goal.supervisionPaused) parts.push(t("supervision paused", "监督暂停"));
  if (failed && !status.includes("failed")) parts.push(t("check failed: review", "检查未通过：需复核"));
  parts.push(`${minutes(view.elapsed)}/${Number.isFinite(goal.maxMinutes) && goal.maxMinutes > 0 ? goal.maxMinutes : "?"} ${t("min", "分")}`);
  if (count(goal.noProgress) !== "?" && goal.noProgress > 0) parts.push(`${t("no progress", "无进展")} ${goal.noProgress}`);
  return {
    text: parts.join(" · "), priority: failed || !["active", "queued", "blocked: supervision unverified"].includes(status) ? 0 : 1,
    ticking: status === "active" && Number.isFinite(view.elapsed) && view.elapsed < goal.maxMinutes,
  };
}

function latestTasks(tasks: readonly SwarmTask[]): SwarmTask[] | undefined {
  const latest = new Map<string, SwarmTask>();
  for (const task of tasks) {
    if (!task || typeof task.id !== "string" || !task.id.trim()) return;
    const previous = latest.get(task.id);
    if (!previous || (task.attempts?.at(-1)?.number ?? 0) >= (previous.attempts?.at(-1)?.number ?? 0)) latest.set(task.id, task);
  }
  return [...latest.values()];
}

function executionRows(state: WidgetState, id: string, t: Translate): Row[] {
  const rows: Row[] = [];
  const graph = state.swarm;
  const allTasks = Array.isArray(graph?.tasks) ? latestTasks(graph.tasks) : undefined;
  const tasks = allTasks?.filter(countedTask);
  const running = tasks?.filter(task => task.state === "running" || task.state === "reserved");
  const paused = t("dispatch paused", "派发暂停");
  if (state.plan) {
    const plan = parsePlanLoose(state.plan);
    if (!plan) rows.push({ text: `Plan ${id} ${t("document unverified", "文档待核实")}`, priority: 2 });
    else if (plan.status === "approved" || plan.status === "draft") {
      const pending = plan.tasks.filter(task => !task.done);
      const authorized = plan.status === "approved" && executionAuthorized(state);
      const status = graph?.state === "closed" ? t("execution closed", "执行已关闭") : plan.status === "draft" ? t("pending approval", "待审批") : state.paused ? paused
        : !authorized ? t("awaiting run authorization", "待授权执行") : !pending.length ? t("pending checks", "待验收") : t("executing", "执行中");
      const parts = [`Plan ${id}`, status, `${plan.tasks.length - pending.length}/${plan.tasks.length}`];
      if (authorized && graph?.state !== "closed" && !state.paused && pending.length) {
        // No current-task cursor in a solo Plan: label the first unchecked task as next, not running.
        parts.push(running?.length ? `${t("current", "当前")} ${identifier(running[0]!.id, "?")}` : `${t("next", "下一项")} #${pending[0]!.n}`);
      }
      rows.push({ text: parts.join(" "), priority: 2 });
    }
  }
  if (state.mode === "solo" || graph?.state === "closed" || graph?.state === "stopped") return rows;
  const crew = state.mode === "crew";
  const parts = [`${crew ? "Crew" : "Swarm"} ${id}`];
  if (state.paused) parts.push(paused);
  if (graph?.state === "reconciling") parts.push(t("reconciling", "核对中"));
  if (allTasks?.length && !tasks?.length) parts.push(...executionFacts(allTasks, graph!.state, t));
  else if (!tasks?.length || !running) {
    const groups = crew && state.wave && !state.plan ? new Set(Object.values(state.wave)).size : 0;
    if (groups) parts.push(`${groups} ${t("waves", "执行组")}`);
    parts.push(t("progress unknown", "进度未知"));
  } else {
    const accepted = tasks.filter(task => task.state === "accepted").length;
    const facts = executionFacts(allTasks!, graph!.state, t);
    if (accepted === tasks.length && facts.length) return [...rows, { text: [...parts, ...facts].join(" "), priority: 2 }];
    parts.push(...facts);
    const failed = tasks.filter(task => task.state === "failed").length;
    const blocked = tasks.filter(task => task.state === "failed" || task.state === "unknown" || (task.state === "ready" && task.waitReason)).length;
    const review = tasks.filter(task => task.state === "reported").length;
    const unknown = tasks.filter(task => !["ready", "reserved", "running", "reported", "accepted", "failed"].includes(task.state)).length;
    parts.push(`${accepted}/${tasks.length} ${crew ? t("done", "已完成") : t("success", "成功")}`, `${running.length} ${t("running", "运行中")}`);
    if (!crew || failed) parts.push(`${failed} ${t("failed", "失败")}`);
    if (crew || blocked > failed) parts.push(`${blocked} ${t("blocked", "阻塞")}`);
    if (review) parts.push(`${review} ${t("reported · pending review", "报告已返回 · 待验收")}`);
    if (unknown) parts.push(`${unknown} ${t("unknown", "未知")}`);
  }
  rows.push({ text: parts.join(" "), priority: 2 });
  return rows;
}

/** Pure projection of one bound session. A missing width selects plain RPC output. */
export function projectWorkflowWidget(states: readonly WidgetState[], session: string, now: number, language: "zh" | "en", width?: number,
  workers: readonly import("../../types.js").AgentRecord[] = []): { lines: string[]; ticking: boolean } {
  const t: Translate = (en, zh) => language === "zh" ? zh : en;
  const current = new Map<string, WidgetState>();
  for (const state of states) {
    try {
      if (!session || state.session !== session || typeof state.object !== "string" || !state.object.trim()) continue;
      const old = current.get(state.object);
      if (!old || state.generation > old.generation || (state.generation === old.generation && (state.revision ?? 0) >= (old.revision ?? 0))) current.set(state.object, state);
    } catch { /* A damaged snapshot must not hide other workflows. */ }
  }
  const objects = new Map<string, Row[]>();
  const replaced = new Set<string>();
  const ids = new Set<string>();
  for (const [object, state] of current) {
    try {
      if (!["solo", "crew", "swarm"].includes(state.mode)) continue;
      const predecessor = state.repair?.predecessor;
      if (state.repair?.status === "continued" && predecessor && predecessor !== object) replaced.add(predecessor);
      if ((state.stopped || state.swarm?.state === "stopped" || state.swarm?.state === "closed") &&
        (state.swarm?.ownedChildren?.length || state.swarm?.tasks?.some(task => task.state === "unknown" || task.intervention && !task.intervention.stopped))) {
        objects.set(object, [{ text: `${identifier(object, "#")} ${t("stop unverified", "停工待核实")}`, priority: 1 }]);
        continue;
      }
      if (state.stopped || state.swarm?.state === "stopped" || (state.dynamic !== undefined && state.swarm?.state === "closed" && (!state.goal || state.goal.completed))) continue;
      let id = identifier(object, `#${ids.size + 1}`);
      if (ids.has(id)) id = `#${ids.size + 1}`;
      const d = state.dynamic;
      const rows: Row[] = d === undefined ? executionRows(state, id, t) : [{ priority: 2,
        text: [`Dynamic ${id}`, state.mode,
          d ? `${t("accepted/expanded", "已验收/已展开")} ${count(d.accepted)}/${count(d.expanded)}` : t("unknown", "待核实"),
          d?.reused ? `${t("reused", "复用")} ${count(d.reused)}` : "",
          d?.stage ? identifier(d.stage, "?") : "", d ? `${t("artifacts", "产物")} ${count(d.artifacts)}` : "",
          state.swarm?.state === "closed" ? t("execution closed", "执行已关闭") : state.paused ? t("paused", "已暂停") : !d || d.waiting === "verification" ? verificationLabel(d?.reason, t)
            : d.waiting === "fill" ? t("fill required", "待补写") : d.waiting === "answer" ? t("answer required", "待答复")
            : d.waiting === "approval" ? t("review scope", "审查范围") : d.waiting === "capacity" ? t("waiting for seat", "等待席位")
            : d.waiting === "resource" ? t("waiting for writer", "等待停写") : "", "/dynamic list"].filter(Boolean).join(" · ") }];
      if (state.goal && !state.goal.completed) rows.unshift(goalRow(state, id, now, t, width));
      const repair = state.repair;
      const note = repairText(repair, t);
      if (note && !rows.length && repair?.status !== "continued") rows.push({ text: `${state.mode === "crew" ? "Crew" : state.mode === "swarm" ? "Swarm" : state.plan ? "Plan" : "Goal"} ${id}`, priority: 2 });
      if (!rows.length) continue;
      if (note) rows[0]!.text += ` · ${note}`;
      ids.add(id);
      objects.set(object, rows);
    } catch { /* No exception details in UI or chat. */ }
  }
  for (const object of replaced) objects.delete(object);
  const groups = new Map<string, { method: "crew" | "swarm"; active: number; returned: number; failed: number }>();
  for (const worker of workers) {
    const association = worker.cooperation as (import("../../types.js").AgentRecord["cooperation"] & { sessionId?: string });
    if (!association || association.sessionId !== session) continue;
    const key = `${association.method}\0${association.workId}`;
    const group = groups.get(key) ?? { method: association.method, active: 0, returned: 0, failed: 0 };
    if (worker.status === "running" || worker.status === "queued") group.active++;
    else if (worker.status === "completed") group.returned++;
    else group.failed++;
    groups.set(key, group);
  }
  const ordinary = [...groups.values()].map(group => ({ priority: 2, text: `${group.method === "crew" ? "Crew" : "Swarm"} · ${group.active} ${t("in flight", "在途")} · ${group.returned} ${t("returned", "已返回")}${group.failed ? ` · ${group.failed} ${t("failed or stopped", "失败或停止")}` : ""} · ${t("total unknown", "总量未知")}` }));
  const rows = [...objects.values()].flat().concat(ordinary).sort((a, b) => a.priority - b.priority);
  const lines = rows.slice(0, rows.length > 4 ? 3 : 4).map(row => row.text);
  if (rows.length > 4) lines.push(`+${rows.length - 3} ${t("more", "更多")} /forge`);
  return {
    lines: lines.map(line => (width === undefined ? line : width <= 0 ? "" : fit(line, width))
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")),
    ticking: rows.some(row => row.ticking),
  };
}
