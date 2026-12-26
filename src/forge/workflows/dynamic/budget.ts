import { cancelBranch, type RootControl } from "./control.js";
import { need, type Program } from "./data.js";

import type { Budget } from "./checkpoint-types.js";
export type { Budget } from "./checkpoint-types.js";
const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
export function startBudget(limits: Pick<Program["limits"], "seconds" | "attempts">, now: number): Budget {
  const limitMs = limits.seconds * 1000;
  need(valid(now) && valid(limitMs) && limitMs && valid(limits.attempts) && limits.attempts, "budget");
  return { v: 1, limitMs, elapsedMs: 0, last: now, activeSince: now, maxAttempts: limits.attempts, charged: [] };
}
// Fill deadlines use execution time. Legacy wall-clock requests were derived
// from this same root limit; never subtract time spent solely waiting for input.
export function fillClock(b: Budget) {
  need(!b.blocked && b.elapsedMs < b.limitMs, "fill deadline");
  return { now: b.elapsedMs, expires: b.limitMs };
}
export function reserveAttempt(b: Budget, attempt: string) {
  if (!attempt || b.blocked || b.activeSince === null || b.charged.length >= b.maxAttempts || b.charged.includes(attempt)) return false;
  b.charged.push(attempt);
  return true;
}
export function refundUnsubmitted(b: Budget, attempt: string, status: "unknown" | "not-started" | "submitted") {
  const i = b.charged.indexOf(attempt);
  if (status !== "not-started" || i < 0) return false;
  b.charged.splice(i, 1);
  return true;
}
// Supervision deadline is supplied by the existing Goal clock, never reconstructed here.
export function settleBudget(b: Budget, root: RootControl, now: number, runnable: boolean, supervisionDeadline?: number | null) {
  need(b?.v === 1 && valid(b.limitMs) && b.limitMs && valid(b.elapsedMs) && valid(b.last) &&
    (b.activeSince === null || b.activeSince === b.last) && valid(b.maxAttempts) && b.maxAttempts &&
    Array.isArray(b.charged) && b.charged.length <= b.maxAttempts && new Set(b.charged).size === b.charged.length &&
    (supervisionDeadline == null || valid(supervisionDeadline)), "budget", "invalid checkpoint");
  if (!valid(now) || now < b.last || !valid(b.elapsedMs + (now - b.last))) b.blocked ??= "clock";
  else {
    if (b.activeSince !== null) b.elapsedMs += now - b.activeSince;
    b.last = now;
    if (b.elapsedMs >= b.limitMs) b.blocked ??= "seconds";
  }
  const cancel = b.blocked === "seconds" ? cancelBranch(root, []) : [];
  if (b.blocked) root.frozen = true;
  const active = root.flights.length || (!root.paused && !root.frozen && (runnable ||
    root.waits.some(w => w.reason === "background" || w.reason === "capacity")));
  b.activeSince = active && b.blocked !== "clock" ? b.last : null;
  const remaining = b.blocked ? 0 : b.limitMs - b.elapsedMs;
  // Undefined means no applicable timer; null means a required clock could not be read.
  const goalUnavailable = supervisionDeadline === null;
  const goalMs = supervisionDeadline === undefined ? Infinity : supervisionDeadline === null ? 0 : Math.max(0, supervisionDeadline - now);
  const wakeMs = Math.min(b.activeSince !== null && remaining ? remaining : Infinity, goalMs || Infinity);
  return { cancel, remaining, goalUnavailable, goalExpired: !goalUnavailable && goalMs === 0, blocked: b.blocked,
    timeoutMs: Math.min(remaining, goalMs), wakeMs: Number.isFinite(wakeMs) && wakeMs > 0 ? wakeMs : undefined };
}
export function armDeadline(wakeMs: number | undefined, reconcile: () => void) {
  if (!wakeMs) return () => {};
  const timer = setTimeout(reconcile, Math.min(wakeMs, 2147483647));
  timer.unref?.();
  return () => clearTimeout(timer);
}

export function commitBudget<T extends { budget: Budget; control: RootControl }>(
  store: import("./store.js").DynamicStore<T>, root: string, seq: number, operation: string,
  now: number, runnable: boolean, goalDeadline?: number | null,
) {
  let transition: ReturnType<typeof settleBudget> | undefined;
  store.commit(root, seq, operation, { now, runnable, goalDeadline }, (state, current) => {
    need(state.control.runId === root && state.control.session === current.session &&
      state.budget.limitMs === current.definition.preview.program.limits.seconds * 1000 &&
      state.budget.maxAttempts === current.definition.preview.program.limits.attempts, "budget.scope");
    transition = settleBudget(state.budget, state.control, now, runnable, goalDeadline);
  });
  return transition;
}
