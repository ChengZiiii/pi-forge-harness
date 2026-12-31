import { expect, it, vi } from "vitest";
import { admitChild, canHandoff, childLedger, readyChildren, settleChild, verifyChild } from "../src/forge/workflows/dynamic/dispatch.js";
import { startBudget } from "../src/forge/workflows/dynamic/budget.js";
import type { Group, Task } from "../src/forge/workflows/dynamic/data.js";
const task = (resource: string, wave: number): Task => ({ role: "reader", description: "inspect", resources: [resource], wave,
  output: "bool", acceptance: ["verified"], dependencies: [], attempts: 2 });
const group: Group = { mode: "crew", inputs: {}, result: "c", tasks: { a: task("a", 1), b: task("b", 1), c: task("c", 2) } };
const grant = { root: "root", child: "child", task: "a", epoch: 1, attempt: "one", role: "reader", digest: "original" };
const approved = () => "original";
const admit = vi.fn((_root: string, _owner: string, _task: string, attemptId: string) => ({ status: "admitted" as const, attemptId }));
const budget = () => startBudget({ seconds: 10, attempts: 2 }, 0);
it("deduplicates overlapping explicit and module resources", () => {
  const g = { ...group, tasks: { a: { ...task("src/file.ts", 1), moduleArg: "module" } } };
  const ledger = childLedger("root", "child", g, { files: ["src/file.ts", "src/other.ts"] }, { module: "files" }, 1);
  expect(ledger.tasks[0].claims.map(c => c.path)).toEqual(["src/file.ts", "src/other.ts"]);
});

it("only the child can refill, and Crew waits for the entire wave", () => {
  const s = childLedger("root", "child", group, {}, {}, 2), b = budget();
  expect(admitChild(group, s, { ...grant, child: "root" }, 1, b, approved, admit)).toBeTruthy();
  expect(admitChild(group, s, grant, 1, b, approved, admit)).toBeUndefined();
  expect(admit).toHaveBeenCalledWith("root", "child", "a", "one", 1);
  s.tasks[1].state = "accepted";
  expect(readyChildren(group, s)).toEqual([]);
  expect(readyChildren({ ...group, mode: "swarm" }, s).map(t => t.id)).toEqual(["c"]);
  expect(canHandoff(s)).toBe(false);
  const receipt = { stopped: true, accepted: true, retryable: false };
  expect(settleChild(group, s, grant, 2, receipt)).toBe("evidence");
  expect(settleChild(group, s, grant, 1, receipt)).toBe("accepted");
  expect(canHandoff(s)).toBe(true);
});
it("rejects revoked, unavailable and drifted roles, conflicting paths and unapproved rework", () => {
  const s = childLedger("root", "child", group, {}, {}, 2), b = budget();
  s.tasks[1].claims[0].path = "A/sub";
  expect(readyChildren(group, s).map(t => t.id)).toEqual(["a"]);
  for (const digest of [() => "other", () => undefined, () => { throw Error(); }]) {
    expect(verifyChild(grant, structuredClone(s), 1, digest)).toBe(false);
  }
  expect(admitChild(group, s, grant, 1, b, approved, () => ({ status: "blocked", reason: "revoked" }))).toBe("revoked");
  expect(b.charged).toEqual([]);
  for (const attempt of ["one", "two"]) {
    const g = { ...grant, attempt };
    expect(admitChild(group, s, g, 1, b, approved, admit)).toBeUndefined();
    settleChild(group, s, g, 1, { stopped: true, accepted: false, retryable: true });
  }
  expect(s.tasks[0].state).toBe("failed");
  expect(s.tasks[0].attempts.map(a => a.agent)).toEqual(["reader", "reader"]);
});
