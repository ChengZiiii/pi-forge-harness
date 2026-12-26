import { expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { goalDigest, registerWorkflows, type GoalState, type WorkflowState } from "../src/forge/workflows/index.js";

function fixture(activeSince?: number) {
  let time = 120_000;
  const workflows = registerWorkflows({ on() {} } as unknown as ExtensionAPI, { now: () => time, verifySnapshot: () => true });
  const goal: GoalState = { description: "verify", startedAt: 1000, checks: [{ kind: "contains", file: "out", text: "ok" }],
    activeSince, elapsedMinutes: 12, maxMinutes: 5760, turnsUsed: 27, maxTurns: 60, noProgress: 0 };
  goal.authorization = goalDigest(goal);
  const state: WorkflowState = { session: "s", object: "a", generation: 0, mode: "solo", paused: false, stopped: false, consumed: [], goal };
  workflows.bind(state);
  return { workflows, setTime: (value: number) => { time = value; }, read: () => workflows.getState("s", "a") };
}

it("retains the original clock and consumption on rollback, including during pause", () => {
  const { workflows, setTime, read } = fixture(120_000);
  const before = read();
  setTime(60_000);
  expect(workflows.goalDecision("s")).toMatchObject({ action: "stop", reason: "invalid-budget" });
  expect(read()).toEqual(before);
  workflows.replace({ ...before, paused: true }, before.generation);
  expect(read().goal).toMatchObject({ activeSince: 120_000, elapsedMinutes: 12, turnsUsed: 27 });
});

it("does not charge unverified queue time in the pause generation and keeps supervision paused on dispatch resume", () => {
  const { workflows, setTime, read } = fixture();
  const before = read();
  expect(before.goal?.activeSince).toBeUndefined();
  setTime(300_000);
  const paused = workflows.replace({ ...before, paused: true, goal: { ...before.goal!, supervisionPaused: true } }, before.generation);
  expect(paused.generation).toBe(before.generation + 1);
  expect(paused.goal?.activeSince).toBeUndefined();
  setTime(900_000);
  workflows.replace({ ...paused, paused: false }, paused.generation);
  expect(read().goal).toMatchObject({ supervisionPaused: true, elapsedMinutes: 12, turnsUsed: 27, maxTurns: 60 });
  expect(read().goal?.activeSince).toBeUndefined();
  expect(workflows.goalDecision("s").reason).toBe("paused");
});


it("preserves a detached legacy interval and never converts its Goal-only authority", () => {
  const { workflows, read } = fixture(120_000);
  const before = read();
  const detached = structuredClone(before); delete detached.goal;
  const saved = workflows.replace(detached, before.generation);
  expect(saved.goal).toBeUndefined();
  expect(saved.goalHistory).toEqual([before.goal]);
  expect(saved.goalHistory?.[0]).toMatchObject({ activeSince: 120_000, elapsedMinutes: 12, turnsUsed: 27 });
  expect(workflows.dispatch("s", "a")).toEqual([]);
});

it("freezes a legacy timestamp rather than silently extending it through replacement", () => {
  const { workflows, read } = fixture(120_000);
  const before = read(), altered = structuredClone(before);
  altered.goal!.activeSince = 1; altered.goal!.elapsedMinutes = 0; altered.goal!.turnsUsed = 0;
  const saved = workflows.replace(altered, before.generation);
  expect(saved.goal).toMatchObject({ activeSince: 120_000, elapsedMinutes: 12, turnsUsed: 27 });
  expect(workflows.goalDecision("s").action).toBe("stop");
});

it("settles a late original activity only once after a sibling becomes queue head", () => {
  const { workflows, setTime, read } = fixture();
  const a = read();
  Object.assign(a.goal!, { id: "original", binding: { provider: "offline", modelId: "script", source: "explicit" } });
  workflows.replace(a, a.generation);
  const b = structuredClone(a);
  b.object = "b"; b.goal!.id = "sibling"; b.goal!.startedAt = 2000;
  workflows.bind(b);
  expect(workflows.beginGoalActivity("s", "a", "original", "first-request")).toBe(true);
  setTime(180_000);
  const current = read(); current.goal!.supervisionPaused = true;
  workflows.replace(current, current.generation);
  expect(workflows.goalDecision("s").object).toBe("b");
  setTime(300_000);
  for (const turnId of ["one", "two", "one"]) workflows.accountGoalActivity("s", "a", "first-request", { turnId });
  for (let i = 0; i < 2; i++) workflows.accountGoalActivity("s", "a", "first-request", { aborted: true });
  expect(read().goal).toMatchObject({ elapsedMinutes: 13, turnsUsed: 29, noProgress: 0, supervisionPaused: true });
  expect(workflows.getState("s", "b")).toEqual(b);
  expect(workflows.goalDecision("s").object).toBe("b");
});
