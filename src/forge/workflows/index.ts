import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { canonicalClaimPath, type ForgeLedger } from "../ledger.js";
import { runCheck } from "../tools/run-check.js";
import { isAbsolute } from "node:path";
export const MAX_FROZEN_CHECKS = 24;
export const MAX_TOTAL_CHECK_MS = 600_000;
import { closeCheckFailures, parsePlan, tickTask, transitionStatus, type CloseCheck, type PlanCheck } from "./plan-file.js";
import { selectSwarmReady, swarmClaimsConflict, type SwarmLedger, type SwarmTask } from "./swarm-scheduler.js";

export * as planFile from "./plan-file.js";
export * as goalFile from "./goal-file.js";
export * as crewGate from "./crew-gate.js";
export * as swarmScheduler from "./swarm-scheduler.js";

export type Decision = { id: string; session: string; object: string; generation: number; digest: string; action: "approve" | "pause" | "resume" | "stop" | "reopen" | "discard" | "handoff"; targetSession?: string };
export type GoalState = { maxMinutes: number; elapsedMinutes: number; turnsUsed: number; maxTurns: number; noProgress: number; completed?: boolean; description?: string; checks?: PlanCheck[]; authorization?: string; startedAt?: number; lastTurnId?: string; progressSinceSettlement?: boolean; completionEvidence?: Array<{pass: boolean; evidence: string}>; activeSince?: number; completionRequested?: boolean; completionFailures?: string[] };
export type WorkflowState = { session: string; object: string; generation: number; plan?: string; approvedDigest?: string; planCompletion?: { digest: string; evidence: CloseCheck[]; checks: Array<{ pass: boolean; evidence: string }> }; mode: "solo" | "crew" | "swarm"; paused: boolean; stopped: boolean; goal?: GoalState; swarm?: SwarmLedger; wave?: Record<string, number>; consumed: string[] };
export type WorkflowDependencies = {
  /** Trusted host verifier, never connected to model text; must enforce expiration and one-time use transactionally. */
  verifyDecision?: (decision: Decision) => boolean;
  /** Must run the exact frozen checks and return evidence; no implementation means fail closed. */
  runChecks?: (checks: readonly PlanCheck[]) => Promise<Array<{ pass: boolean; evidence: string }>>;
  /** Verify a snapshot loaded from a trusted transactional store. */
  verifySnapshot?: (state: WorkflowState) => boolean;
  now?: () => number;
};
export function digestPlan(plan: string): string { return createHash("sha256").update(plan).digest("hex"); }
export function goalDigest(goal: GoalState): string { return digestPlan(JSON.stringify({description:goal.description, checks:goal.checks, maxMinutes:goal.maxMinutes, maxTurns:goal.maxTurns})); }
export function goalAuthorized(goal: GoalState): boolean { return Boolean(goal.description?.trim() && goal.checks?.length && goal.authorization === goalDigest(goal) && Number.isFinite(goal.startedAt)); }

/** A closed plan is usable only for goal settlement, never as dispatch approval. */
export function verifiedPlanCompletion(state: WorkflowState): boolean {
  if (!state.plan || !state.planCompletion || state.planCompletion.digest !== digestPlan(state.plan)) return false;
  const doc = parsePlan(state.plan), completion = state.planCompletion;
  if (doc.status !== "done" || !Array.isArray(completion.evidence) || !Array.isArray(completion.checks)) return false;
  if (completion.evidence.some(item => typeof item?.criterion !== "string" || item.pass !== true || typeof item.evidence !== "string" || !item.evidence.trim())) return false;
  return closeCheckFailures(doc, completion.evidence).length === 0 && completion.checks.length === doc.checks.length && completion.checks.every(item => item?.pass === true && typeof item.evidence === "string" && Boolean(item.evidence.trim()));
}
export function goalPlanReady(state: WorkflowState): boolean {
  return !state.plan || (parsePlan(state.plan).status === "approved" && state.approvedDigest === digestPlan(state.plan)) || verifiedPlanCompletion(state);
}

/** In-memory rules facade. Durable storage, transactional claims and dispatch remain host responsibilities. */
export function registerWorkflows(pi: ExtensionAPI, dependencies: WorkflowDependencies = {}) {
  const states = new Map<string, WorkflowState>();
  let attached: { ledger: ForgeLedger; runId: string; generation: number; session: string; project: string } | undefined;
  const checkState = (before: WorkflowState) => {
    const current = get(before.session, before.object);
    if (JSON.stringify(current) !== JSON.stringify(before)) throw new Error("workflow changed during checks");
    if (attached) {
      const scope = attached.ledger.workflowScope(attached.runId, attached.generation, attached.session);
      if (scope.project !== attached.project || canonicalClaimPath(scope.project) !== attached.project) throw new Error("workflow project changed during checks");
    }
  };
  const checkPlan = async (before: WorkflowState, checks: PlanCheck[]) => {
    if (!checks.length) return [];
    if (checks.length > MAX_FROZEN_CHECKS) throw new Error(`frozen checks exceed limit (${MAX_FROZEN_CHECKS})`);
    const plannedMs = checks.reduce((total, check) => total + (check.kind === "shell" ? Math.min(Math.max(1, check.timeoutSec ?? 120), 600) * 1000 : 0), 0);
    if (plannedMs > MAX_TOTAL_CHECK_MS) throw new Error(`frozen shell check budget exceeds ${MAX_TOTAL_CHECK_MS / 1000}s`);
    if (dependencies.runChecks) return dependencies.runChecks(structuredClone(checks));
    if (!attached || !isAbsolute(attached.project) || canonicalClaimPath(attached.project) !== attached.project) throw new Error("frozen checks unavailable: no canonical project binding");
    const results: Array<{ pass: boolean; evidence: string }> = [];
    const started = Date.now();
    for (const check of checks) {
      checkState(before);
      const remaining = MAX_TOTAL_CHECK_MS - (Date.now() - started);
      if (remaining <= 0) throw new Error("frozen check total time budget exhausted");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remaining);
      timer.unref?.();
      try {
        const result = await runCheck(check, attached.project, controller.signal);
        if (controller.signal.aborted) throw new Error("frozen check total time budget exhausted or cancelled; result is not acceptable");
        results.push({ pass: result.ok, evidence: result.detail });
      } finally { clearTimeout(timer); }
      checkState(before);
    }
    return results;
  };
  // Handoff/close are only safe for quiescent objects: in-flight attempts,
  // unstopped writers, unknown work and pending completion checks must block.
  const quiescenceIssue = (s: WorkflowState): string | undefined => {
    if (s.goal?.completionRequested) return "goal completion checks are still pending";
    for (const task of s.swarm?.tasks ?? []) {
      if (["reserved", "running", "unknown", "blocked"].includes(task.state)) return `task ${task.id} is ${task.state}`;
      for (const attempt of task.attempts ?? []) {
        if (["reserved", "running", "unknown", "blocked"].includes(attempt.status)) return `attempt ${attempt.callId} is ${attempt.status}`;
        if (attached) {
          let row: Readonly<Record<string, unknown>>;
          try { row = attached.ledger.getAttempt(attempt.callId); } catch { return `attempt ${attempt.callId} is missing from the ledger`; }
          if (row.run_id !== attached.runId || row.generation !== attached.generation) return `attempt ${attempt.callId} is fenced by another controller`;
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
  const persist = (before: WorkflowState, after: WorkflowState) => {
    if (attached) {
      if (before.session !== attached.session || after.session !== attached.session || before.object !== after.object) throw new Error("attachment binding mismatch");
      attached.ledger.workflowReplace(attached.runId, attached.generation, before.session, before.object, JSON.stringify(before), JSON.stringify(after));
    } else {
      const existing = states.get(key(before.session, before.object));
      if (!existing || JSON.stringify(existing) !== JSON.stringify(before)) throw new Error("stale or missing workflow state");
      states.set(key(after.session, after.object), snapshot(after));
    }
  };
  const key = (session: string, object: string) => JSON.stringify([session, object]);
  const get = (session: string, object: string) => {
    const state = attached ? attached.ledger.workflowSnapshot(attached.runId, attached.generation, session).map(text => JSON.parse(text) as WorkflowState).find(s => s.object === object) : states.get(key(session, object));
    if (!state || (attached && session !== attached.session)) throw new Error("workflow not bound to session"); return structuredClone(state);
  };
  const snapshot = (state: WorkflowState) => structuredClone(state);
  const digest = (state: WorkflowState) => state.plan ? digestPlan(state.plan) : digestPlan(JSON.stringify({ object: state.object, generation: state.generation }));
  const now = () => (dependencies.now ?? Date.now)();
  const list = (session: string) => attached ? (session === attached.session ? attached.ledger.workflowSnapshot(attached.runId, attached.generation, session).map(text => JSON.parse(text) as WorkflowState) : []) : [...states.values()].filter(s => s.session === session).map(snapshot);
  const reason = (s: WorkflowState): string | undefined => {
    const g = s.goal!;
    if (!goalAuthorized(g)) return "unauthorized";
    if (g.completed) return "completed";
    if (!Number.isFinite(g.maxMinutes) || g.maxMinutes <= 0 || !Number.isFinite(g.elapsedMinutes) || g.elapsedMinutes < 0 || !Number.isSafeInteger(g.maxTurns) || g.maxTurns <= 0 || !Number.isSafeInteger(g.turnsUsed) || g.turnsUsed < 0 || !Number.isSafeInteger(g.noProgress) || g.noProgress < 0) return "invalid-budget";
    if (s.stopped) return "stopped";
    if (s.paused) return "paused";
    if (g.completionRequested) return "completion-pending";
    if (!goalPlanReady(s)) return "plan-not-approved";
    if (g.elapsedMinutes + (g.activeSince === undefined ? 0 : Math.max(0, now() - g.activeSince) / 60000) >= g.maxMinutes) return "budget-time";
    if (g.turnsUsed >= g.maxTurns) return "budget-turns";
    if (g.noProgress >= 2) return "no-progress";
    return undefined;
  };
  const queue = (session: string) => list(session).filter(s => s.goal).sort((a, b) => (a.goal!.startedAt ?? Infinity) - (b.goal!.startedAt ?? Infinity) || a.object.localeCompare(b.object));
  const pendingCompletion = (s: WorkflowState) => Boolean(s.goal?.completionRequested && !s.goal.completed && !s.paused && !s.stopped);
  const select = (session: string) => {
    const goals = queue(session);
    if (goals.some(pendingCompletion)) return undefined;
    return goals.find(s => !reason(s))?.object;
  };
  const reconcile = (session: string) => {
    const goals = queue(session);
    const head = select(session);
    const timestamp = now();
    for (const before of goals) {
      const g = before.goal!;
      const active = before.object === head;
      if ((g.activeSince !== undefined) === active) continue;
      const next = snapshot(before), goal = next.goal!;
      if (active) goal.activeSince = timestamp;
      else { goal.elapsedMinutes += Math.max(0, timestamp - goal.activeSince!) / 60000; delete goal.activeSince; }
      next.generation++; persist(before, next);
    }
    return head;
  };
  const account = (session: string, event: "turn" | "settled", id?: string, progress = false, aborted = false) => {
    const pending = queue(session).find(pendingCompletion);
    const head = pending?.object ?? select(session);
    for (const before of list(session)) {
      if (!before.goal || before.object !== head || (!pending && reason(before))) continue;
      const s = snapshot(before), g = s.goal!;
      if (event === "turn") {
        if (!id || g.lastTurnId === id) continue;
        g.lastTurnId = id; g.turnsUsed++; g.progressSinceSettlement ||= progress;
      } else {
        if (aborted) { s.stopped = true; delete g.completionRequested; }
        else { g.noProgress = g.progressSinceSettlement ? 0 : g.noProgress + 1; g.progressSinceSettlement = false; }
      }
      s.generation++; persist(before, s);
    }
    reconcile(session);
  };
  pi.on("turn_end", (event, ctx) => account(ctx.sessionManager.getSessionId(), "turn", event.messageEntryId, event.toolResults.some(result => !result.isError && ["write", "edit", "plan_tick"].includes(result.toolName))));
  pi.on("agent_settled", (event, ctx) => account(ctx.sessionManager.getSessionId(), "settled", undefined, false, event.aborted));
  pi.on("tool_call", async (event, ctx) => {
    const session = ctx.sessionManager.getSessionId();
    const current = attached && session === attached.session ? attached.ledger.workflowSnapshot(attached.runId, attached.generation, session).map(text => JSON.parse(text) as WorkflowState) : [...states.values()];
    const readonly = current.some(s => s.session === session && s.plan && parsePlan(s.plan).status === "draft");
    if (readonly && !["read", "grep", "find", "ls", "plan_write"].includes(event.toolName)) return { block: true, reason: "Draft plan is read-only; only known read-only tools and draft planning are allowed." };
    return undefined;
  });
  return {
    attach(ledger: ForgeLedger, runId: string, generation: number, sessionId: string) {
      ledger.workflowSnapshot(runId, generation, sessionId);
      const scope = ledger.workflowScope(runId, generation, sessionId);
      attached = { ledger, runId, generation, session: sessionId, project: scope.project };
    },
    replace(state: WorkflowState, expectedGeneration: number) {
      const previous = get(state.session, state.object);
      if (previous.generation !== expectedGeneration || state.generation !== expectedGeneration) throw new Error("stale workflow object generation");
      const next = snapshot(state);
      if ((previous.paused || previous.stopped || next.paused || next.stopped) && next.goal) delete next.goal.completionRequested;
      next.generation++;
      persist(previous, next);
      reconcile(state.session);
      return get(state.session, state.object);
    },
    bind(state: WorkflowState) {
      if (!state.session || !state.object || (!attached && states.has(key(state.session, state.object)))) throw new Error("invalid or existing binding");
      if ((state.plan && parsePlan(state.plan).status !== "draft") || state.swarm || state.goal?.authorization || state.consumed.length || state.generation !== 0) {
        if (!dependencies.verifySnapshot?.(snapshot(state))) throw new Error("trusted recovery snapshot required");
      }
      if (state.plan && parsePlan(state.plan).status === "approved" && state.approvedDigest !== digestPlan(state.plan)) throw new Error("unverified approved plan");
      if (attached) {
        if (state.session !== attached.session) throw new Error("attachment binding mismatch");
        attached.ledger.workflowBind(attached.runId, attached.generation, state.session, state.object, JSON.stringify(state));
      } else states.set(key(state.session, state.object), snapshot(state));
      reconcile(state.session);
    },
    getState(session: string, object: string) { return snapshot(get(session, object)); },
    snapshot(session: string) {
      if (attached) {
        if (session !== attached.session) return [];
        return attached.ledger.workflowSnapshot(attached.runId, attached.generation, session).map(text => JSON.parse(text) as WorkflowState);
      }
      return [...states.values()].filter(s => s.session === session).map(snapshot);
    },
    goalDecision(session: string) {
      const object = select(session);
      const candidates = queue(session).map(s => ({ object: s.object, reason: reason(s) }));
      return { action: object ? "continue" as const : "stop" as const, object, reason: object ? undefined : candidates[0]?.reason ?? "no-goal", queue: candidates };
    },
    decisionDigest(session: string, object: string) { return digest(get(session, object)); },
    handoff(session: string, object: string, targetSession: string) {
      const s = get(session, object), before = snapshot(s);
      if (!targetSession || targetSession === session) throw new Error("invalid handoff target");
      const blocked = quiescenceIssue(s);
      if (blocked) throw new Error(`handoff refused: object is not quiescent (${blocked}); stop writers and reconcile first`);
      if (!attached && states.has(key(targetSession, object))) throw new Error("invalid handoff target");
      s.session = targetSession;
      s.generation++;
      if (attached) {
        attached.ledger.handoffWorkflow(attached.runId, attached.generation, session, object, JSON.stringify(before), targetSession, JSON.stringify(s));
      } else {
        states.delete(key(session, object));
        states.set(key(targetSession, object), snapshot(s));
      }
      reconcile(targetSession);
      return snapshot(s);
    },
    decide(decision: Decision) {
      const s = get(decision.session, decision.object);
      const before = snapshot(s);
      if (!decision.id || s.consumed.includes(decision.id) || decision.generation !== s.generation || decision.digest !== digest(s)) throw new Error("stale or mismatched decision");
      if (decision.action === "handoff" && (!decision.targetSession || decision.targetSession === decision.session || (!attached && states.has(key(decision.targetSession, s.object))))) throw new Error("invalid handoff target");
      if (decision.action === "handoff") {
        const blocked = quiescenceIssue(s);
        if (blocked) throw new Error(`handoff refused: object is not quiescent (${blocked})`);
      }
      if ((decision.action === "approve" || decision.action === "reopen") && !s.plan) throw new Error("no plan");
      if (!dependencies.verifyDecision?.(decision)) throw new Error("trusted decision unavailable");
      const now = new Date().toISOString();
      if (decision.action === "approve" || decision.action === "reopen") { s.plan = transitionStatus(s.plan!, "approved", now); s.approvedDigest = digestPlan(s.plan); delete s.planCompletion; }
      if (decision.action === "pause") s.paused = true;
      if (decision.action === "resume") { s.paused = false; s.stopped = false; }
      if (decision.action === "stop") s.stopped = true;
      if (decision.action === "discard") { s.stopped = true; if (s.plan) s.plan = transitionStatus(s.plan, "abandoned", now); }
      if ((before.paused || before.stopped || s.paused || s.stopped) && s.goal) delete s.goal.completionRequested;
      s.consumed.push(decision.id); s.generation++;
      if (decision.action === "handoff") {
        const targetSession = decision.targetSession!;
        s.session = targetSession;
        if (attached) attached.ledger.handoffWorkflow(attached.runId, attached.generation, decision.session, decision.object, JSON.stringify(before), targetSession, JSON.stringify(s));
        else { states.delete(key(decision.session, decision.object)); states.set(key(targetSession, decision.object), snapshot(s)); }
        reconcile(decision.session);
        reconcile(targetSession);
        return snapshot(s);
      }
      persist(before, s);
      reconcile(decision.session);
      return get(decision.session, decision.object);
    },
    tick(session: string, object: string, task: number) {
      const s = get(session, object);
      if (!s.plan || s.paused || s.stopped || s.approvedDigest !== digestPlan(s.plan) || parsePlan(s.plan).status !== "approved") throw new Error("plan not approved or changed");
      const before = snapshot(s);
      s.plan = tickTask(s.plan, task, new Date().toISOString());
      s.approvedDigest = digestPlan(s.plan);
      s.generation++;
      persist(before, s);
      return snapshot(s);
    },
    closeExecution(session: string, object: string, mode: "crew" | "swarm") {
      const s = get(session, object), ledger = s.swarm;
      if (s.mode !== mode || !ledger || ledger.state === "closed" || ledger.tasks.some(t => t.state !== "accepted") || ledger.ownedChildren.length) throw new Error("Execution has unfinished tasks or unconfirmed children");
      const blocked = quiescenceIssue(s);
      if (blocked) throw new Error(`Execution close refused: object is not quiescent (${blocked})`);
      const before = snapshot(s);
      s.swarm!.state = "closed"; s.generation++;
      persist(before, s);
      return get(session, object);
    },
    async accept(session: string, object: string, evidence: CloseCheck[]) {
      const s = get(session, object);
      if (!s.plan || s.paused || s.stopped || s.approvedDigest !== digestPlan(s.plan) || parsePlan(s.plan).status !== "approved") throw new Error("plan not approved or changed");
      const before = snapshot(s);
      const doc = parsePlan(s.plan);
      const failures = closeCheckFailures(doc, evidence);
      for (const item of evidence) if (item.pass && !item.evidence.trim()) failures.push(`missing evidence: ${item.criterion}`);
      let results: Array<{pass: boolean; evidence: string}> = [];
      if (doc.checks.length) {
        results = await checkPlan(before, doc.checks);
        if (results.length !== doc.checks.length || results.some(r => !r.pass || !r.evidence?.trim())) failures.push("frozen checks failed or missing evidence");
      }
      checkState(before);
      if (!failures.length) { s.plan = transitionStatus(s.plan, "done", new Date().toISOString()); s.approvedDigest = undefined; s.planCompletion = { digest: digestPlan(s.plan), evidence: structuredClone(evidence), checks: results }; s.generation++; persist(before, s); }
      return { failures, state: snapshot(s) };
    },
    requestGoalCompletion(session: string, object: string) {
      const s = get(session, object), before = snapshot(s);
      if (!s.goal || !goalAuthorized(s.goal) || s.goal.completed || s.paused || s.stopped || select(session) !== object) throw new Error("active authorized queue head required");
      const current = get(session, object);
      if (current.generation !== before.generation) throw new Error("workflow changed; retry completion request");
      s.goal.completionRequested = true; delete s.goal.completionFailures; s.generation++; persist(before, s);
      reconcile(session);
      return get(session, object);
    },
    failGoalCompletion(session: string, object: string, error: string) {
      const s = get(session, object), before = snapshot(s);
      if (!s.goal?.completionRequested) return;
      delete s.goal.completionRequested; s.goal.completionFailures = [error]; s.paused = true; s.generation++; persist(before, s); reconcile(session);
    },
    async completeGoal(session: string, object: string) {
      const s = get(session, object), before = snapshot(s);
      if (!s.goal || s.goal.completed || s.paused || s.stopped) throw new Error("active goal required");
      if (goalAuthorized(s.goal)) {
        if (s.plan && !verifiedPlanCompletion(s)) throw new Error("verified plan completion evidence required");
        if (s.swarm && (s.swarm.state !== "closed" || s.swarm.tasks.some(t => t.state !== "accepted") || s.swarm.ownedChildren.length)) throw new Error("execution not verified complete");
        if (s.plan && parsePlan(s.plan).status !== "done") throw new Error("plan not complete");
        const checks = s.goal.checks!; const results = await checkPlan(before, checks); checkState(before);
        if (results.length !== checks.length || results.some(r => !r.pass || !r.evidence?.trim())) {
          if (s.goal.completionRequested) { delete s.goal.completionRequested; s.goal.completionFailures = ["frozen checks failed or missing evidence"]; s.paused = true; s.generation++; persist(before, s); reconcile(session); }
          return { failures: ["frozen checks failed or missing evidence"], state: snapshot(s) };
        }
        delete s.goal.completionRequested; s.goal.completed = true; s.goal.completionEvidence = results; s.generation++; persist(before, s); reconcile(session); return { failures: [], state: get(session, object) };
      }
      throw new Error("trusted goal approval required");
    },
    dispatch(session: string, object: string): SwarmTask[] {
      const s = get(session, object);
      if (s.paused || s.stopped || (s.plan && (parsePlan(s.plan).status !== "approved" || s.approvedDigest !== digestPlan(s.plan)))) return [];
      if (s.goal && reason(s)) return [];
      if (!s.swarm) return [];
      const ledger = snapshot(s).swarm!;
      if (s.mode === "solo") ledger.seats = 1;
      if (s.mode === "crew") {
        const pending = ledger.tasks.filter(t => t.state !== "accepted");
        if (!pending.length || !s.wave || pending.some(t => !Number.isInteger(s.wave![t.id]))) return [];
        const wave = Math.min(...pending.map(t => s.wave![t.id]));
        for (const t of ledger.tasks) if (t.state === "ready" && s.wave[t.id] !== wave) t.state = "failed";
      }
      // A report frees a seat, but does not prove the writer stopped. Without
      // an authoritative stop receipt, conservatively retain its claims.
      const quarantined = ledger.tasks.filter(t => t.state === "reported" || t.state === "failed");
      return selectSwarmReady(ledger).filter(t => !quarantined.some(q => q.claims.some(a => t.claims.some(b => swarmClaimsConflict(a, b)))));
    },
  };
}
