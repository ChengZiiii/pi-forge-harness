import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture } from "./dynamic-store-fixture.js";
import { childLedger, handoffChild, readyChildren, reserveChild, settleChild, verifyChild } from "../src/forge/workflows/dynamic/dispatch.js";
import { settleBudget, startBudget } from "../src/forge/workflows/dynamic/budget.js";
import { parseBindings } from "../src/forge/workflows/dynamic/bindings.js";
import { freezeCheck, runFrozenCheck, checkValue } from "../src/forge/workflows/dynamic/check.js";
import { attempt, reserve, markSending, recordReceipt, recordStop, recoveryPlan } from "../src/forge/workflows/dynamic/recovery.js";
import { digest } from "../src/forge/workflows/dynamic/store.js";

it("distinguishes absent supervision from unavailable and expired deadlines", () => {
  const root = { project: "p", session: "s", runId: "r", ownerEpoch: 1, paused: false, frozen: false,
    supervisionPaused: false, flights: [], waits: [], cancelled: [] };
  const b = startBudget({ seconds: 10, attempts: 2 }, 0);
  expect(settleBudget(b, root, 0, true)).toMatchObject({ timeoutMs: 10000, goalUnavailable: false });
  expect(settleBudget(b, root, 100, true, null)).toMatchObject({ timeoutMs: 0, goalUnavailable: true, goalExpired: false, wakeMs: 9900 });
  expect(settleBudget(b, root, 200, true, 200)).toMatchObject({ timeoutMs: 0, goalUnavailable: false, goalExpired: true });
});

it("drains the prior owner, fences late success and rejects changed request snapshots", () => {
  const group = fixture().preview.bindings.groups.write;
  const swarm = childLedger("root", "first", group, {}, {}, 1);
  const role = { provider: "fixture", model: "a", permissions: ["read"] };
  const grant = { root: "root", child: "first", epoch: 1, task: "job", attempt: "one", role: "reader", digest: digest(role) };
  const budget = startBudget({ seconds: 10, attempts: 2 }, 0);
  expect(reserveChild(group, swarm, grant, 1, budget, () => digest(role))).toBeUndefined();
  for (const delta of [{ provider: "other" }, { model: "b" }, { permissions: [] }]) {
    expect(verifyChild(grant, structuredClone(swarm), 1, () => digest({ ...role, ...delta }))).toBe(false);
  }
  expect(handoffChild(swarm, "first", 1, "next")).toBeUndefined();
  expect(readyChildren(group, swarm)).toEqual([]);
  const receipt = { stopped: false, accepted: true, retryable: false };
  expect(settleChild(group, swarm, grant, 1, receipt)).toBe("waiting");
  expect(handoffChild(swarm, "first", 1, "next")).toBeUndefined();
  receipt.stopped = true;
  expect(settleChild(group, swarm, grant, 1, receipt)).toBe("evidence");
  const next = handoffChild(swarm, "first", 1, "next")!;
  expect(next.epoch).toBe(2);
  expect(next.swarm.tasks[0].state).toBe("failed");
  const before = digest(next);
  expect(settleChild(group, next.swarm, grant, next.epoch, receipt)).toBe("evidence");
  expect(digest(next)).toBe(before);
});

it("launches two approved native comparisons and fences declared script drift", async () => {
  const { project, bindings } = fixture();
  const windows = process.platform === "win32", entry = windows ? "fc.exe" : "cmp";
  copyFileSync(windows ? join(process.env.SystemRoot!, "System32", entry) : "/usr/bin/cmp", join(project, entry));
  for (const file of ["a", "b", "reference", "verification.js"]) writeFileSync(join(project, file), "same");
  const command = (id: string) => ({ entry, cwd: ".", timeout: 5, args: [id, "reference"], artifacts: [id], scripts: ["verification.js"] });
  const b = parseBindings(JSON.stringify({ ...bindings, artifacts: { a: "a", b: "b" }, checks: { moduleGate: command("a"), suite: command("b") } }));
  const gate = { trustedCheckRoot: () => project, remainingMs: () => 5000, getActiveTools: () => ["bash"] };
  const signal = new AbortController().signal;
  for (const ref of ["moduleGate", "suite"]) {
    const fixed = freezeCheck(project, b, ref);
    const result = await runFrozenCheck(fixed, b, ref, signal, gate);
    expect(checkValue(fixed, b, ref, result, false)).toEqual({ ok: true });
  }
  const fixed = freezeCheck(project, b, "suite");
  writeFileSync(join(project, "verification.js"), "changed");
  await expect(runFrozenCheck(fixed, b, "three", signal, gate)).rejects.toThrow(/drift/);
});

it("retains unknown stop across ledger restart; matching proof never grants success", () => {
  const f = fixture(); f.create();
  f.store.commit("a", 1, "unknown", {}, (s, c) => {
    reserve(s, c, "suite", [], "check", "dispatch");
    const a = attempt(s, "check");
    markSending(a);
    recordReceipt(a, "dispatch", "check", "receipt", { status: "unknown", stopped: false });
  });
  const store = f.restart();
  expect(recoveryPlan(store.read("a").state)[0]).toMatchObject({ protected: true, action: "verify stop" });
  expect(() => store.commit("a", 2, "wrong", {}, s => recordStop(attempt(s, "check"), "other", "exit"))).toThrow();
  store.commit("a", 2, "verified", {}, s => recordStop(attempt(s, "check"), "dispatch", "exit"));
  const state = store.read("a").state;
  expect(recoveryPlan(state)[0]).toMatchObject({ protected: false, action: "validate receipt" });
  expect(attempt(state, "check").acceptance).toBeUndefined();
  expect(state.checks).toEqual([]);
});
