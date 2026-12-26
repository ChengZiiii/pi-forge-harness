import { expect, it, vi } from "vitest";
import { armDeadline, refundUnsubmitted, reserveAttempt, settleBudget, startBudget } from "../src/forge/workflows/dynamic/budget.js";
import type { RootControl } from "../src/forge/workflows/dynamic/control.js";
const root = (): RootControl => ({ project: "p", session: "s", runId: "r", ownerEpoch: 1, paused: false, frozen: false,
  supervisionPaused: false, flights: [], waits: [], cancelled: [] });
const budget = () => startBudget({ seconds: 10, attempts: 1 }, 0);
it("counts one active interval across detach, pause, input and repeated offline recovery", () => {
  const b = budget(), r = root();
  settleBudget(b, r, 3000, true);
  r.supervisionPaused = true;
  r.flights.push({ attempt: "a", path: [], writes: [] });
  r.paused = true;
  settleBudget(b, r, 5000, false);
  r.flights = [];
  settleBudget(b, r, 6000, false);
  r.paused = r.supervisionPaused = false;
  settleBudget(b, r, 10000, true);
  const restart = structuredClone(b);
  settleBudget(restart, r, 12000, true);
  settleBudget(restart, r, 12000, true);
  expect(restart.elapsedMs).toBe(8000);
  expect(settleBudget(restart, r, 11999, true).blocked).toBe("clock");
});
it("retains uncertain attempts and grants the last slot only once", () => {
  const b = budget();
  expect(["a", "b"].map(a => reserveAttempt(b, a))).toEqual([true, false]);
  expect(refundUnsubmitted(b, "a", "unknown")).toBe(false);
  expect(reserveAttempt(b, "b")).toBe(false);
  expect(refundUnsubmitted(b, "a", "not-started")).toBe(true);
});
it("times background waits and fences at the earlier deadline without releasing writes", () => {
  const b = budget(), r = root();
  r.waits.push({ path: [], requestId: "w", event: "done", next: "resume", generation: 1, reason: "background" });
  vi.useFakeTimers();
  try {
    const wake = vi.fn();
    armDeadline(settleBudget(b, r, 0, false, 2000).wakeMs, wake);
    vi.advanceTimersByTime(2000);
    expect(wake).toHaveBeenCalledOnce();
    expect(settleBudget(b, r, 2000, false, 2000).goalExpired).toBe(true);
    r.flights.push({ path: [], attempt: "x", writes: ["file"] });
    expect(settleBudget(b, r, 2000, false, 12000).wakeMs).toBe(8000);
    expect(settleBudget(b, r, 10000, false, 12000)).toMatchObject({ cancel: ["x"], blocked: "seconds" });
    expect(r.flights[0].stopping).toBe(true);
    expect(reserveAttempt(b, "new")).toBe(false);
  } finally { vi.useRealTimers(); }
});
it("never cancels independent work on supervision expiry; only the root limit cancels and retains unknown flights", () => {
  const b = budget(), r = root();
  r.supervisionPaused = true;
  r.flights.push({ path: [], attempt: "w", writes: ["file"] });
  expect(settleBudget(b, r, 0, false, 2000)).toMatchObject({ goalExpired: false, cancel: [] });
  r.supervisionPaused = false;
  expect(settleBudget(b, r, 2000, false, 2000)).toMatchObject({ goalExpired: true, cancel: [] });
  expect(r.frozen).toBe(false);
  expect(r.flights[0].stopping).toBeUndefined();
  expect(b.charged).toEqual([]);
  const limited = settleBudget(b, r, 10000, false, 12000);
  expect(limited).toMatchObject({ cancel: ["w"], blocked: "seconds" });
  expect(r.frozen).toBe(true);
  expect(r.flights).toEqual([{ path: [], attempt: "w", writes: ["file"], stopping: true }]);
  expect(reserveAttempt(b, "new")).toBe(false);
});
