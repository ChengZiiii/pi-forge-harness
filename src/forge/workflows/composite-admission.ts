import { workflowKind } from "../concurrency.js";
import { randomUUID } from "node:crypto";
import { workflowDigest, type PreparedWorkflow } from "./launch-control.js";
import type { WorkflowLaunchDependencies } from "./workflow-launch-types.js";
import { goalAuthorized } from "./workflow-state.js";
import type { WorkflowState } from "./workflow-types.js";
import type { CompositeAdapter, StageAdmission, StageAdmissionResult } from "./composite-types.js";

export type { CompositeScope, Stage } from "./workflow-types.js";
export type { CompositeAdapter, CompositeChild, StageAdmission, StageAdmissionResult } from "./composite-types.js";

/** Projection only: candidates include blocked unfinished siblings so Crew cannot skip a wave. */
export function selectCompositeStages<T extends { child: string; task: string; template: string; ready: boolean }>(
  state: Pick<WorkflowState, "mode" | "wave" | "ownerEpoch">,
  active: readonly Pick<import("./dynamic/dispatch.js").ChildGrant, "child" | "task" | "epoch">[],
  candidates: readonly T[], parallel: number,
): { tasks: T[]; waiting?: "ownership" | "capacity" | "dependencies" } {
  if (!state.ownerEpoch || active.some(a => a.epoch !== state.ownerEpoch)) return { tasks: [], waiting: "ownership" };
  const free = (state.mode === "solo" ? 1 : parallel) - active.length;
  if (!Number.isSafeInteger(parallel) || parallel < 1 || free <= 0) return { tasks: [], waiting: "capacity" };
  const wave = (t: T) => state.mode === "crew" ? state.wave?.[t.template] ?? NaN : 1;
  const first = Math.min(...candidates.map(wave));
  const seen = new Set(active.map(a => JSON.stringify([a.child, a.task])));
  const tasks: T[] = [];
  for (const t of candidates) {
    const key = JSON.stringify([t.child, t.task]);
    if (!t.ready || seen.has(key) || wave(t) !== first || !Number.isSafeInteger(first) || first < 1) continue;
    tasks.push(t); seen.add(key);
    if (tasks.length === free) break;
  }
  return tasks.length ? { tasks } : { tasks, waiting: "dependencies" };
}

// Ordinary authority may coexist with a frozen Goal. It is never a supervised request.
export function compatibleGoal(state: WorkflowState): boolean {
  const goal = state.goal;
  if (state.composite?.record.proposal.adapterId?.startsWith("dynamic.") && attachedGoal(state)) return true;
  return !goal || Boolean(goal.id && goalAuthorized(goal) && goal.supervisionPaused && !goal.completed &&
    !goal.completionRequested && goal.activeSince === undefined && Number.isSafeInteger(goal.turnsUsed) &&
    goal.turnsUsed >= 0 && Number.isSafeInteger(goal.maxTurns) && goal.turnsUsed < goal.maxTurns &&
    Number.isFinite(goal.elapsedMinutes) && goal.elapsedMinutes >= 0 && Number.isFinite(goal.maxMinutes) &&
    goal.elapsedMinutes < goal.maxMinutes && Number.isSafeInteger(goal.noProgress) && goal.noProgress >= 0 && goal.noProgress < 2);
}

// An explicitly attached, authorized Goal supervises the independent root. It does
// not replace the root decision, model binding or child authorization.
export function attachedGoal(state: WorkflowState): boolean {
  const goal = state.goal;
  return Boolean(goal && goal.id && goalAuthorized(goal) && !goal.completed &&
    Number.isSafeInteger(goal.maxTurns) && goal.maxTurns > 0 && Number.isSafeInteger(goal.turnsUsed) && goal.turnsUsed >= 0 &&
    Number.isFinite(goal.maxMinutes) && goal.maxMinutes > 0 && Number.isFinite(goal.elapsedMinutes) && goal.elapsedMinutes >= 0);
}

// No child may submit a definition, introduce
// a write, or obtain a fresh Goal. The root ledger owns every reservation.
export function reserveComposite(adapter: CompositeAdapter, record: PreparedWorkflow, state: WorkflowState,
  decisionId: string, runId: string, generation: number, deps: WorkflowLaunchDependencies, now: () => number,
  canDispatch: () => boolean, recovering = false) {
  if (!canDispatch()) throw new Error("composite dispatch unavailable");
  const { proposal, rootId, sessionId: session, objectId } = record;
  const { maxTurns, maxMinutes } = proposal;
  const ledger = deps.getLedger?.() ?? deps.ledger;
  const ownerEpoch = state.ownerEpoch!;
  const batch = structuredClone(state);
  const tasks = batch.swarm!.tasks;
  const scope = state.composite!;
  const stages = scope.stages;
  if (adapter.interpreter) {
    if (!ledger || !proposal.adapterId?.startsWith("dynamic.") || !scope.initialTaskIds || scope.initialTaskIds.length ||
        stages.length !== tasks.length || !tasks.every(t => stages.filter(s => s.taskId === t.id).length === 1))
      throw new Error("invalid Dynamic ownership");
    if (!recovering) adapter.interpreter.initialize(structuredClone(state));
    const controller = new AbortController();
    const admit: StageAdmission = (...args) => {
      const current = deps.workflows.getState(session, objectId);
      if (current.ownerEpoch !== ownerEpoch || current.executionAuthorization?.decisionId !== decisionId ||
          current.paused || current.stopped || (!compatibleGoal(current) && !attachedGoal(current)) || controller.signal.aborted || !canDispatch() || rootId !== args[0] || ownerEpoch !== args[4])
        return { status: "blocked", reason: "Dynamic owner revoked" };
      return adapter.interpreter!.admit(...args);
    };
    return { admit, count: 0, controller, publish() {
      if (!recovering) adapter.interpreter!.publish(structuredClone(state), controller.signal);
    } };
  }
  const eligible = stages.filter(stage => {
    const task = proposal.tasks.find(item => item.id === stage.taskId);
    return task && !task.dependencies.length && (task.wave ?? 1) === 1;
  });
  const initial = new Set(scope.initialTaskIds ?? eligible.slice(0, batch.swarm!.seats).map(stage => stage.taskId));
  if (!ledger || !maxTurns || !maxMinutes || stages.length > maxTurns || (scope.initialTaskIds && initial.size !== scope.initialTaskIds.length) || initial.size > batch.swarm!.seats || stages.length !== tasks.length)
    throw new Error("review composite root budget or stage coverage");
  const owners = new Set<string>();
  const children = new Set<string>();
  const controller = new AbortController();
  const execute = adapter.run.bind(adapter);
  const started = state.executionAuthorization!.authorizedAt!;
  const deadline = started + maxMinutes * 60000;
  // One initial turn is earmarked per stage. Extra turns live on the consumed decision.
  const live = () => {
    if (!canDispatch() || controller.signal.aborted || deps.runId?.() !== runId || deps.ownerGeneration?.() !== generation || deps.currentSession?.() !== session) return false;
    if ((deps.getLedger?.() ?? deps.ledger) !== ledger) return false;
    const current = deps.workflows.getState(session, objectId);
    const elapsed = now() - started;
    const mode = deps.workflows.getMode(session);
    return mode.mode === "normal" && mode.epoch === scope.modeEpoch && deps.projectForSession(session) === scope.project &&
      deps.workflows.executionAuthorized(session, objectId) && elapsed >= 0 && elapsed < maxMinutes * 60000 && !current.stopped && !current.paused && compatibleGoal(current) && current.swarm?.state === "active" &&
      current.rootId === rootId && current.ownerEpoch === ownerEpoch && current.executionAuthorization?.decisionId === decisionId && current.consumed.includes(decisionId);
  };
  const jobs: Array<() => void> = [];
  const pending = new Map<string, (current: WorkflowState, attemptId: string) => () => void>();
  for (const stage of stages) {
    const { objectId: child, taskId, mode } = stage;
    const task = tasks.find(item => item.id === taskId);
    const definition = proposal.tasks.find(item => item.id === taskId);
    const roleDigest = state.roleDigests?.[taskId];
    if (owners.has(taskId)) throw new Error("duplicate composite task owner; review root");
    if (!task || !definition || !roleDigest || definition.claims.length || definition.isolation ||
        child === objectId || children.has(child) || typeof child !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(child) || !["solo", "crew", "swarm"].includes(mode) ||
        Object.keys(stage).some(key => !["objectId", "taskId", "mode"].includes(key))) throw new Error("outside composite scope; review root");
    children.add(child);
    owners.add(taskId);
    const reserve = (batch: WorkflowState, attemptId: string) => {
      const task = batch.swarm!.tasks.find(item => item.id === taskId);
      if (!task || task.state !== "ready" || task.attempts.length || batch.swarm!.state !== "active") throw new Error("stage not ready");
      const expectedWorkflowState = JSON.stringify(batch);
      task.state = "reserved";
      task.attempts.push({ number: 1, callId: attemptId, childId: child, status: "reserved", agent: definition.agent });
      batch.generation++;
      if (!canDispatch() || controller.signal.aborted) throw new Error("composite dispatch unavailable");
      ledger.admit(runId, generation, {
        session, objectId, rootId, ownerEpoch, decisionId, expectedWorkflowState,
        sessionCapacity: deps.getAdmissionContext?.()?.manager.getConcurrency(workflowKind(batch), rootId).value, nextWorkflowState: JSON.stringify(batch),
        taskId: JSON.stringify([objectId, taskId]), workflowTaskId: taskId, taskDefinition: JSON.stringify({ stage, definition }),
        attemptId, attempt: 1, claims: [], definitionDigest: workflowDigest([stage, definition]), role: definition.agent, roleDigest,
      });
      let active = false;
      const takeTurn = () => {
        try {
          return active && live() && ledger.takeCompositeTurn(runId, generation, deps.workflows.getState(session, objectId), attemptId);
        } catch { return false; }
      };
      return () => {
        if (!live()) throw new Error("composite root no longer active");
        ledger.startCompositeStage(runId, generation, deps.workflows.getState(session, objectId), taskId, attemptId);
        if (!canDispatch() || controller.signal.aborted) throw new Error("composite dispatch revoked before publication");
        active = true;
        const result = execute({ ...stage, task: structuredClone(definition), rootId, ownerEpoch, decisionId,
          attemptId, supervision: "none", signal: controller.signal, takeTurn });
        void result.catch(() => controller.abort()).finally(() => { active = false; });
      };
    };
    if (!recovering && initial.has(taskId)) jobs.push(reserve(batch, randomUUID()));
    else if (!task.attempts.length) pending.set(taskId, reserve);
  }
  if (!recovering && jobs.length !== initial.size) throw new Error("unknown initial stage");
  const admit: StageAdmission = (root, child, id, attempt, epoch) => {
    const blocked = (reason: string): StageAdmissionResult => ({ status: "blocked", reason });
    const reserve = pending.get(id);
    const stage = stages.find(item => item.taskId === id);
    if (!stage || root !== rootId || stage.objectId !== child || ownerEpoch !== epoch ||
        typeof attempt !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(attempt) || !live()) return blocked("review composite root or stage");
    const current = deps.workflows.getState(session, objectId);
    const prior = ledger.workflowAdmission(runId, root, JSON.stringify([objectId, id]));
    if (prior) {
      const task = current.swarm?.tasks.find(item => item.id === id);
      const published = ledger.publishedCompositeStage(runId, generation, current, id, attempt);
      return published && prior.attempt_id === attempt && prior.owner_epoch === epoch && prior.session_id === session &&
        prior.object_id === objectId && task?.attempts.some(item => item.callId === attempt && item.childId === child)
        // Admission is a one-shot dispatch grant, not a receipt lookup.
        ? blocked("stage attempt already admitted") : blocked("conflicting or uncertain composite owner");
    }
    if (!reserve) return blocked("stage already owned");
    let start: () => void;
    try { start = reserve(current, attempt); }
    catch (error) { return blocked(error instanceof Error && error.message.includes("seat release") ? error.message : "review stage readiness or ownership"); }
    pending.delete(id);
    try { start(); } catch (error) { controller.abort(); throw error; }
    return { status: "admitted", attemptId: attempt };
  };
  return { admit, count: jobs.length, controller, publish() {
    if (!canDispatch()) { controller.abort(); throw new Error("composite dispatch revoked"); }
    const expire = () => {
      const left = deadline - now();
      if (left <= 0) { controller.abort(); return; }
      const timer = setTimeout(expire, Math.min(left, 2_147_483_647));
      timer.unref();
      controller.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    };
    expire();
    try { for (const job of jobs) job(); }
    catch (error) { controller.abort(); throw error; }
  } };
}
