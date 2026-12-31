import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DynamicStore } from "../src/forge/workflows/dynamic/store.js";
import { parseProgram } from "../src/forge/workflows/dynamic/program.js";
import { fixture } from "./dynamic-store-fixture.js";
import { reserveAttempt, startBudget } from "../src/forge/workflows/dynamic/budget.js";

import { digest } from "../src/forge/workflows/dynamic/store.js";
import { dynamicEval } from "../src/forge/workflows/dynamic/eval.js";
import * as local from "../src/forge/workflows/dynamic/local-read.js";

it("portable7 persists local-prepare across two restarts and rejects exhausted or unauthorized reads", () => {
  const f = fixture();
  const limits = { seconds: 10, attempts: 2, steps: 8, parallel: 1 };
  const body = [{ op: "local.read", id: "doc", module: "docs", path: "docs/a.txt", bytes: 6, lines: 1 }];
  const bindings = JSON.stringify({ ...f.bindings, modules: { docs: ["docs"] } });
  const preview = parseProgram(JSON.stringify({ v: 1, limits, body, final: ["suite"] }), bindings);
  const budget = startBudget(limits, 0);
  const store = new DynamicStore<{ budget: typeof budget }>(f.ledger, "run", f.generation, "session", f.project);
  store.create("a", { source: "proposal", version: "v1", decisionId: "trusted", revision: digest(preview.program), preview }, { budget });
  const id = digest(["doc", "local"]);
  const operation = `local-prepare:${id}`;
  const change = { id, path: "doc" };
  expect(store.commit("a", 1, operation, change, state => {
    expect(reserveAttempt(state.budget, id)).toBe(true);
  })).toBe(true);
  const read = vi.spyOn(local, "evaluateLocal");
  try {
    for (let i = 0; i < 2; i++) {
      const reopened = f.restart() as unknown as typeof store;
      const retry = vi.fn(() => {});
      const prepared = reopened.commit("a", 2, operation, change, retry);
      expect(prepared).toBe(false);
      expect(retry).not.toHaveBeenCalled();
      const snapshot = reopened.read("a");
      expect(snapshot.seq).toBe(2);
      expect(snapshot.state.budget.charged).toEqual([id]);
      const draft = structuredClone(snapshot.state.budget);
      expect(reserveAttempt(draft, id)).toBe(false);
      expect(reserveAttempt(draft, "final")).toBe(true);
      expect(reserveAttempt(draft, "another-read")).toBe(false);
    }
    const fragment = JSON.stringify({ program: JSON.stringify({ v: 1, limits, body, final: [] }), bindings });
    expect(() => dynamicEval(fragment, f.project, f.project, false, "session")).toThrow(/eval.read/);
    expect(read).not.toHaveBeenCalled();
  } finally { read.mockRestore(); }
});

it("commits cursor and business key once, rejects competing snapshots and stale owners", () => {
  const { ledger, generation, store, create } = fixture();
  create();
  const reduce = vi.fn(() => {});
  expect(store.commit("a", 1, "done", 1, reduce)).toBe(true);
  expect(store.commit("a", 1, "done", 1, reduce)).toBe(false);
  expect(() => store.commit("a", 2, "done", 2, reduce)).toThrow(/conflict/);
  expect(() => store.commit("a", 1, "other", 1, reduce)).toThrow(/cursor/);
  expect(() => store.commit("a", 2, "rollback", 1, () => { throw Error("fault"); })).toThrow(/fault/);
  ledger.releaseControl("run", "owner", generation);
  ledger.acquireControl("run", "new");
  expect(() => store.commit("a", 2, "late", 1, reduce)).toThrow(/stale/);
  expect(reduce).toHaveBeenCalledTimes(1);
  expect(store.history("a").events.map(e => e.seq)).toEqual([1, 2]);
});

it("isolates corrupt checkpoints, never infers roots from a legacy session", () => {
  const { store, file, create, ledger, project, generation } = fixture();
  expect(store.list()).toEqual([]);
  create(); create("b");
  const db = new DatabaseSync(file);
  try { db.exec(`UPDATE dynamic_roots SET checkpoint='{"v":2}' WHERE root='a'`); } finally { db.close(); }
  expect(store.list()).toMatchObject([{ root: "a", error: expect.any(String) }, { root: "b", snapshot: { seq: 1 } }]);
  const sideEffect = vi.fn();
  expect(() => store.commit("a", 1, "bad", {}, sideEffect)).toThrow();
  expect(sideEffect).not.toHaveBeenCalled();
  expect(() => new DynamicStore(ledger, "run", generation, "other", project)).toThrow(/scope/);
});

it("avoids projecting a clock-only checkpoint", () => {
  const { store, create, ledger, project } = fixture();
  ledger.attachFiles("run", () => project);
  const save = vi.spyOn(ledger, "saveWorkflowFiles");
  create();
  expect(save).toHaveBeenCalledTimes(1);
  store.commit("a", 1, "clock", { now: 1 }, () => {});
  expect(save).toHaveBeenCalledTimes(1);
});

it("checks response operation directly and ignores unrelated corrupt roots", () => {
  const { store, file, create, ledger } = fixture();
  create(); create("b");
  const value = 'true';
  store.commit("a", 1, "answer:question", { id: "question", digest: digest(value) }, () => {});
  const db = new DatabaseSync(file);
  try { db.exec("UPDATE dynamic_roots SET checkpoint='invalid' WHERE root='b'"); } finally { db.close(); }
  const history = vi.spyOn(ledger, "dynamicHistory");
  expect(store.event("a", "answer:question").change.id).toBe("question");
  expect(store.successor("a")).toBeUndefined();
  expect(history).not.toHaveBeenCalled();
});

it("stores project-only immutable candidates, rebinds values without transferring history", () => {
  const { store, preview, bindings, create, ledger, project } = fixture();
  const saved = store.save("draft", preview);
  expect(JSON.stringify(saved)).not.toMatch(/private-answer|decisionId|trusted|Continue/);
  expect(store.list()).toEqual([]);
  const elsewhere = join(project, "other");
  ledger.createRun({ runId: "other", project: elsewhere, parentSession: "two" });
  expect(new DynamicStore(ledger, "other", 0, "two", elsewhere).templates()).toEqual([]);
  ledger.createRun({ runId: "same", project, parentSession: "three" });
  const next = new DynamicStore(ledger, "same", 0, "three", project);
  bindings.inputs.answer.value = "different";
  expect(next.rebind(saved.revision, JSON.stringify(bindings)).bindings.inputs.answer.value).toBe("different");
  create();
  const original = store.read("a");
  const revised = parseProgram(JSON.stringify({ ...saved.program, limits: { ...saved.program.limits, seconds: 8 } }), JSON.stringify(bindings));
  const diff = store.derive(saved.revision, revised);
  expect(diff.changed).toEqual(["limits"]);
  expect(diff.candidate.parent).toBe(saved.revision);
  expect(store.templates()).toHaveLength(2);
  expect(store.read("a")).toEqual(original);
  expect(next.list()).toEqual([]);
});
