import { expect, it } from "vitest";
import { goalDigest } from "../src/forge/workflows/workflow-state.js";
import type { GoalState, WorkflowState } from "../src/forge/workflows/workflow-types.js";
import { pendingGoalEvent, supervisionDeadline } from "../src/forge/workflows/dynamic/goal.js";
import { attachedGoal, compatibleGoal } from "../src/forge/workflows/composite-admission.js";
import { childLedger, reserveChild, verifyChild } from "../src/forge/workflows/dynamic/dispatch.js";
import { startBudget } from "../src/forge/workflows/dynamic/budget.js";
import { digest } from "../src/forge/workflows/dynamic/store.js";
import { fixture } from "./dynamic-store-fixture.js";

const checks = [{ kind: "contains" as const, file: "a", text: "ok" }];
function goal(over: Partial<GoalState> = {}): GoalState {
  const g: GoalState = { id: "goal-1", description: "ship", checks, maxMinutes: 10, elapsedMinutes: 0,
    turnsUsed: 0, maxTurns: 5, noProgress: 0, startedAt: 0, ...over };
  g.authorization = over.authorization ?? goalDigest(g);
  return g;
}
const state = (g?: GoalState, over: Partial<WorkflowState> = {}): WorkflowState => ({
  session: "s", object: "o", generation: 1, mode: "swarm", paused: false, stopped: false, consumed: [],
  ...(g ? { goal: g } : {}), ...over,
});

it("derives the supervision deadline from the upstream Goal clock without resetting on pause", () => {
  expect(supervisionDeadline(undefined, 1000)).toBeUndefined();
  expect(supervisionDeadline(goal({ completed: true }), 1000)).toBeUndefined();
  expect(supervisionDeadline(goal(), 1000)).toBe(601000);
  expect(supervisionDeadline(goal({ activeSince: 1000 }), 3000)).toBe(601000);
  expect(supervisionDeadline(goal({ activeSince: 1000, supervisionPaused: true }), 3000)).toBe(603000);
  expect(supervisionDeadline(goal({ elapsedMinutes: 10 }), 1000)).toBe(1000);
  expect(supervisionDeadline(goal({ activeSince: 5000 }), 4000)).toBeNull();
  expect(supervisionDeadline(goal({ authorization: "forged" }), 1000)).toBeNull();
});

it("notifies only for fill, revision or completion and keeps stable event ids", () => {
  const base = { root: "r", revision: "rev" };
  expect(pendingGoalEvent(state(), { ...base, pendingFills: ["f"] })).toBeUndefined();
  const g = goal();
  expect(pendingGoalEvent(state(g), base)).toBeUndefined();
  expect(pendingGoalEvent(state(g), { ...base, pendingFills: ["b", "a"] }))
    .toBe(pendingGoalEvent(state(g), { ...base, pendingFills: ["a", "b"] }));
  expect(pendingGoalEvent(state(g), { ...base, pendingFills: ["other"] }))
    .not.toBe(pendingGoalEvent(state(g), { ...base, pendingFills: ["a"] }));
  expect(pendingGoalEvent(state(g), { ...base, formatFailure: "p", failedAttempt: "try-1", pendingFills: ["a"] }))
    .toBe(pendingGoalEvent(state(g), { ...base, formatFailure: "p", failedAttempt: "try-1" }));
  expect(pendingGoalEvent(state(g), { ...base, complete: true, required: ["i"] }))
    .toBe(pendingGoalEvent(state(g), { ...base, complete: true, required: ["i"] }));
  expect(pendingGoalEvent(state(g), { ...base, complete: true, required: ["i"] }))
    .not.toBe(pendingGoalEvent(state(g), { ...base, complete: true, required: ["j"] }));
  expect(pendingGoalEvent(state(goal({ supervisionPaused: true })), { ...base, complete: true })).toBeUndefined();
  expect(pendingGoalEvent(state(goal({ completionRequested: true })), { ...base, complete: true })).toBeUndefined();
  expect(pendingGoalEvent(state(g, { paused: true }), { ...base, complete: true })).toBeUndefined();
});

it("admits an explicitly attached active Goal without replacing root authorization", () => {
  expect(attachedGoal(state(goal()))).toBe(true);
  expect(attachedGoal(state(goal({ completed: true })))).toBe(false);
  expect(attachedGoal(state(goal({ authorization: "forged" })))).toBe(false);
  expect(compatibleGoal(state(goal({ supervisionPaused: true })))).toBe(true);
  expect(compatibleGoal(state(goal()))).toBe(false);
});

it("keeps queued admission on the original role, provider and model snapshot", () => {
  const group = fixture().preview.bindings.groups.write;
  const swarm = childLedger("root", "child", group, {}, {}, 1);
  const role = { provider: "fixture", model: "a", permissions: ["read"] };
  const grant = { root: "root", child: "child", epoch: 1, task: "job", attempt: "one", role: "reader", digest: digest(role) };
  for (const delta of [{ provider: "other" }, { model: "b" }, { permissions: [] }]) {
    expect(verifyChild(grant, swarm, 1, () => digest({ ...role, ...delta }))).toBe(false);
    expect(reserveChild(group, swarm, grant, 1, startBudget({ seconds: 10, attempts: 1 }, 0), () => digest({ ...role, ...delta })))
      .toBe("owner or role changed");
  }
  expect(swarm.tasks[0]).toMatchObject({ state: "ready", attempts: [] });
  expect(reserveChild(group, swarm, grant, 1, startBudget({ seconds: 10, attempts: 1 }, 0), () => digest(role))).toBeUndefined();
  expect(swarm.tasks[0].attempts.map(a => a.agent)).toEqual(["reader"]);
});
