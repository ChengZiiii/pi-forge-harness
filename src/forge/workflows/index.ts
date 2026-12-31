import { inspectScope } from "./goal-scope.js";
import { documentSourceIssues, resolveWorkRecord } from "./work-record.js";
import { queryProject, original, archivePlans, patchOriginal, verifyOriginalScope, type WorkRef } from "./project-work.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { canonicalClaimPath, type DecisionInput, type ForgeLedger } from "../ledger.js";
import { missingBindings, portableWorkflowState, saveProjectWorkflowFile, verifiedTemplateValue } from "./project-workflow-files.js";
import { atomicWorkflowFile, readWorkflowFile, workflowPath } from "./workflow-files.js";
import { readdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { resolvePermission } from "../permission-mode.js";
import { currentTrust } from "../../current-trust.js";
import { runCheck } from "../tools/run-check.js";
import { isAbsolute } from "node:path";
export const MAX_FROZEN_CHECKS = 24;
export const MAX_TOTAL_CHECK_MS = 600_000;
import { renderPlan, appendReopenSection, closeCheckFailures, parsePlan, tickTask, transitionStatus, type CloseCheck, type PlanCheck } from "./plan-file.js";
import { approvalDigest as semanticApprovalDigest, evaluatePlanTool, planVersion as formatPlanVersion, type PlanModeState } from "../plan-policy.js";
import { compatibleGoal } from "./composite-admission.js";
import { WorkflowLaunchService } from "./launch-service.js";
import { validateWorkflowTaskGraph } from "./launch-control.js";
import { taskSettled, selectModeReady, type SwarmLedger, type SwarmTask } from "./swarm-scheduler.js";
import type { WorkflowLaunchServiceContract, WorkflowLaunchDependencies } from "./workflow-launch-types.js";
import { liveGoal, markGoalLive, matchesGoalBinding, judgeSupervision, goalBudgetReason, supervisionUnverified, goalAuthorized, goalDigest, goalResumeMismatch, noteGoalContinuation, noteGoalProgress } from "./workflow-state.js";
import type { Decision, ExecutionAuthorization, GoalState, WorkflowState } from "./workflow-types.js";

export { judgeSupervision, goalBudgetReason, supervisionUnverified, goalAuthorized, goalDigest, noteGoalContinuation, noteGoalProgress } from "./workflow-state.js";
export type { Decision, ExecutionAuthorization, GoalState, WorkflowState } from "./workflow-types.js";
export type { WorkflowLaunchDependencies } from "./workflow-launch-types.js";
export { WorkflowLaunchService };

export * as planFile from "./plan-file.js";
export * as goalFile from "./goal-file.js";
export * as crewGate from "./crew-gate.js";
export * as swarmScheduler from "./swarm-scheduler.js";
export { canonicalPlanContent, canonicalExecutionScope, evaluatePlanTool, planVersion } from "../plan-policy.js";

export type WorkflowDependencies = {
  /** Embedded rules facades have no attached manager. Never substitute this for a durable resolver. */
  resolveRole?: (role: string) => string | undefined;
  /** Trusted host verifier, never connected to model text; must enforce expiration and one-time use transactionally. */
  verifyDecision?: (decision: Decision) => boolean;
  /** Must run the exact frozen checks and return evidence; no implementation means fail closed. */
  runChecks?: (checks: readonly PlanCheck[], signal?: AbortSignal, beforeShell?: () => string) => Promise<Array<{ pass: boolean; evidence: string }>>;
  /** Verify a snapshot loaded from a trusted transactional store. */
  verifySnapshot?: (state: WorkflowState) => boolean;
  /** Resolve live project trust against the attached workflow owner, not a worker cwd. */
  isProjectTrusted?: (owner: ExtensionContext, project: string) => boolean;
  now?: () => number;
  viewAvailability?: () => boolean;
  launch?: Omit<WorkflowLaunchDependencies, "workflows" | "ledger" | "runId" | "ownerGeneration" | "currentSession" | "now">;
};
export function digestPlan(plan: string): string { return createHash("sha256").update(plan).digest("hex"); }
export function approvalDigest(state: WorkflowState): string { return semanticApprovalDigest(state); }
export function workflowTaskRole(task: SwarmTask): string {
  return task.agent ?? (task.claims?.length && task.claims.every(c => c.mode === "read") ? "Explore" : "general-purpose");
}
export function workflowVersion(state: WorkflowState): string { return formatPlanVersion(approvalDigest(state)); }
export function executionAuthorized(state: WorkflowState): boolean {
  if (state.rootId && state.proposalKind) {
    const auth = state.executionAuthorization;
    if (!state.targetId || !state.ownerEpoch || !auth || !hasIndependentExecutionAuthorization(state)) return false;
    const digest = approvalDigest(state);
    if (auth.digest !== digest || auth.version !== formatPlanVersion(digest)) return false;
  }
  if (!state.plan) return Boolean(state.swarm || hasIndependentExecutionAuthorization(state));
  const digest = approvalDigest(state);
  const auth = state.executionAuthorization;
  return parsePlan(state.plan).status === "approved" && state.approvedDigest === digest &&
    Boolean(auth && auth.digest === digest && auth.version === formatPlanVersion(digest) && auth.session === state.session);
}

/** A Goal may supervise an independently committed ordinary execution. */
function hasIndependentExecutionAuthorization(state: WorkflowState): boolean {
  const authorization = state.executionAuthorization;
  // Goal-only authority lives in goal.authorization; the separately consumed
  // execution decision is the legacy-compatible ordinary dispatch authority.
  return Boolean(authorization && authorization.session === state.session && authorization.decisionId && state.consumed.includes(authorization.decisionId));
}
/** A closed plan is usable only for goal settlement, never as dispatch approval. */
export function verifiedPlanCompletion(state: WorkflowState): boolean {
  if (!state.plan || !state.planCompletion || state.planCompletion.digest !== digestPlan(state.plan)) return false;
  const doc = parsePlan(state.plan), completion = state.planCompletion;
  if (doc.status !== "done" || !Array.isArray(completion.evidence) || !Array.isArray(completion.checks)) return false;
  if (completion.evidence.some(item => typeof item?.criterion !== "string" || item.pass !== true || typeof item.evidence !== "string" || !item.evidence.trim())) return false;
  return closeCheckFailures(doc, completion.evidence).length === 0 && completion.checks.length === doc.checks.length && completion.checks.every(item => item?.pass === true && typeof item.evidence === "string" && Boolean(item.evidence.trim()));
}
export function goalPlanReady(state: WorkflowState): boolean {
  return !state.plan || (parsePlan(state.plan).status === "approved" && state.approvedDigest === approvalDigest(state)) || verifiedPlanCompletion(state);
}

export function activeMinutes(goal: GoalState, now: () => number): number {
  return liveGoal(goal) && goal.activeSince !== undefined ? Math.max(0, now() - goal.activeSince) / 60000 : 0;
}

/** Queue eligibility for frozen checks is distinct from supervision authority. */
function queueBlockReason(s: WorkflowState, now: () => number, planning: () => boolean): string | undefined {
  const g = s.goal!;
  if (g.completed) return "completed";
  if (s.stopped || s.swarm?.state === "stopped") return "stopped";
  if (!goalAuthorized(g)) return "unauthorized";
  const budget = goalBudgetReason(g, now());
  if (budget === "invalid-budget") return budget;
  if (s.paused || g.supervisionPaused || s.userIntervened) return "paused";
  if (g.completionRequested) return "completion-pending";
  if (budget && budget !== "supervision-unverified") return budget;
  if (planning()) return "planning";
  if (!goalPlanReady(s)) return "plan-not-approved";
  return undefined;
}

export function goalBlockReason(s: WorkflowState, now: () => number, planning: () => boolean): string | undefined {
  const reason = queueBlockReason(s, now, planning);
  if (reason) return reason;
  const verdict = judgeSupervision(s, undefined, "inspect", undefined, now());
  if (verdict.status === "eligible") return undefined;
  return verdict.reasons[0] === supervisionUnverified ? "supervision-unverified" : verdict.reasons[0];
}

/** In-memory rules facade. Durable storage, transactional claims and dispatch remain host responsibilities. */
import { capture, deliverySummary, type Delivery } from "./dynamic/artifacts.js";
import { DynamicStore, digest as dynamicDigest } from "./dynamic/store.js";

export function registerWorkflows(pi: ExtensionAPI, dependencies: WorkflowDependencies = {}) {
  const states = new Map<string, WorkflowState>();
  const modes = new Map<string, PlanModeState>();
  let attached: { ledger: ForgeLedger; runId: string; generation: number; session: string; project: string; owner?: ExtensionContext; resolveRole?: (role: string) => string | undefined } | undefined;
  const selections = new Map<string, WorkRef>();
  const ownerContexts = new Map<string, ExtensionContext>();
  let dynamicHost: import("./dynamic/entry.js").DynamicHost | undefined;
  let launchService: WorkflowLaunchServiceContract | undefined;
  const normalMode = (): PlanModeState => ({ mode: "normal", epoch: 0 });
  pi.on("session_start", (_event, ctx) => {
    try {
      const session = ctx.sessionManager?.getSessionId?.();
      if (session) {
        if (attached && attached.session !== session) {
          ownerContexts.delete(attached.session);
          attached.owner = undefined;
        }
        ownerContexts.set(session, ctx);
        focus.delete(session);
        const entry = ctx.sessionManager.getBranch?.().slice().reverse().find(e => e.type === "custom" && e.customType === "forge:work-focus");
        if (entry?.type === "custom") {
          const saved = entry.data as { session?: string; target?: Focus };
          if (saved?.session === session && saved.target) focus.set(session, { ...saved.target, settled: true });
        }
        if (attached?.session === session) attached.owner = ctx;
      }
    } catch { /* missing owner fails closed at the check boundary */ }
  });
  pi.on("session_shutdown", (_event, ctx) => {
    const session = ctx.sessionManager?.getSessionId?.();
    if (session) {
      ownerContexts.delete(session);
      if (attached?.session === session) attached.owner = undefined;
    }
  });
  const readMode = (session: string): PlanModeState => {
    if (attached) {
      if (session !== attached.session) return normalMode();
      const record = attached.ledger.getSessionModeRecord(attached.project, session, attached.runId);
      if (!record) return normalMode();
      if (record.corrupt || (record.mode !== "normal" && record.mode !== "plan")) {
        return { mode: "corrupt", epoch: record.epoch, ...(record.selectedObject ? { selectedObject: record.selectedObject } : {}) };
      }
      return { mode: record.mode, epoch: record.epoch, ...(record.selectedObject ? { selectedObject: record.selectedObject } : {}) };
    }
    const current = modes.get(session);
    return current ? { ...current } : normalMode();
  };
  const verifyPlanMirror = (state: WorkflowState) => {
    if (!attached || !state.plan || !attached.ledger.workflowFileIndex) return;
    const id = attached.ledger.workflowIdentity(attached.runId, state.session, state.object)?.workflow_id;
    if (!id) return;
    const plan = portableWorkflowState({ ...state, goal: undefined }, id)[0];
    const index = attached.ledger.workflowFileIndex(attached.project);
    if (plan && index.get("plan", plan.id)) verifyOriginalScope(requireTrustedOwner(), index, plan);
  };
  const checkState = (before: WorkflowState) => {
    const current = get(before.session, before.object);
    if (JSON.stringify(current) !== JSON.stringify(before)) throw new Error("workflow changed during checks");
    if (attached) {
      const scope = attached.ledger.workflowScope(attached.runId, attached.generation, attached.session);
      if (scope.project !== attached.project || canonicalClaimPath(scope.project) !== attached.project) throw new Error("workflow project changed during checks");
    }
  };
  const requireTrustedOwner = () => {
    try {
      const owner = attached?.owner ?? (attached ? ownerContexts.get(attached.session) : undefined);
      if (!attached || !owner || owner.sessionManager?.getSessionId?.() !== attached.session || canonicalClaimPath(owner.cwd) !== attached.project) {
        throw new Error("frozen shell check refused: attached workflow owner is unavailable or changed");
      }
      const trusted = dependencies.isProjectTrusted?.(owner, attached.project) ?? currentTrust(owner);
      if (!trusted) throw new Error("frozen shell check refused: attached workflow project is not currently trusted");
      const scope = attached.ledger.workflowScope(attached.runId, attached.generation, attached.session);
      if (scope.project !== attached.project || canonicalClaimPath(scope.project) !== attached.project) throw new Error("workflow project changed during checks");
      return attached.project;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("frozen shell check refused:")) throw error;
      throw new Error("frozen shell check refused: attached workflow owner or trust could not be verified");
    }
  };
  const requireProjectReader = (session: string, context?: ExtensionContext) => {
    const owner = context ?? ownerContexts.get(session);
    if (!owner || owner.sessionManager?.getSessionId?.() !== session || dynamicHost?.isWorker()) throw Error("Trusted main session required");
    const project = canonicalClaimPath(owner.cwd);
    if (!(dependencies.isProjectTrusted?.(owner, project) ?? currentTrust(owner))) throw Error("trusted project required");
    return project;
  };
  const checkPlan = async (before: WorkflowState, checks: PlanCheck[], signal?: AbortSignal) => {
    if (!checks.length) return [];
    if (signal?.aborted) throw new Error("frozen checks cancelled; result is not acceptable");
    if (checks.length > MAX_FROZEN_CHECKS) throw new Error(`frozen checks exceed limit (${MAX_FROZEN_CHECKS})`);
    const plannedMs = checks.reduce((total, check) => total + (check.kind === "shell" ? Math.min(Math.max(1, check.timeoutSec ?? 120), 600) * 1000 : 0), 0);
    if (plannedMs > MAX_TOTAL_CHECK_MS) throw new Error(`frozen shell check budget exceeds ${MAX_TOTAL_CHECK_MS / 1000}s`);
    const hasShell = checks.some(check => check.kind === "shell");
    const project = hasShell ? requireTrustedOwner() : attached?.project;
    if (dependencies.runChecks) {
      const results = await dependencies.runChecks(structuredClone(checks), signal, hasShell ? requireTrustedOwner : undefined);
      if (signal?.aborted) throw new Error("frozen checks cancelled; result is not acceptable");
      return results;
    }
    if (!project || !isAbsolute(project) || canonicalClaimPath(project) !== project) throw new Error("frozen checks unavailable: no canonical project binding");
    const results: Array<{ pass: boolean; evidence: string }> = [];
    const started = Date.now();
    for (const check of checks) {
      if (signal?.aborted) throw new Error("frozen checks cancelled; result is not acceptable");
      checkState(before);
      const remaining = MAX_TOTAL_CHECK_MS - (Date.now() - started);
      if (remaining <= 0) throw new Error("frozen check total time budget exhausted");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remaining);
      const onAbort = () => controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      timer.unref?.();
      try {
        const result = await runCheck(check, project, controller.signal, requireTrustedOwner);
        if (signal?.aborted || controller.signal.aborted) throw new Error("frozen check total time budget exhausted or cancelled; result is not acceptable");
        results.push({ pass: result.ok, evidence: result.detail });
      } finally { signal?.removeEventListener("abort", onAbort); clearTimeout(timer); }
      if (signal?.aborted) throw new Error("frozen checks cancelled; result is not acceptable");
      checkState(before);
    }
    return results;
  };
  // Handoff/close are only safe for quiescent objects: in-flight attempts,
  // unstopped writers, unknown work and pending completion checks must block.
  // The execution layer close ignores goal settlement checks so a pending
  // upper-layer goal check can never block the lower-layer close it depends on.
  const quiescenceIssue = (s: WorkflowState, ignoreGoalPending = false): string | undefined => {
    if (!ignoreGoalPending && s.goal?.completionRequested) return "goal completion checks are still pending";
    for (const task of s.swarm?.tasks ?? []) {
      if (["reserved", "running", "unknown", "blocked"].includes(task.state)) return `task ${task.id} is ${task.state}`;
      for (const attempt of task.attempts ?? []) {
        if (["reserved", "running", "unknown", "blocked"].includes(attempt.status)) return `attempt ${attempt.callId} is ${attempt.status}`;
        if (attached) {
          let row: Readonly<Record<string, unknown>>;
          try { row = attached.ledger.getAttempt(attempt.callId); } catch { return `attempt ${attempt.callId} is missing from the ledger`; }
          if (row.run_id !== attached.runId || row.current_generation !== attached.generation) return `attempt ${attempt.callId} is fenced by another controller`;
          if (row.stopped !== 1) return `writer ${attempt.callId} has not confirmed stopped`;
          if (["reserved", "running", "unknown", "blocked"].includes(String(row.state))) return `attempt ${attempt.callId} is ${String(row.state)}`;
        }
      }
    }
    if (attached) {
      const rows = attached.ledger.attemptsForRun(attached.runId);
      for (const row of rows) {
        const taskId = String(row.task_id ?? "");
        if (!taskId.startsWith("[" + JSON.stringify(s.object).slice(1, -1) + ",")) continue;
        if (row.stopped !== 1) return `writer ${String(row.dispatch_id)} has not confirmed stopped`;
        if (["reserved", "running", "unknown", "blocked"].includes(String(row.state))) return `attempt ${String(row.dispatch_id)} is ${String(row.state)}`;
      }
    }
    return undefined;
  };
  const persist = (before: WorkflowState, after: WorkflowState, goalDecision?: DecisionInput) => {
    // Lossless lazy migration: legacy intervals have no request credential.
    // Never close one against wall time, even during pause or restart.
    const previous = before.goal;
    if (before.goalHistory) after.goalHistory = structuredClone(before.goalHistory);
    if (previous && (previous.authorization || previous.activeSince !== undefined || previous.completed)) {
      const next = after.goal;
      if (!next || previous.id !== next.id || previous.startedAt !== next.startedAt) {
        after.goalHistory = [...(before.goalHistory ?? []), structuredClone(previous)];
      } else if (previous.activeSince !== undefined && liveGoal(previous) && next.activity &&
          (after.paused || after.stopped || after.userIntervened || next.supervisionPaused)) {
        const pausedAt = now();
        if (Number.isFinite(pausedAt) && pausedAt >= previous.activeSince) {
          next.elapsedMinutes = previous.elapsedMinutes + (pausedAt - previous.activeSince) / 60000;
          delete next.activeSince;
        }
      } else if (previous.activeSince !== undefined && !liveGoal(previous)) {
        next.activeSince = previous.activeSince;
        next.elapsedMinutes = previous.elapsedMinutes;
        next.turnsUsed = previous.turnsUsed;
        next.noProgress = previous.noProgress;
      }
    }
    if (attached) {
      if (before.session !== attached.session || after.session !== attached.session || before.object !== after.object) throw new Error("attachment binding mismatch");
      attached.ledger.workflowReplace(attached.runId, attached.generation, before.session, before.object, JSON.stringify(before), JSON.stringify(after), goalDecision);
    } else {
      const existing = states.get(key(before.session, before.object));
      if (!existing || JSON.stringify(existing) !== JSON.stringify(before)) throw new Error("stale or missing workflow state");
      states.set(key(after.session, after.object), snapshot(after));
    }
    if (!after.goal?.completionRequested) requestedHere.delete(key(after.session, after.object));
  };
  const key = (session: string, object: string) => JSON.stringify([session, object]);
  const get = (session: string, object: string) => {
    const state = attached ? attached.ledger.workflowSnapshot(attached.runId, attached.generation, session, object).map(text => JSON.parse(text) as WorkflowState).find(s => s.object === object) : states.get(key(session, object));
    if (!state || (attached && session !== attached.session)) throw new Error("workflow not bound to session"); return structuredClone(state);
  };
  const snapshot = (state: WorkflowState) => structuredClone(state);
  const digest = (state: WorkflowState) => approvalDigest(state);
  const now = () => (dependencies.now ?? Date.now)();
  const list = (session: string) => attached ? (session === attached.session ? attached.ledger.workflowSnapshot(attached.runId, attached.generation, session).map(text => JSON.parse(text) as WorkflowState) : []) : [...states.values()].filter(s => s.session === session).map(snapshot);
  const reason = (s: WorkflowState) => queueBlockReason(s, now, () => readMode(s.session).mode !== "normal");
  const queue = (session: string) => list(session).filter(s => s.goal).sort((a, b) => {
    const aa = Number.isFinite(a.goal!.startedAt) ? a.goal!.startedAt! : Infinity;
    const bb = Number.isFinite(b.goal!.startedAt) ? b.goal!.startedAt! : Infinity;
    return aa - bb || a.object.localeCompare(b.object);
  });
  const pendingCompletion = (s: WorkflowState) => Boolean(s.goal?.completionRequested && !s.goal.completed && !s.paused && !s.stopped && !s.goal.supervisionPaused && !s.userIntervened);
  const selectGoal = (session: string, ownsClaim?: (id: string) => boolean) => {
    const goals = queue(session);
    const candidates = goals.map(s => {
      const budget = goalBudgetReason(s.goal!, now());
      return { object: s.object, reason: reason(s) ?? (budget === "supervision-unverified" ? budget : undefined) };
    });
    // A durable request is not a live check. Recovery drains requests before waking.
    const completing = goals.some(s => runningChecks.has(key(session, s.object)) ||
      (pendingCompletion(s) && requestedHere.has(key(session, s.object))));
    const ready = goals.filter((state, index) => {
      if (candidates[index].reason || !state.goal?.binding || !state.goal.id) return false;
      if (state.composite?.record.proposal.adapterId?.startsWith("dynamic.") && state.rootId &&
          !dynamicHost?.goalEvent?.(session, state.rootId)) return false;
      return !state.swarm?.tasks.some(t => t.state === "reserved" || t.state === "running" || t.state === "unknown");
    });
    // A legacy goal can still request its frozen checks, but cannot authorize a wake.
    const live = goals.find(s => liveGoal(s.goal!));
    const head = completing ? undefined : (live && !reason(live) ? live : undefined)
      ?? ready.find(s => s.goal!.continuationEvents?.length) ?? ready[0]
      ?? goals.find(s => !reason(s) && !s.goal!.binding);
    const claimed = attached?.session === session && attached.ledger.claimedWakes(attached.runId).some(id => !ownsClaim?.(id));
    const occupied = live ? "supervision-in-flight" : claimed ? "delivery-pending" : undefined;
    if (occupied) for (const item of candidates) item.reason ??= occupied;
    const verdict = head && judgeSupervision(head, head.goal?.binding, "enqueue", undefined, now());
    const blocked = occupied ?? (completing ? "completion-pending" : !head ? candidates[0]?.reason ?? "no-goal"
      : verdict?.status !== "eligible" ? "supervision-unverified" : !head.goal?.continuationEvents?.length ? "no-continuation" : undefined);
    return { action: blocked ? "stop" as const : "continue" as const, object: head?.object, reason: blocked, queue: candidates };
  };
  // Ordinary host events do not carry the original supervision request key.
  // Observe them without mutating queue, clock, counters or pending checks.
  pi.on("turn_end", () => { /* uncorrelated host event */ });
  pi.on("agent_settled", () => { /* uncorrelated host event */ });
  pi.on("tool_call", async (event, ctx) => {
    const session = ctx.sessionManager.getSessionId();
    const blocked = evaluatePlanTool(readMode(session), { toolName: event.toolName, input: event.input });
    return blocked ? { block: true, reason: blocked } : undefined;
  });
  // Mode changes keep the execution graph intact. Only the scheduling policy
  // changes; accepted work remains available as dependency evidence.
  const switchPreview = (session: string, object: string, mode: WorkflowState["mode"], wave?: Record<string, number>) => {
    const before = get(session, object), next = snapshot(before);
    const graph = next.swarm;
    const composite = before.proposalKind === "composite" && before.composite;
    if (!attached || attached.session !== session || readMode(session).mode !== "normal" || before.stopped ||
        !graph || graph.state !== "active" || !before.rootId || !before.targetId || !before.ownerEpoch ||
        (before.proposalKind !== "direct" && (!composite || !compatibleGoal(before) || composite.record.proposal.supervision !== "none")) || !executionAuthorized(before) || !hasIndependentExecutionAuthorization(before))
      throw new Error("Switch requires an active authorized execution in its original session");
    if (!["crew", "swarm", "solo"].includes(mode) || mode === before.mode) throw new Error("Choose a different execution mode");
    const remaining = graph.tasks.filter(task => !taskSettled(task));
    if (!remaining.length) throw new Error("No unfinished tasks to transfer");
    for (const task of remaining) {
      const frozen = before.roleDigests?.[task.id];
      if (!frozen || attached.resolveRole?.(workflowTaskRole(task)) !== frozen) throw new Error(`Role binding changed for ${task.id}; review before switching`);
    }
    if (mode === "crew") {
      if (wave && (Object.keys(wave).length !== remaining.length || remaining.some(t => !Object.hasOwn(wave, t.id) || !Number.isSafeInteger(wave[t.id]) || wave[t.id]! < 1)))
        throw new Error("Provide a positive wave for each unfinished task only");
      next.wave = Object.fromEntries(graph.tasks.map(t => [t.id, t.state === "accepted" ? 1 : wave?.[t.id] ?? 1]));
    } else {
      if (wave) throw new Error("Only Crew accepts waves");
      delete next.wave;
    }
    validateWorkflowTaskGraph(mode, graph.tasks.map(t => ({ id: t.id, dependencies: t.dependencies, wave: next.wave?.[t.id] })));
    next.mode = mode;
    next.ownerEpoch = before.ownerEpoch + 1;
    next.generation++;
    const cursor = composite && composite.record.proposal.adapterId?.startsWith("dynamic.")
      ? attached.ledger.dynamicCheckpoint(attached.runId, before.rootId) : undefined;
    const suffix = composite ? `:${createHash("sha256").update(JSON.stringify([before.executionAuthorization!.scope, cursor?.seq ?? 0])).digest("hex")}` : "";
    const scope = `launch:${before.rootId}:${before.targetId}:${approvalDigest(next)}` + suffix;
    const pending = Boolean(cursor && JSON.parse(cursor.checkpoint).snapshot.state.control.flights.length) || graph.ownedChildren.length > 0 || remaining.some(t => !["ready", "failed"].includes(t.state) || t.decision === "unknown");
    return { before, next, scope, pending };
  };
  const runningChecks = new Set<string>();
  const requestedHere = new Set<string>();
  type Focus = { object?: string; ref?: WorkRef; originalId?: string; originalKind?: string; settled?: boolean };
  const focus = new Map<string, Focus>();
  function remember(session: string, target: Focus) {
    focus.set(session, target);
    pi.appendEntry?.("forge:work-focus", { session, target });
  }
  const api = {
    stopReceipts(state: WorkflowState) {
      const stops: Record<string, boolean> = Object.create(null);
      if (!attached || state.session !== attached.session) return stops;
      for (const task of state.swarm?.tasks ?? []) {
        const a = task.attempts.at(-1);
        if (!a) continue;
        try {
          const row = attached.ledger.getAttempt(a.callId);
          if (row.run_id === attached.runId && row.current_generation === attached.generation &&
              row.task_id === JSON.stringify([state.object, task.id]) && row.attempt === a.number)
            stops[a.callId] = row.stopped === 1;
        } catch { /* Legacy or missing attempt: no proof. */ }
      }
      return stops;
    },
    focusObject(session: string, object: string) { remember(session, { object }); },
    clearFocus(session: string) { focus.delete(session); },
    settleFocus(session: string) {
      const target = focus.get(session);
      if (target) target.settled = true;
    },
    focusedWork(session: string, prompt?: string) {
      const target = focus.get(session);
      if (!target) return;
      // A settled selection is a reference, not a session-wide default. Only
      // resolve a complete object phrase or an explicit reference to the selection.
      if (target.settled) {
        const id = target.object ?? target.originalId?.replace(/:[a-f0-9]{24}$/, "");
        if (!id || !prompt) return;
        const name = id.replace(/[^a-zA-Z0-9_]/gu, c => String.fromCharCode(92) + "u{" + c.codePointAt(0)!.toString(16) + "}");
        const kind = target.originalKind === "plan" ? "(?:plan|计划|任务)" : "(?:plan|crew|swarm|workflow|goal|dynamic|计划|任务|工作流|目标)";
        const selected = "(?:this|the selected|the current|selected|current|已选(?:中)?的?|当前的?|这[个份项]|该)";
        const action = "(?:continue|resume|review|verify|execute|update|check|继续(?:执行)?|接着做|恢复|检查|验收|修改)";
        const named = String.raw`(?:${selected}\s*)?(?:${kind}\s*)?${name}(?:\s*${kind})?`;
        const reference = String.raw`(?:${named}|${selected}\s*${kind})`;
        // Permit follow-up clauses, but don't treat a file extension as punctuation.
        const boundary = String.raw`(?=\s*(?:$|\.(?=\s|$)|[,;:!?，。；：！？]|并(?:且)?|然后|同时|接着|以及)|\s+(?:at|from|and|then)\s+)`;
        if (!new RegExp(String.raw`^(?:please\s+|请\s*)?${action}\s*${reference}${boundary}`, "iu").test(prompt.trim())) return;
      }
      if (target.object) {
        requireTrustedOwner();
        return { state: get(session, target.object) };
      }
      if (target.ref) {
        const project = requireProjectReader(session);
        const item = original(project, target.ref);
        if (item.notes?.work?.sources?.length) resolveWorkRecord(project, (item.definition as any).tasks ?? [], item.notes.work);
        return { item, path: target.ref.path };
      }
    },
    switchPreview,
    switchExecution(decision: Decision, mode: WorkflowState["mode"], wave?: Record<string, number>) {
      const { session, object } = decision;
      const { before, next, scope, pending } = switchPreview(session, object, mode, wave);
      if (!attached || decision.action !== "run" || decision.source !== "trusted-ui" || decision.generation !== before.generation ||
          decision.digest !== digest(before) || decision.shownVersion !== workflowVersion(before) || decision.scope !== scope ||
          !decision.expiresAt || decision.expiresAt <= now() || before.consumed.includes(decision.id) || !dependencies.verifyDecision?.(decision))
        throw new Error("Stale or untrusted switch decision");
      const freezeOriginal = () => {
        if (!before.paused) {
          persist(before, { ...before, paused: true, generation: before.generation + 1 });
        }
      };
      if (pending) {
        freezeOriginal();
        throw new Error("Dispatch frozen; verify writer stops and settle outstanding acceptance before confirming a switch again");
      }
      const proposed = digest(next);
      if (next.plan) next.approvedDigest = proposed;
      next.executionAuthorization = { decisionId: decision.id, session, digest: proposed, version: formatPlanVersion(proposed), scope,
        authorizedAt: before.composite ? before.executionAuthorization!.authorizedAt : now() };
      next.consumed.push(decision.id);
      let publish: (() => void) | undefined;
      if (before.composite) {
        if (!(launchService instanceof WorkflowLaunchService)) throw new Error("Composite launch owner unavailable");
        publish = launchService.prepareCompositeSwitch(before, next, attached.ledger, attached.runId, attached.generation);
      }
      try {
        attached.ledger.freezeWorkflow(attached.runId, attached.generation, session, object, JSON.stringify(before), JSON.stringify(next), next.ownerEpoch!, "switch", decision);
      } catch (error) {
        // A stopped graph projection can race a still-unconfirmed durable writer.
        // Never pause a newer owner if the exchange already won elsewhere.
        if (JSON.stringify(get(session, object)) === JSON.stringify(before)) freezeOriginal();
        throw error;
      }
      publish?.();
      return next;
    },
    configureRoleResolver(session: string, resolve: (role: string) => string | undefined) {
      if (!attached || attached.session !== session) throw new Error("workflow role resolver requires the attached session");
      attached.resolveRole = resolve;
    },
    attach(ledger: ForgeLedger, runId: string, generation: number, sessionId: string) {
      ledger.workflowSnapshot(runId, generation, sessionId);
      const scope = ledger.workflowScope(runId, generation, sessionId);
      requestedHere.clear();
      attached = { ledger, runId, generation, session: sessionId, project: scope.project, owner: ownerContexts.get(sessionId) };
      ledger.attachFiles?.(runId, () => {
        const project = requireTrustedOwner();
        if (resolvePermission({ sessionId, project, projectTrusted: true }).mode === "readOnly") throw new Error("read-only project");
        return project;
      });
      // Restore only this session's explicit row; a missing row is normal, never inferred from drafts.
      readMode(sessionId);
    },
    getMode(session: string): PlanModeState { return readMode(session); },
    setMode(session: string, mode: "normal" | "plan", selectedObject?: string, expectedEpoch?: number): PlanModeState {
      if (mode !== "normal" && mode !== "plan") throw new Error("invalid session mode");
      if (selectedObject !== undefined && (typeof selectedObject !== "string" || !selectedObject.trim())) throw new Error("invalid selected object");
      const current = readMode(session);
      if (expectedEpoch !== undefined && current.epoch !== expectedEpoch) throw new Error("session mode changed during confirmation");
      if (attached) {
        if (session !== attached.session) throw new Error("session mode belongs to another session");
        attached.ledger.setSessionMode(attached.runId, attached.generation, mode, mode === "plan" ? selectedObject : undefined);
      } else {
        modes.set(session, { mode, epoch: current.epoch + 1, ...(mode === "plan" && selectedObject ? { selectedObject } : {}) });
      }
      return readMode(session);
    },
    trustedCheckRoot: requireTrustedOwner,
    scopeStatus(goal: GoalState) {
      if (!goal.scope || !attached) throw Error("Attached scoped Goal required");
      return inspectScope(requireTrustedOwner(), attached.ledger, goal.scope);
    },
    executionAuthorized(session: string, object: string) { return executionAuthorized(get(session, object)); },
    hasIndependentExecutionAuthorization(session: string, object: string) { return hasIndependentExecutionAuthorization(get(session, object)); },
    version(session: string, object: string) { return workflowVersion(get(session, object)); },
    replace(state: WorkflowState, expectedGeneration: number) {
      const previous = get(state.session, state.object);
      if (previous.generation !== expectedGeneration || state.generation !== expectedGeneration) throw new Error("stale workflow object generation");
      const next = snapshot(state);
      if ((previous.paused || previous.stopped || next.paused || next.stopped || previous.goal?.supervisionPaused || next.goal?.supervisionPaused) && next.goal) delete next.goal.completionRequested;
      next.generation++;
      persist(previous, next);
      return get(state.session, state.object);
    },
    bind(state: WorkflowState) {
      if (!state.session || !state.object || (!attached && states.has(key(state.session, state.object)))) throw new Error("invalid or existing binding");
      if ((state.plan && parsePlan(state.plan).status !== "draft") || state.swarm || state.goal?.authorization || state.consumed.length || state.generation !== 0) {
        if (!dependencies.verifySnapshot?.(snapshot(state))) throw new Error("trusted recovery snapshot required");
      }
      if (state.plan && parsePlan(state.plan).status === "approved" && state.approvedDigest !== undefined && state.approvedDigest !== approvalDigest(state)) throw new Error("unverified approved plan");
      if (attached) {
        if (state.session !== attached.session) throw new Error("attachment binding mismatch");
        attached.ledger.workflowBind(attached.runId, attached.generation, state.session, state.object, JSON.stringify(state));
      } else states.set(key(state.session, state.object), snapshot(state));
    },
    getState(session: string, object: string) { return snapshot(get(session, object)); },
    snapshotView(session: string): { states: WorkflowState[]; errors: string[] } {
      if (dependencies.viewAvailability?.() === false) return { states: [], errors: ["Workflow history unavailable: ledger is not open"] };
      if (!attached) return { states: [...states.values()].filter(s => s.session === session).map(snapshot), errors: [] };
      if (session !== attached.session) return { states: [], errors: [] };
      const rows = attached.ledger.workflowSnapshot(attached.runId, attached.generation, session);
      const result: { states: WorkflowState[]; errors: string[] } = { states: [], errors: [] };
      rows.forEach((text, index) => {
        try {
          const state = JSON.parse(text) as WorkflowState;
          if (!state || typeof state !== "object" || state.session !== session || typeof state.object !== "string") throw Error("invalid workflow identity");
          result.states.push(state);
        } catch (error) { result.errors.push(`Workflow row ${index + 1} unreadable: ${String(error)}`); }
      });
      return result;
    },
    snapshot(session: string, object?: string) {
      if (attached) {
        if (session !== attached.session) return [];
        return attached.ledger.workflowSnapshot(attached.runId, attached.generation, session, object).map(text => JSON.parse(text) as WorkflowState);
      }
      return [...states.values()].filter(s => s.session === session && (object === undefined || s.object === object)).map(snapshot);
    },
    goalDecision: selectGoal,
    decisionDigest(session: string, object: string) { return digest(get(session, object)); },
    handoff(session: string, object: string, _targetSession: string): never {
      get(session, object);
      throw new Error("handoff refused: resume in the original session or prepare a new draft");
    },
    decide(decision: Decision) {
      const s = get(decision.session, decision.object);
      const before = snapshot(s);
      if (readMode(decision.session).mode === "corrupt") throw new Error("explicit session mode record is corrupt; only read-only operations are allowed until the trusted user explicitly chooses a mode");
      if (!decision.id || s.consumed.includes(decision.id) || decision.generation !== s.generation || decision.digest !== digest(s)) throw new Error("stale or mismatched decision");
      const displayedVersion = decision.shownVersion ?? workflowVersion(s);
      if (displayedVersion !== workflowVersion(s)) throw new Error("stale or mismatched decision version");
      if (decision.expiresAt !== undefined && (!Number.isSafeInteger(decision.expiresAt) || decision.expiresAt <= now())) throw new Error("trusted decision expired");
      if (["pause", "resume", "stop"].includes(decision.action) && s.swarm?.state === "closed") {
        throw new Error("execution already ended");
      }
      if (decision.action === "handoff" && (!decision.targetSession || decision.targetSession === decision.session || (!attached && states.has(key(decision.targetSession, s.object))))) throw new Error("invalid handoff target");
      if (decision.action === "handoff" || decision.action === "reopen") {
        const blocked = quiescenceIssue(s);
        if (blocked) throw new Error(`${decision.action} refused: object is not quiescent (${blocked})`);
      }
      if (decision.action === "handoff") throw new Error("handoff refused: resume in the original session or prepare a new draft");
      if (["approve", "approve_run", "reopen"].includes(decision.action) && !s.plan) throw new Error("no plan");
      if (decision.action === "run") {
        if (s.stopped) throw new Error("execution is stopped; explicit approval of a new revision is required");
        if (s.plan && (parsePlan(s.plan).status !== "approved" || s.approvedDigest !== digest(s))) throw new Error("approved matching plan version required");
        if (readMode(decision.session).mode === "plan") throw new Error("Exit Plan Mode before explicit run");
      }
      if (decision.action === "approve_run" && s.stopped) throw new Error("execution is stopped; reopen or discard before approving");
      if (decision.action === "attach_goal" || decision.action === "resume_goal") {
        const definition = decision.goal;
        if (!definition || !definition.description?.trim() || !Array.isArray(definition.checks) || !definition.checks.length) throw new Error("Goal decision requires a description and frozen checks");
        if (definition.checks.some(check => !check || (check.kind === "shell" ? typeof check.cmd !== "string" || !check.cmd.trim() : check.kind !== "contains" || typeof check.file !== "string" || !check.file.trim() || typeof check.text !== "string" || !check.text.trim()))) throw new Error("invalid frozen Goal check");
        if ((definition.maxMinutes !== undefined && (!Number.isFinite(definition.maxMinutes) || definition.maxMinutes <= 0)) || (definition.maxTurns !== undefined && (!Number.isSafeInteger(definition.maxTurns) || definition.maxTurns <= 0))) throw new Error("invalid Goal budget");
        if (s.stopped || s.paused) throw new Error("stopped or paused execution cannot change Goal supervision");
        if (s.plan && !executionAuthorized(s)) throw new Error("Goal change cannot bypass existing Plan execution authorization");
        if (decision.action === "attach_goal" && ((s.goal && !s.goal.completed) ||
            (s.rootId && list(s.session).some(other => other.rootId === s.rootId && other.goal && !other.goal.completed && !other.stopped)))) throw new Error("an active Goal is already attached");
        if (decision.action === "resume_goal") {
          if (!s.goal) throw new Error("there is no original Goal to resume");
          const mismatch = goalResumeMismatch(s.goal, definition);
          if (mismatch) throw new Error(mismatch);
          if (s.goal.activity || !matchesGoalBinding(s.goal, launchService?.currentGoalBinding?.(s.session))) throw new Error(supervisionUnverified);
        }
        const binding = launchService?.currentGoalBinding?.(s.session);
        if (!binding || (!definition.maxTurns && decision.action === "attach_goal")) throw new Error(supervisionUnverified);
        if (decision.action === "attach_goal") {
          s.goal = { id: definition.id ?? decision.id, description: definition.description, checks: structuredClone(definition.checks), binding,
            maxMinutes: definition.maxMinutes ?? 4320, maxTurns: definition.maxTurns!, noProgress: 0, turnsUsed: 0, elapsedMinutes: 0, startedAt: now() };
          s.goal.authorization = goalDigest(s.goal);
        }
        s.goal!.supervisionPaused = false;
        delete s.userIntervened;
        const verdict = judgeSupervision(s, binding, "enqueue", undefined, now());
        if (verdict.status === "blocked") throw new Error(verdict.reasons.join("; "));
        noteGoalContinuation(s, `decision:${decision.id}`);
      }
      if (decision.action === "approve" || decision.action === "approve_run") {
        const status = parsePlan(s.plan!).status;
        if (status !== "draft" && status !== "approved") throw new Error(`plan status ${status} cannot be approved`);
      }
      if (!dependencies.verifyDecision?.(decision)) throw new Error("trusted decision unavailable");
      // Legacy resume-after-stop is an idempotent read, never a new decision.
      if (s.swarm?.state === "stopped" && ["pause", "resume", "stop"].includes(decision.action)) return before;
      // Freeze the entire graph, including later waves, before consuming the decision.
      const roles = (decision.action === "run" || decision.action === "approve_run") && s.swarm
        ? Object.fromEntries(s.swarm.tasks.map(task => {
            const digest = (attached ? attached.resolveRole : dependencies.resolveRole)?.(workflowTaskRole(task));
            if (!digest) throw new Error(`Workflow role binding unavailable for ${task.id}; verify before execution`);
            return [task.id, digest];
          })) : undefined;
      let goalDecision: DecisionInput | undefined;
      if (attached) {
        const identity = attached.ledger.workflowIdentity(attached.runId, s.session, s.object);
        if (!identity?.workflow_id) throw new Error("workflow identity unavailable for decision");
        const input = {
          decisionId: decision.id, workflowId: identity.workflow_id, action: decision.action,
          scope: decision.scope ?? decision.object, digest: decision.digest, shownVersion: displayedVersion,
          session: decision.session, source: decision.source ?? "trusted-ui",
          ...(decision.expiresAt !== undefined ? { expiresAt: decision.expiresAt } : {}),
        };
        if (decision.action === "attach_goal" || decision.action === "resume_goal") goalDecision = input;
        else {
          attached.ledger.recordDecision(attached.runId, attached.generation, input);
          if (!attached.ledger.consumeDecision(attached.runId, attached.generation, decision.id, {
            workflowId: identity.workflow_id, action: decision.action, digest: decision.digest,
            shownVersion: displayedVersion, session: decision.session,
          })) throw new Error("trusted decision could not be consumed or expired");
        }
      }
      const stamp = new Date(now()).toISOString();
      const approveCurrent = () => {
        const doc = parsePlan(s.plan!);
        if (doc.status === "draft") s.plan = transitionStatus(s.plan!, "approved", stamp);
        else if (doc.status !== "approved") throw new Error(`plan status ${doc.status} cannot be approved`);
        s.approvedDigest = digest(s);
        s.revision = (s.revision ?? 0) + 1;
        delete s.planCompletion;
      };
      const authorize = () => {
        if (roles) s.roleDigests = roles;
        const d = digest(s), v = formatPlanVersion(d);
        s.executionAuthorization = { decisionId: decision.id, digest: d, version: v, session: decision.session, ...(decision.scope ? { scope: decision.scope } : {}), authorizedAt: now() };
      };
      if (decision.action === "approve") { approveCurrent(); delete s.executionAuthorization; }
      if (decision.action === "approve_run") { approveCurrent(); authorize(); }
      if (decision.action === "run") { authorize(); }
      if (decision.action === "reopen") {
        if (parsePlan(s.plan!).status === "done") {
          s.plan = transitionStatus(appendReopenSection(s.plan!, stamp, decision.scope), "approved", stamp);
        } else if (parsePlan(s.plan!).status === "draft") {
          s.plan = transitionStatus(s.plan!, "approved", stamp);
        } else if (parsePlan(s.plan!).status !== "approved") throw new Error("plan cannot be reopened");
        delete s.approvedDigest; delete s.planCompletion; delete s.executionAuthorization;
        s.revision = (s.revision ?? 0) + 1;
      }
      if (decision.action === "pause") s.paused = true;
      if (decision.action === "resume") {
        s.paused = false;
      }
      if (decision.action === "stop") { s.stopped = true; delete s.executionAuthorization; if (s.swarm) s.swarm.state = "stopped"; }
      if (decision.action === "discard") {
        s.stopped = true; delete s.executionAuthorization; delete s.approvedDigest;
        if (s.swarm) s.swarm.state = "stopped";
        if (s.plan) {
          const status = parsePlan(s.plan).status;
          if (status === "draft" || status === "approved") s.plan = transitionStatus(s.plan, "abandoned", stamp);
        }
      }
      if ((before.paused || before.stopped || s.paused || s.stopped || before.goal?.supervisionPaused || s.goal?.supervisionPaused) && s.goal) delete s.goal.completionRequested;
      s.consumed.push(decision.id); s.generation++;
      persist(before, s, goalDecision);
      return get(decision.session, decision.object);
    },
    dynamicStageProof(run: WorkflowState, task: string, final = false) {
      if (!attached || !run.rootId || !run.composite) throw Error("Missing Dynamic owner");
      const root = api.dynamicStore<import("./dynamic/runtime.js").Live>(run.session).read(run.rootId);
      const { state, definition } = root;
      if (definition.version !== run.composite.record.digest || definition.decisionId !== run.executionAuthorization?.decisionId || state.control.frozen)
        throw Error("Dynamic decision changed");
      if (final) {
        if (!state.complete || run.swarm?.state !== "closed") throw Error("Dynamic final checks pending");
        deliverySummary(root);
      }
      const stage = Object.values(state.engine.instances).find(i => i.path === `body/${task}`);
      const child = stage?.intent && state.children[stage.intent.key];
      if (!child || stage?.state !== "accepted" || !child.tasks.length || dynamicDigest(child) !== stage.evidence) throw Error(`pending stage ${task}`);
      const evidence = child.tasks.map(t => {
        const id = t.attempts.at(-1)?.callId;
        const a = state.attempts.find(item => item.id === id);
        if (!id || t.state !== "accepted" || !a?.stop || !a.acceptance || !a.receipt) throw Error(`pending stage ${task}/${t.id}`);
        const row = attached!.ledger.getAttempt(id);
        if (row.stopped !== 1 || row.accepted !== 1 || row.task_id !== JSON.stringify([run.object, `leaf.${id}`]) ||
            row.evidence !== JSON.stringify([a.acceptance])) throw Error(`unverified stage ${task}/${t.id}`);
        for (const artifact of state.artifacts.filter(item => item.attempt === id))
          if (dynamicDigest(capture(root, id, artifact.key)) !== dynamicDigest(artifact)) throw Error(`changed artifact ${artifact.key}`);
        return { id, acceptance: a.acceptance };
      });
      return { task, attempt: stage.evidence, evidence };
    },
    // Replay from the authoritative accepted attempt, never from a Worker report or the selected document.
    settleMapped(session: string, object: string) {
      const run = get(session, object);
      const pending: string[] = [];
      if (!attached || attached.session !== session || !run.swarm || !run.mappedPlans) return pending;
      for (const plan of run.mappedPlans) {
        for (const entry of new Set(plan.links.map(l => l.entry))) {
          try {
            const linked = plan.links.filter(l => l.entry === entry);
            const proof = linked.map(link => {
              if (run.composite?.record.proposal.adapterId?.startsWith("dynamic.")) return api.dynamicStageProof(run, link.task);
              const task = run.swarm!.tasks.find(t => t.id === link.task), a = task?.attempts.at(-1);
              if (!a?.evidence?.length || task?.state !== "accepted" || task.intervention) throw Error(`pending ${link.task}`);
              const row = attached!.ledger.getAttempt(a.callId);
              if (row.accepted !== 1 || row.stopped !== 1 || row.task_id !== JSON.stringify([object, link.task]) || row.attempt !== a.number ||
                  row.evidence !== JSON.stringify(a.evidence) || (row.run_id !== attached!.runId && !attached!.ledger.canControlAttempt(a.callId, attached!.runId, attached!.generation)))
                throw Error(`unverified attempt ${link.task}`);
              return { task: task.id, attempt: a.callId, evidence: a.evidence };
            });
            const current = get(session, plan.objectId);
            const evidence = JSON.stringify({ revision: plan.revision, proof });
            if (current.revision !== plan.revision || digest(current) !== plan.digest) throw Error("source revision changed");
            if (current.taskEvidence?.some(e => e.n === entry && e.evidence === evidence)) continue;
            verifyPlanMirror(current);
            api.tick(session, plan.objectId, entry, evidence);
          } catch (error) { pending.push(`${plan.objectId}/${entry}: ${error instanceof Error ? error.message : String(error)}`); }
        }
      }
      return pending;
    },
    tick(session: string, object: string, task: number, evidence?: string) {

      const s = get(session, object);
      if (!s.plan || s.paused || s.stopped || s.approvedDigest !== digest(s) || parsePlan(s.plan).status !== "approved") throw new Error("plan not approved or changed");
      const before = snapshot(s);
      verifyPlanMirror(before);
      const row = parsePlan(s.plan).tasks.find(t => t.n === task);
      if (row?.done && evidence?.trim() && s.taskEvidence?.some(e => e.n === task && e.text === row.text && e.evidence === evidence)) return snapshot(s);
      const source = new Date(now()).toISOString();
      if (!row?.done || !evidence?.trim()) s.plan = tickTask(s.plan, task, source);
      if (row && evidence?.trim()) (s.taskEvidence ??= []).push({ n: task, text: row.text, evidence, source });
      if (s.goal && !row?.done) noteGoalProgress(s, `plan:${object}:${task}:${s.revision ?? 0}:${s.generation}`, false);
      s.generation++;
      persist(before, s);
      return snapshot(s);
    },
    closeExecution(session: string, object: string, mode: "crew" | "swarm") {
      const s = get(session, object), ledger = s.swarm;
      if (s.mode !== mode || !ledger || ledger.state === "closed" || !ledger.tasks.every(taskSettled) || ledger.ownedChildren.length) throw new Error("Execution has unfinished tasks or unconfirmed children");
      const blocked = quiescenceIssue(s, true);
      if (blocked) throw new Error(`Execution close refused: object is not quiescent (${blocked})`);
      const before = snapshot(s);
      s.swarm!.state = "closed"; s.generation++;
      persist(before, s);
      return get(session, object);
    },
    recordProgress(session: string, object: string, eventId: string, options: { continuation?: boolean } = {}) {
      const before = get(session, object);
      if (!before.goal) return false;
      const next = snapshot(before);
      if (!noteGoalProgress(next, eventId, options.continuation === true)) return false;
      next.generation++;
      persist(before, next);
      return true;
    },
    noteContinuation(session: string, object: string, eventId: string) {
      const before = get(session, object);
      if (!before.goal) return false;
      const next = snapshot(before);
      if (!noteGoalContinuation(next, eventId)) return false;
      next.generation++;
      persist(before, next);
      return true;
    },
    beginGoalActivity(session: string, object: string, goalId: string, wakeId: string) {
      const s = get(session, object), goal = s.goal;
      if (!goal || goal.id !== goalId || goal.activity || goal.activeSince !== undefined || goal.completed ||
          queue(session).some(other => liveGoal(other.goal!))) return false;
      const before = snapshot(s);
      goal.activity = { wakeId, turns: [] };
      goal.activeSince = now();
      s.generation++;
      persist(before, s);
      markGoalLive(wakeId, true);
      return true;
    },
    accountGoalActivity(session: string, object: string, wakeId: string, event: { turnId: string } | { aborted: boolean }) {
      const s = get(session, object), goal = s.goal;
      if (!goal?.activity || goal.activity.wakeId !== wakeId || !liveGoal(goal)) return;
      const before = snapshot(s);
      if ("turnId" in event) {
        if (!event.turnId || goal.activity.turns.includes(event.turnId)) return;
        goal.activity.turns.push(event.turnId);
        goal.lastTurnId = event.turnId;
        goal.turnsUsed++;
      } else {
        const ended = now();
        if (!Number.isFinite(ended) || (goal.activeSince !== undefined && ended < goal.activeSince)) {
          markGoalLive(wakeId, false);
          return;
        }
        if (goal.activeSince !== undefined) goal.elapsedMinutes += (ended - goal.activeSince) / 60000;
        delete goal.activeSince;
        if (event.aborted || !goal.activity.turns.length) goal.supervisionPaused = true;
        delete goal.activity;
        if (!goal.supervisionPaused && !s.userIntervened && !s.paused && !s.stopped && !goal.completed && !goal.completionRequested) {
          goal.noProgress = goal.progressSinceSettlement ? 0 : goal.noProgress + 1;
          goal.progressSinceSettlement = false;
          if (!goal.scope && !goalBudgetReason(goal, ended)) noteGoalContinuation(s, `settled:${goal.lastTurnId}`);
        }
      }
      s.generation++;
      persist(before, s);
      if ("aborted" in event) markGoalLive(wakeId, false);
    },
    goalContinuations(session: string, object: string): string[] {
      const goal = get(session, object).goal;
      if (!goal || !goalAuthorized(goal) || goal.completed) return [];
      return [...(goal.continuationEvents ?? [])];
    },
    async accept(session: string, object: string, evidence: CloseCheck[], signal?: AbortSignal) {
      const s = get(session, object);
      if (!s.plan || s.paused || s.stopped || s.approvedDigest !== digest(s) || parsePlan(s.plan).status !== "approved" || !executionAuthorized(s)) throw new Error("plan not approved or execution not authorized");
      const before = snapshot(s);
      const doc = parsePlan(s.plan);
      verifyPlanMirror(before);
      const failures = closeCheckFailures(doc, evidence);
      const mappedGaps = () => list(session).flatMap(run => (run.mappedPlans ?? [])
        .filter(p => p.objectId === object && p.revision === s.revision && p.digest === digest(s))
        .flatMap(p => p.links.filter(link => {
          if (run.composite?.record.proposal.adapterId?.startsWith("dynamic.")) {
            try {
              const proof = api.dynamicStageProof(run, link.task, true);
              return !s.taskEvidence?.some(e => {
                if (e.n !== link.entry) return false;
                try {
                  const receipt = JSON.parse(e.evidence);
                  return receipt.revision === p.revision && receipt.proof.some((item: unknown) => dynamicDigest(item) === dynamicDigest(proof));
                } catch { return false; }
              });
            } catch { return true; }
          }
          const t = run.swarm?.tasks.find(t => t.id === link.task);
          const attempt = t?.attempts.at(-1);
          return !t || t.state !== "accepted" || !attempt?.evidence?.length || !s.taskEvidence?.some(e => {
            if (e.n !== link.entry) return false;
            try {
              const receipt = JSON.parse(e.evidence);
              return receipt.revision === p.revision && receipt.proof.some((item: any) => item.task === t.id && item.attempt === attempt.callId && JSON.stringify(item.evidence) === JSON.stringify(attempt.evidence));
            } catch { return false; }
          });
        }).map(l => `Unsettled mapped task: ${run.object}/${l.task} → ${object}/${l.entry}`)));
      failures.push(...mappedGaps());
      for (const item of evidence) if (item.pass && !item.evidence.trim()) failures.push(`missing evidence: ${item.criterion}`);
      if (s.swarm) {
        if (s.swarm.state !== "closed") failures.push("Execution layer is not closed");
        if (s.swarm.tasks.some(t => t.state !== "accepted")) failures.push("Execution tasks are not all accepted");
        if (s.swarm.ownedChildren.length) failures.push("Execution has unconfirmed children");
      }
      if (failures.length) return { failures, state: snapshot(s) };
      if (signal?.aborted) throw new Error("workflow acceptance cancelled");
      let results: Array<{pass: boolean; evidence: string}> = [];
      if (doc.checks.length) {
        results = await checkPlan(before, doc.checks, signal);
        if (signal?.aborted) throw new Error("workflow acceptance cancelled");
        if (results.length !== doc.checks.length || results.some(r => !r.pass || !r.evidence?.trim())) failures.push("frozen checks failed or missing evidence");
      }
      checkState(before);
      verifyPlanMirror(before);
      failures.push(...mappedGaps());
      if (!failures.length) {
        s.plan = transitionStatus(s.plan, "done", new Date().toISOString()); s.approvedDigest = undefined; delete s.executionAuthorization; s.planCompletion = { digest: digestPlan(s.plan), evidence: structuredClone(evidence), checks: results };
        if (s.goal) noteGoalProgress(s, `check:plan:${object}:${digestPlan(s.plan)}`, false);
        s.generation++; persist(before, s);
      }
      return { failures, state: snapshot(s) };
    },
    requestGoalCompletion(session: string, object: string) {
      const s = get(session, object), before = snapshot(s);
      if (!s.goal || !goalAuthorized(s.goal) || s.goal.completed || s.paused || s.stopped || s.userIntervened || s.goal.supervisionPaused || selectGoal(session).object !== object) throw new Error("active authorized queue head required");
      const current = get(session, object);
      if (current.generation !== before.generation) throw new Error("workflow changed; retry completion request");
      s.goal.completionRequested = true; delete s.goal.completionFailures; s.generation++;
      const request = key(session, object);
      requestedHere.add(request);
      try { persist(before, s); } catch (error) { requestedHere.delete(request); throw error; }
      return get(session, object);
    },
    failGoalCompletion(session: string, object: string, error: string) {
      const s = get(session, object), before = snapshot(s);
      if (!s.goal?.completionRequested) return;
      delete s.goal.completionRequested; s.goal.completionFailures = [error]; s.goal.supervisionPaused = true; s.generation++; persist(before, s);
    },
    async settlePendingGoals(session: string, current: () => boolean, warn?: (error: unknown) => void) {
      const owner = attached;
      if (current() && readMode(session).mode === "normal" && !owner?.ledger.claimedWakes(owner.runId).length && !queue(session).some(s => liveGoal(s.goal!))) {
        const head = selectGoal(session).object;
        const state = head && get(session, head);
        if (state && state.goal?.scope && state.goal.binding && state.goal.id && process.env.PI_FORGE_AUTO_WAKE_ENABLED !== "0" && !reason(state)) {
          try {
            const status = api.scopeStatus(state.goal);
            if (!status.failures.length) api.requestGoalCompletion(session, state.object);
            else {
              const observation = JSON.stringify(status);
              if (state.goal.scopeObservation !== observation) {
                const before = snapshot(state);
                state.goal.scopeObservation = observation;
                noteGoalProgress(state, "scope:" + createHash("sha256").update(observation).digest("hex"), true);
                state.generation++; persist(before, state);
              }
            }
          } catch (error) { warn?.(error); }
        }
      }
      for (const { object } of queue(session).filter(pendingCompletion)) {
        if (attached !== owner || !current() || readMode(session).mode !== "normal" ||
            owner?.ledger.claimedWakes(owner.runId).length || queue(session).some(s => liveGoal(s.goal!))) return;
        const state = get(session, object);
        if (!pendingCompletion(state) || runningChecks.has(key(session, object))) continue;
        try { await api.completeGoal(session, object); }
        catch (error) {
          warn?.(error);
          if (attached !== owner || !current()) return;
          try {
            if (get(session, object).generation === state.generation) api.failGoalCompletion(session, object, String(error));
          } catch (failure) { warn?.(failure); }
        }
      }
    },
    goalChecksRunning(session: string, object: string) { return runningChecks.has(key(session, object)); },
    async completeGoal(session: string, object: string, signal?: AbortSignal) {
      const s = get(session, object), before = snapshot(s);
      if (!s.goal || s.goal.completed || s.paused || s.stopped || s.userIntervened || s.goal.supervisionPaused) throw new Error("active goal required");
      if (goalAuthorized(s.goal)) {
        verifyPlanMirror(before);
        if (s.plan && !verifiedPlanCompletion(s)) throw new Error("verified plan completion evidence required");
        if (s.composite?.record.proposal.adapterId?.startsWith("dynamic.") && s.rootId) {
          // A Dynamic task is a template; the checkpoint holds accepted instances.
          const root = api.dynamicStore<Delivery & { complete?: boolean }>(session).read(s.rootId);
          if (!root.state.complete || s.swarm?.state !== "closed" || root.definition.decisionId !== s.executionAuthorization?.decisionId ||
              root.definition.version !== s.composite.record.digest) throw new Error("Dynamic execution not verified complete");
          deliverySummary(root);
        } else if (s.swarm && (s.swarm.state !== "closed" || s.swarm.tasks.some(t => t.state !== "accepted") || s.swarm.ownedChildren.length)) throw new Error("execution not verified complete");
        if (s.plan && parsePlan(s.plan).status !== "done") throw new Error("plan not complete");
        if (signal?.aborted) throw new Error("goal completion cancelled");
        const checkKey = key(session, object);
        if (runningChecks.has(checkKey)) throw new Error("Goal checks already running");
        runningChecks.add(checkKey);
        const checks = s.goal.checks ?? [];
        let results: Awaited<ReturnType<typeof checkPlan>>;
        try {
          const prior = s.goal.scope && api.scopeStatus(s.goal);
          results = prior?.failures.length ? [] : await checkPlan(before, checks, signal);
          if (signal?.aborted) throw new Error("goal completion cancelled");
          checkState(before);
          verifyPlanMirror(before);
          if (s.goal.scope) {
            const status = api.scopeStatus(s.goal);
            const failures = prior?.failures.length ? prior.failures : status.failures;
            if (failures.length) {
              if (s.goal.completionRequested) {
                delete s.goal.completionRequested;
                s.goal.completionFailures = failures;
                s.generation++; persist(before, s);
              }
              return { failures, state: snapshot(s) };
            }
            s.goal.scopeEvidence = status.evidence;
          }
        } finally {
          runningChecks.delete(checkKey);
        }
        if (results.length !== checks.length || results.some(r => !r.pass || !r.evidence?.trim())) {
          if (s.goal.completionRequested) { delete s.goal.completionRequested; s.goal.completionFailures = ["frozen checks failed or missing evidence"]; s.goal.supervisionPaused = true; s.generation++; persist(before, s); }
          return { failures: ["frozen checks failed or missing evidence"], state: snapshot(s) };
        }
        delete s.goal.completionRequested; s.goal.completed = true; s.goal.completionEvidence = results; s.generation++; persist(before, s); return { failures: [], state: get(session, object) };
      }
      throw new Error("trusted goal approval required");
    },
    dispatch(session: string, object: string): SwarmTask[] {
      const s = get(session, object);
      if (s.paused || s.stopped || readMode(session).mode !== "normal" || !executionAuthorized(s)) return [];
      // Deferred composite stages belong exclusively to the registered root adapter.
      if (s.proposalKind === "composite") return [];
      // A queue position cannot substitute for a pre-send model veto.
      if ((s.goal || s.goalHistory?.length) && !hasIndependentExecutionAuthorization(s)) return [];
      if (!s.swarm) return [];
      return selectModeReady({ swarm: s.swarm, mode: s.mode, wave: s.wave }, task => {
        if (!s.mappedPlans || !launchService?.checkSourceForResume) return true;
        try { launchService.checkSourceForResume(s, task.id); return true; }
        catch { return false; }
      });
    },
    configureDynamic(host: import("./dynamic/entry.js").DynamicHost) { dynamicHost = host; },
    getDynamicHost() { return dynamicHost; },
    dynamicStore<T = unknown>(session: string) {
      if (!attached || attached.session !== session) throw new Error("Dynamic requires the current controlled session");
      return new DynamicStore<T>(attached.ledger, attached.runId, attached.generation, session, attached.project);
    },
    reportIndex(session: string) {
      if (!attached || attached.session !== session) throw new Error("current owner required");
      return attached.ledger.workflowFileIndex(requireTrustedOwner());
    },
    fileReceipts() { return attached?.ledger.fileReceipts?.() ?? []; },
    projectViewRecords(session: string, kind: "plan" | "goal" | "dynamic") {
      if (!attached || attached.session !== session) throw new Error("current owner required");
      return attached.ledger.projectViewRecords(requireTrustedOwner(), kind);
    },
    personalTemplateIndex(session: string) {
      if (!attached || attached.session !== session) throw new Error("current owner required");
      requireTrustedOwner();
      const root = attached.ledger.templateRoot(), dir = dirname(workflowPath(root, "templates/probe"));
      return (existsSync(dir) ? readdirSync(dir) : []).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => {
        const revision = name.slice(0, -5);
        try {
          const value = JSON.parse(readWorkflowFile(root, `templates/${name}`)!);
          if (value.revision !== revision || !verifiedTemplateValue(value, revision)) throw Error("invalid template");
          return { scope: "personal", name: value.name, revision, parameters: value.parameters, defaults: value.defaults, required: Object.keys(value.parameters).filter(k => !Object.hasOwn(value.defaults ?? {}, k)) };
        } catch { return { scope: "personal", error: true, revision }; }
      });
    },
    projectWriter(session: string, context: ExtensionContext) {
      const project = requireProjectReader(session, context);
      if (readMode(session).mode !== "normal" || resolvePermission({ sessionId: session, project, projectTrusted: true }).mode === "readOnly") throw Error("Project write permission unavailable");
      const index = attached?.session === session && attached.project === project ? attached.ledger.workflowFileIndex(project) : undefined;
      return { project, index };
    },
    rememberDocument(session: string, project: string, receipt: WorkRef & { id: string; kind: string }) {
      const slot = JSON.stringify([session, project]);
      const ref = { path: receipt.path, digest: receipt.digest };
      if (selections.get(slot)?.path === receipt.path) selections.set(slot, ref);
      remember(session, { ref, originalId: receipt.id, originalKind: receipt.kind });
    },
    createProjectPlan(session: string, object: string, plan: string, context: ExtensionContext) {
      const { project } = api.projectWriter(session, context);
      const item = portableWorkflowState({ object, plan })[0]!;
      if (queryProject(project, undefined, { kind: "plan", status: "all", search: item.id }, true).items.some(row => row.id === item.id)) throw Error("Plan identity already exists; select its original to edit");
      return saveProjectWorkflowFile(project, item, undefined);
    },
    hasCurrentOwner(session: string) { return attached?.session === session; },
    projectOriginals(session: string, query: import("./project-work.js").ProjectQuery, fullView = false, context?: ExtensionContext) {
      const root = requireProjectReader(session, context);
      const ledger = attached?.session === session && attached.project === root ? attached.ledger : undefined;
      const result = queryProject(root, ledger, query, fullView);
      for (const row of result.items) if (row.item && row.sources?.length) {
        for (const error of documentSourceIssues(root, row.sources)) result.issues.push({ path: row.path, error });
      }
      return result;
    },
    planProgressRef(session: string, object: string) {
      if (!attached || attached.session !== session) throw new Error("current owner required");
      const project = requireTrustedOwner(), state = get(session, object);
      if (!state.plan) throw Error("No plan");
      const id = attached.ledger.workflowIdentity(attached.runId, session, object)?.workflow_id;
      const plan = id && portableWorkflowState({ ...state, goal: undefined }, id)[0];
      const index = attached.ledger.workflowFileIndex(project);
      const entry = plan && index.get("plan", plan.id);
      if (!entry || !plan) throw Error("Plan original unavailable");
      const resolved = verifyOriginalScope(project, index, plan, { readOnly: true });
      if (!resolved) throw Error("Plan original unavailable");
      const rows = queryProject(project, attached.ledger, { kind: "plan", path: resolved, status: "all", detail: true }).items;
      if (rows.length !== 1 || !rows[0]!.path || !rows[0]!.digest || rows[0]!.id !== plan.id) throw Error("Plan original changed or unavailable");
      return rows[0]!;
    },
    projectFileAction(session: string, args: string, context?: ExtensionContext): unknown {
      const [action = "list", kind, id, next] = args.trim() ? args.trim().split(/\s+/) : [];
      const input = () => JSON.parse(args.trim().slice(action.length).trim() || "{}");
      const documentAction = ["query", "select", "archive", "patch", "reindex"].includes(action);
      const project = documentAction ? requireProjectReader(session, context) : requireTrustedOwner();
      const slot = JSON.stringify([session, project]);
      if (action === "query") {
        const result = api.projectOriginals(session, input(), false, context);
        return { ...result, selected: selections.get(slot) };
      }
      if (action === "select") {
        const { path, digest } = input();
        const item = original(project, { path, digest });
        if (item.notes?.work?.sources?.length) resolveWorkRecord(project, (item.definition as any).tasks ?? [], item.notes.work);
        selections.set(slot, { path, digest });
        pi.appendEntry?.("forge:original-selected", { session, kind: item.kind, id: item.id, path });
        focus.set(session, { ref: { path, digest }, originalId: item.id, originalKind: item.kind });
        return { path, digest, item, missing: missingBindings(item), dispatched: false };
      }
      if (["archive", "patch", "reindex"].includes(action)) {
        if (readMode(session).mode !== "normal" || resolvePermission({ sessionId: session, project, projectTrusted: true }).mode === "readOnly") throw Error("Project write permission unavailable");
        const index = attached?.session === session && attached.project === project ? attached.ledger.workflowFileIndex(project) : undefined;
        if (action === "archive") return archivePlans(project, index, input());
        const receipt = patchOriginal(project, index, input(), action === "reindex");
        api.rememberDocument(session, project, receipt);
        return receipt;
      }
      if (!attached || attached.session !== session) throw new Error("current owner required");
      const ledger = attached.ledger;
      const root = ledger.templateRoot();
      if (["personal", "use", "derive", "export"].includes(action) && resolvePermission({ sessionId: session, project, projectTrusted: true }).mode === "readOnly") throw new Error("read-only project");
      if (action === "preview" || action === "export") return ledger.exportProjectDefinitions(project, action === "export");
      if (action === "personal") {
        const template = api.dynamicStore(session).view(kind);
        const relative = `templates/${template.revision}.json`;
        const text = JSON.stringify(template, null, 2) + String.fromCharCode(10);
        if (readWorkflowFile(root, relative) !== text) atomicWorkflowFile(root, relative, text, undefined);
        return { scope: "personal", path: relative, name: template.name, revision: template.revision };
      }
      const entries = ledger.listProjectWorkflowFiles(project);
      if (action === "templates" || action === "template") {
        const templates = entries.flatMap(({ item }) => {
          if (item?.kind !== "template") return [];
          const { revision } = item;
          const t = item.definition as import("./dynamic/store.js").Template;
          return [verifiedTemplateValue(item.definition, revision)
            ? { scope: "project", name: t.name, revision, parameters: t.parameters, defaults: t.defaults, required: Object.keys(t.parameters).filter(k => !Object.hasOwn(t.defaults ?? {}, k)), purpose: item.notes?.purpose, descriptions: item.notes?.descriptions }
            : { scope: "project", error: true, revision }];
        });
        const catalog = [...templates, ...api.personalTemplateIndex(session)];
        if (action === "templates") return catalog;
        const selector = input();
        const matches = catalog.filter(t => t.name && t.name === selector.name &&
          (selector.scope === undefined || selector.scope === t.scope) && (selector.revision === undefined || selector.revision === t.revision));
        if (matches.length !== 1) throw Error(`Template missing or ambiguous; choose scope and revision: ${JSON.stringify(matches)}`);
        const { scope, revision } = matches[0];
        const raw = scope === "personal" ? JSON.parse(readWorkflowFile(root, `templates/${revision}.json`)!) :
          entries.find(e => e.item?.kind === "template" && e.item.revision === revision)?.item?.definition;
        const verified = verifiedTemplateValue(raw, revision);
        if (!verified) throw Error("Template changed; rediscover before preparing");
        return { ...JSON.parse(verified), scope, revision };
      }
      if (action === "use") {
        if (!["project", "personal"].includes(kind) || !/^[a-f0-9]{64}$/.test(id)) throw new Error("use <project|personal> <revision>");
        const raw = kind === "personal" ? JSON.parse(readWorkflowFile(root, `templates/${id}.json`)!) : entries.find(e => e.item?.kind === "template" && e.item.revision === id)?.item?.definition;
        const value = verifiedTemplateValue(raw, id);
        if (!value) throw new Error("template changed; review before deriving");
        const { name, parameters } = raw;
        const files = ledger.saveDynamicTemplate(attached.runId, attached.generation, id, value);
        return { name, revision: id, ledger: "saved", files, dispatched: false, missing: ["bindings", ...Object.keys(parameters)] };
      }
      if (action === "list") return entries.map(({ path, item, error }) => ({ path, kind: item?.kind, id: item?.id, revision: item?.revision, error }));
      const entry = entries.find(e => e.item && e.item.kind === kind && e.item.id === id);
      if (!entry?.item) throw new Error("select kind and id from files list");
      const { item } = entry;
      if (action === "view") return { ...entry, source: readWorkflowFile(project, entry.path), missing: missingBindings(item) };
      if (action !== "derive" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(next ?? "")) throw new Error("derive <kind> <id> <new-id>");
      if (entries.some(e => e.item && e.item.kind === kind && e.item.id === next)) throw new Error("new id required");
      if (kind === "plan") {
        const d = item.definition as import("./plan-file.js").PlanInput;
        api.bind({ session, object: next, mode: "solo", generation: 0, revision: 0, paused: false, stopped: false, consumed: [], plan: renderPlan({ goal: d.goal, context: d.context, approach: d.approach, risks: d.risks, tasks: d.tasks, acceptance: d.acceptance, requirements: d.requirements, nonGoals: d.nonGoals, checkPurposes: d.checkPurposes }, new Date().toISOString()) });
        return { files: ledger.fileReceipts(), dispatched: false };
      }
      if (!["goal", "crew", "swarm", "dynamic"].includes(kind)) throw new Error("unsupported draft kind");
      const missing = missingBindings(item);
      const draft = { kind: item.kind, title: item.title, definition: item.definition, missing };
      const state = { session, object: next, mode: "solo" as const, generation: 0, revision: 0, paused: false, stopped: false, consumed: [], projectDraft: draft,
        ...(kind === "goal" ? { goal: { description: String((item.definition as any).description ?? ""), checks: [], maxMinutes: 4320, maxTurns: 1, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0 } } : {}) };
      api.bind(state);
      return { files: ledger.fileReceipts(), missing, dispatched: false };
    },
    verifyMirror: verifyPlanMirror,
    getLaunchService() { return launchService; },
    configureLaunch(service: WorkflowLaunchServiceContract) { launchService = service; },
  };
  return api;
}
