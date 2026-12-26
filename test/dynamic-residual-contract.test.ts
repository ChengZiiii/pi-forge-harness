import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture } from "./dynamic-store-fixture.js";
import { digest, DynamicStore } from "../src/forge/workflows/dynamic/store.js";
import { attempt, markSending, recoverSend, recoveryPlan, reserve } from "../src/forge/workflows/dynamic/recovery.js";
import { refundUnsubmitted, reserveAttempt, startBudget } from "../src/forge/workflows/dynamic/budget.js";
import { emptyOverlay, installFill, readFill, requestFill, type Site } from "../src/forge/workflows/dynamic/hole.js";
import { parseProgram } from "../src/forge/workflows/dynamic/program.js";

it("isolates identical operation keys and spent budgets while an unknown writer survives peer recovery", () => {
  const f = fixture();
  const path = join(f.project, "report.txt");
  for (const root of ["a", "b"]) {
    f.create(root);
    f.store.commit(root, 1, "dispatch", {}, (s, c) => {
      const budget = startBudget(c.definition.preview.program.limits, 0);
      reserve(s, c, "write", [], "job", root + "-dispatch");
      expect(reserveAttempt(budget, "job")).toBe(true);
      markSending(attempt(s, "job"));
      if (root === "a") expect(refundUnsubmitted(budget, "job", "unknown")).toBe(false);
      else expect(reserveAttempt(budget, "peer-only")).toBe(true);
      Object.assign(s, { budget });
    });
  }
  appendFileSync(path, "a"); // no receipt or stop proof
  const before = f.store.history("a");
  for (let round = 0; round < 2; round++) {
    const store = f.restart();
    for (const root of ["a", "b"]) {
      const send = recoverSend(store, root, "job", (snapshot, prior) => ({ authorized: true,
        unsubmitted: snapshot.root === "b" && prior.dispatch === "b-dispatch", evidence: "local transport journal" }));
      if (send) appendFileSync(root === "a" ? path : join(f.project, "peer.txt"), root);
      expect(send).toBe(root === "b" && round === 0);
    }
    expect(store.history("a")).toEqual(before);
    expect(store.read("a").state).toMatchObject({ budget: { charged: ["job"] } });
    expect(recoveryPlan(store.read("a").state)).toMatchObject([{ protected: true, action: "verify submission and authorization" }]);
    expect(store.read("b")).toMatchObject({ seq: 3, state: { budget: { charged: ["job", "peer-only"] },
      attempts: [{ resumed: true, recoveryEvidence: "local transport journal" }] } });
    expect(() => store.commit("a", 2, "replacement", {}, (s, c) => reserve(s, c, "write", [], "new", "new"))).toThrow(/duplicate attempt/);
  }
  expect(readFileSync(path, "utf8")).toBe("a");
  expect(readFileSync(join(f.project, "peer.txt"), "utf8")).toBe("b");
});

it("rolls back a torn fill before a rival wins and rejects the losing reply after restart", () => {
  const f = fixture();
  const store = new DynamicStore<ReturnType<typeof emptyOverlay>>(f.ledger, "run", f.generation, "session", f.project);
  const site: Site = { project: store.project, session: "session", ownerEpoch: f.generation, runId: "a", revision: "1",
    staticSiteId: "h", instancePath: "h/1", inputs: {}, depth: 1, ancestors: [],
    hole: { op: "hole", id: "h", inputs: {}, returns: "bool", groups: ["write"], checks: [], maxSteps: 2, maxFills: 1 } };
  const preview = parseProgram(JSON.stringify({ ...f.preview.program, body: [site.hole],
    limits: { ...f.preview.program.limits, fills: 1 } }), JSON.stringify(f.bindings));
  const overlay = emptyOverlay();
  const request = requestFill(overlay, site, "reply", 100, () => {})!;
  store.create("a", { source: "proposal", version: "v1", decisionId: "trusted", revision: site.revision, preview }, overlay);
  const reply = (id: string) => JSON.stringify({ body: [{ id, op: "stage", mode: "solo", group: "write", args: {} }], return: id });
  function submit(raw: string, torn: boolean) {
    return store.commit("a", 1, "install:reply", { raw }, draft => {
      installFill(preview, draft, site, request, raw, 1, () => true);
      if (torn) throw Error("torn fill");
    });
  }
  expect(() => submit(reply("first"), true)).toThrow(/torn fill/);
  expect(store.read("a").state).toEqual(overlay);
  expect(submit(reply("second"), false)).toBe(true);
  const reopened = f.restart();
  expect(() => reopened.commit("a", 1, "install:reply", { raw: reply("first") }, () => {})).toThrow(/conflict/);
  const saved = reopened.history("a");
  expect(saved.events).toHaveLength(2);
  const restored = JSON.parse(JSON.stringify(saved.snapshot.state)) as typeof overlay;
  expect(restored.pending).toEqual([]);
  expect(restored.charges).toHaveLength(1);
  expect(readFill(restored, site)).toEqual(JSON.parse(reply("second")));
});

it("rejects a cancelled predecessor cursor and a competing successor review across restart", () => {
  const f = fixture();
  f.create("a");
  f.create("b");
  const propose = (root: string, candidate: string) => {
    const prior = f.store.read(root);
    return { ...prior.definition, succession: { predecessor: root, seq: prior.seq, review: digest(candidate) } };
  };
  const stale = propose("a", "cancelled"), winner = propose("b", "first"), rival = propose("b", "second");
  const state = f.store.read("b").state;
  f.store.commit("a", 1, "cancel", {}, s => { Object.assign(s, { cancelled: true }); });
  f.store.create("winner", winner, state);
  const store = f.restart();
  expect(() => store.create("late", stale, state)).toThrow(/stale successor/);
  expect(() => store.create("rival", rival, state)).toThrow(/stale successor/);
  expect(store.successor("a")).toBeUndefined();
  expect(store.successor("b")).toMatchObject({ root: "winner", definition: winner });
  expect(store.list().map(item => item.root).sort()).toEqual(["a", "b", "winner"]);
});
