import { goalAuthorized } from "../workflow-state.js";
import type { GoalState, WorkflowState } from "../workflow-types.js";
import { digest } from "./store.js";

// Absolute supervision deadline derived from the upstream Goal clock.
// undefined: no attached Goal; null: Goal exists but its budget is unreadable.
export function supervisionDeadline(goal: GoalState | undefined, now: number): number | undefined | null {
  if (!goal || goal.completed) return undefined;
  if (!Number.isFinite(now) || now < 0 || !goalAuthorized(goal) ||
      !Number.isSafeInteger(goal.maxTurns) || goal.maxTurns <= 0 ||
      !Number.isSafeInteger(goal.turnsUsed) || goal.turnsUsed < 0 ||
      !Number.isFinite(goal.maxMinutes) || goal.maxMinutes <= 0 ||
      !Number.isFinite(goal.elapsedMinutes) || goal.elapsedMinutes < 0) return null;
  let spent = goal.elapsedMinutes * 60000;
  if (goal.activeSince !== undefined) {
    if (!Number.isFinite(goal.activeSince) || goal.activeSince < 0) return null;
    if (!goal.supervisionPaused && !goal.completionRequested) {
      if (now < goal.activeSince) return null;
      spent += now - goal.activeSince;
    }
  }
  const total = goal.maxMinutes * 60000;
  if (!Number.isFinite(total)) return null;
  return now + Math.max(0, total - spent);
}

export type GoalEventFacts = {
  root: string; revision: string; formatFailure?: string; failedAttempt?: string;
  pendingFills?: readonly string[]; pendingAsks?: readonly string[]; complete?: boolean; required?: readonly string[];
};

// Stable event for the main agent only when its action is actually required.
// Ordinary background execution produces no event.
export function pendingGoalEvent(state: WorkflowState, facts: GoalEventFacts): string | undefined {
  const goal = state.goal;
  if (!goal?.id || goal.completed || goal.completionRequested || goal.supervisionPaused || state.paused || state.stopped) return undefined;
  if (facts.formatFailure) return `dynamic:revision:${digest([facts.root, facts.revision, facts.failedAttempt ?? facts.formatFailure])}`;
  // A sibling disappearing must not create a fresh event for an unchanged request.
  const ask = facts.pendingAsks?.[0];
  if (ask) return `dynamic:ask:${digest([facts.root, facts.revision, ask])}`;
  const fill = facts.pendingFills?.slice().sort()[0];
  if (fill) return `dynamic:fill:${digest([facts.root, facts.revision, fill])}`;
  if (facts.complete) return `dynamic:complete:${digest([facts.root, facts.revision, facts.required ?? []])}`;
  return undefined;
}
