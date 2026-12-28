import type { ModelBinding } from "./workflow-launch-types.js";
import { createHash } from "node:crypto";
import type { GoalDefinition, GoalState, WorkflowState } from "./workflow-types.js";

export const supervisionUnverified = "Goal supervision pending verification: check original model binding or unfinished activity";

export function goalDigest(goal: GoalState): string {
  return createHash("sha256").update(JSON.stringify({ description: goal.description, checks: goal.checks, maxMinutes: goal.maxMinutes, maxTurns: goal.maxTurns, scope: goal.scope })).digest("hex");
}

export function goalResumeMismatch(goal: GoalState, definition: GoalDefinition): string | undefined {
  if (!goalAuthorized(goal) || goal.completed || !goal.supervisionPaused || !goal.id || definition.id !== goal.id
    || goal.description !== definition.description || JSON.stringify(goal.checks) !== JSON.stringify(definition.checks)
    || (definition.maxTurns ?? goal.maxTurns) !== goal.maxTurns || (definition.maxMinutes ?? goal.maxMinutes) !== goal.maxMinutes) return "original paused Goal and frozen scope required";
  if (goal.activeSince !== undefined) return "Unverified Goal activity; reconcile the original interval before resuming";
  if (goal.turnsUsed >= goal.maxTurns || goal.elapsedMinutes >= goal.maxMinutes) return "original Goal budget exhausted";
  return undefined;
}

export function goalAuthorized(goal: GoalState): boolean {
  return Boolean(goal.description?.trim() && (goal.checks?.length || goal.scope?.plans.length) && goal.authorization === goalDigest(goal) && Number.isFinite(goal.startedAt));
}

/** Record an attributed goal progress event once; repeated IDs are ignored. */
export function noteGoalProgress(state: WorkflowState, eventId: string, continuation = false): boolean {
  const goal = state.goal;
  if (!goal || goal.completed || goal.supervisionPaused || state.stopped || !goalAuthorized(goal) || typeof eventId !== "string" || !eventId.trim()) return false;
  goal.progressEventIds ??= [];
  if (goal.progressEventIds.includes(eventId)) return false;
  goal.progressEventIds.push(eventId);
  goal.progressSinceSettlement = true;
  if (continuation) {
    goal.continuationEvents ??= [];
    if (!goal.continuationEvents.includes(eventId)) goal.continuationEvents.push(eventId);
  }
  return true;
}

/** Queue a continuation event (e.g. explicit goal activation/resume) once. */
export function noteGoalContinuation(state: WorkflowState, eventId: string): boolean {
  const goal = state.goal;
  if (!goal || goal.completed || !goalAuthorized(goal) || typeof eventId !== "string" || !eventId.trim()) return false;
  goal.continuationEvents ??= [];
  if (goal.continuationEvents.includes(eventId)) return false;
  goal.continuationEvents.push(eventId);
  return true;
}

// Persisted markers without a live owner are unresolved, not running clocks.
const liveWakes = new Set<string>();
export function markGoalLive(id: string, live: boolean) {
  if (live) liveWakes.add(id); else liveWakes.delete(id);
}
export function liveGoal(goal: GoalState) {
  return !!goal.activity && liveWakes.has(goal.activity.wakeId);
}
export function matchesGoalBinding(goal: GoalState, current?: ModelBinding) {
  const original = goal.binding;
  return !!original?.provider && !!original.modelId && original.provider === current?.provider && original.modelId === current.modelId;
}

export type ActivityKey = {
  sessionId: string; rootId: string; executionRunId: string; goalId: string;
  ownerEpoch: number; requestId: string; eventId: string;
};
export type ActivityEvidence = { activity: ActivityKey; binding: ModelBinding; turnId?: string };
export type SupervisionDecision =
  | { status: "eligible"; binding: ModelBinding; activity?: ActivityKey }
  | { status: "blocked"; reasons: string[] };

/** Legacy activeSince is an outstanding interval, not a live timer. */
export function goalBudgetReason(goal: GoalState, now: number): string | undefined {
  if (!Number.isFinite(goal.maxMinutes) || goal.maxMinutes <= 0 || !Number.isFinite(goal.elapsedMinutes) || goal.elapsedMinutes < 0 ||
      !Number.isSafeInteger(goal.maxTurns) || goal.maxTurns <= 0 || !Number.isSafeInteger(goal.turnsUsed) || goal.turnsUsed < 0 ||
      !Number.isSafeInteger(goal.noProgress) || goal.noProgress < 0 || !Number.isFinite(now) || now < 0 ||
      (goal.startedAt !== undefined && (!Number.isFinite(goal.startedAt) || goal.startedAt < 0)) ||
      (goal.activeSince !== undefined && (!Number.isFinite(goal.activeSince) || goal.activeSince < 0 || now < goal.activeSince))) return "invalid-budget";
  if (goal.elapsedMinutes >= goal.maxMinutes) return "budget-time";
  if (goal.turnsUsed >= goal.maxTurns) return "budget-turns";
  if (goal.noProgress >= 2) return "no-progress";
  if ((goal.activeSince !== undefined || goal.activity) && !liveGoal(goal)) return "supervision-unverified";
  if (goal.activeSince !== undefined && goal.elapsedMinutes + (now - goal.activeSince) / 60000 >= goal.maxMinutes) return "budget-time";
  return undefined;
}

/** Forge owns admission through handoff; Pi owns routing and network retries. */
export function judgeSupervision(
  snapshot: WorkflowState, currentBinding?: ModelBinding,
  phase: "inspect" | "enqueue" | "preSend" | "settle" = "inspect",
  evidence?: ActivityEvidence, now = Date.now(),
): SupervisionDecision {
  const blocked = (reason: string): SupervisionDecision => ({ status: "blocked", reasons: [reason] });
  // Settlement cannot depend on today's queue, pause state or owner epoch.
  const goal = snapshot.goal;
  if (phase === "settle") {
    if (!goal?.binding || !evidence || !liveGoal(goal) || goal.activity?.wakeId !== evidence.activity.requestId ||
        snapshot.session !== evidence.activity.sessionId || goal.id !== evidence.activity.goalId) return blocked(supervisionUnverified);
    return { status: "eligible", binding: goal.binding, activity: evidence.activity };
  }
  if (!goal) return blocked("no-goal");
  if (goal.completed) return blocked("completed");
  if (snapshot.stopped || snapshot.swarm?.state === "stopped") return blocked("stopped");
  if (!goalAuthorized(goal)) return blocked("unauthorized");
  const budget = goalBudgetReason(goal, now);
  if (budget === "invalid-budget") return blocked(budget);
  if (snapshot.paused || goal.supervisionPaused || snapshot.userIntervened) return blocked("paused");
  if (goal.completionRequested) return blocked("completion-pending");
  if (budget && budget !== "supervision-unverified") return blocked(budget);
  if (evidence && (!currentBinding || currentBinding.provider !== evidence.binding.provider ||
      currentBinding.modelId !== evidence.binding.modelId || currentBinding.source !== evidence.binding.source)) {
    return blocked("supervised provider/model binding changed; request was not authorized");
  }
  if (budget || !goal.binding || !goal.id) return blocked(supervisionUnverified);
  if ((phase !== "inspect" || currentBinding) && !matchesGoalBinding(goal, currentBinding)) return blocked("supervised provider/model binding changed or unavailable");
  return { status: "eligible", binding: goal.binding, activity: evidence?.activity };
}
