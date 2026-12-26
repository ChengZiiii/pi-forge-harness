import { expect, it } from "vitest";
import { fillClock, startBudget, settleBudget } from "../src/forge/workflows/dynamic/budget.js";
import { childLedger, rejectChild, reserveChild, workerStop } from "../src/forge/workflows/dynamic/dispatch.js";
import type { RootControl } from "../src/forge/workflows/dynamic/control.js";
import type { Group } from "../src/forge/workflows/dynamic/data.js";

it("requires a scoped positive stop even when a worker promise settled", () => {
  const row = { run_id: "r", generation: 3, task_id: "t", stopped: 1, stop_evidence: "observed" };
  expect(workerStop(row, "r", 3, "t")).toBe("observed");
  for (const patch of [{ stopped: 0 }, { stop_evidence: null }, { observation_state: "unknown" },
    { observation_state: "blocked" }, { generation: 2 }, { task_id: "other" }]) {
    expect(() => workerStop({ ...row, ...patch }, "r", 3, "t")).toThrow();
  }
});

it("reserves the final check even if a stopped worker can retry locally", () => {
  const group: Group = { mode: "solo", inputs: {}, result: "job", tasks: { job: { role: "reader", description: "inspect",
    resources: [], acceptance: ["receipt"], dependencies: [], attempts: 3, output: "bool" } } };
  const s = childLedger("root", "child", group, {}, {}, 1);
  const b = startBudget({ seconds: 1, attempts: 3 }, 0);
  for (const attempt of ["one", "two"]) {
    const grant = { attempt, root: "root", child: "child", epoch: 1, role: "reader", digest: "original", task: "job" };
    expect(reserveChild(group, s, grant, 1, b, () => "original")).toBeUndefined();
    expect(rejectChild(group, s, grant, 1, b, 1, true)).toBe(attempt === "one" ? "ready" : "failed");
  }
  expect(b.charged).toEqual(["one", "two"]);
});

it("keeps a fill live through a long pure wait but counts concurrent work", () => {
  const root: RootControl = { runId: "r", project: "p", session: "s", ownerEpoch: 1, paused: false,
    supervisionPaused: false, frozen: false, flights: [], waits: [], cancelled: [] };
  const b = startBudget({ seconds: 1, attempts: 2 }, 0);
  const expires = fillClock(b).expires;
  settleBudget(b, root, 100, false);
  settleBudget(b, root, 100000, true);
  expect(fillClock(b)).toEqual({ expires, now: 100 });
  settleBudget(b, root, 100900, false);
  expect(() => fillClock(b)).toThrow();
});
