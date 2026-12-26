import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { fixture } from "./dynamic-store-fixture.js";
import { attempt, markSending, recordReceipt, recordStop, reserve, accept, recoveryPlan } from "../src/forge/workflows/dynamic/recovery.js";
import { cancelBranch, reserveFlight, settleFlight, type RootControl } from "../src/forge/workflows/dynamic/control.js";
import { capture, checkInput } from "../src/forge/workflows/dynamic/artifacts.js";
import { digest } from "../src/forge/workflows/dynamic/store.js";

it("rolls back a torn receipt and acceptance without replaying the producer", () => {
  const f = fixture();
  f.create();
  f.store.commit("a", 1, "send", {}, (s, c) => {
    reserve(s, c, "write", [], "job", "dispatch");
    markSending(attempt(s, "job"));
  });
  const path = join(f.project, "report.txt");
  appendFileSync(path, "once");
  function receipt(store: typeof f.store, fault: boolean) {
    store.commit("a", 2, "receipt", {}, s => {
      const a = attempt(s, "job");
      recordReceipt(a, "dispatch", "child", "r1", true);
      recordStop(a, "dispatch", "exit");
      if (fault) throw Error("torn receipt");
    });
  }
  expect(() => receipt(f.store, true)).toThrow(/torn receipt/);
  const reopened = f.restart();
  expect(recoveryPlan(reopened.read("a").state)[0].protected).toBe(true);
  receipt(reopened, false);
  function validate(store: typeof f.store, fault: boolean) {
    store.commit("a", 3, "validate", {}, (s, c) => {
      accept(s, c, "job", "verified");
      s.artifacts.push(capture(c, "job", "report"));
      if (fault) throw Error("torn acceptance");
      reserve(s, c, "suite", [], "gate", "check");
    });
  }
  expect(() => validate(reopened, true)).toThrow(/torn acceptance/);
  const final = f.restart();
  const before = final.history("a");
  expect(before.events).toHaveLength(3);
  expect(before.snapshot.state.artifacts).toEqual([]);
  expect(before.snapshot.state.attempts).toHaveLength(1);
  expect(recoveryPlan(before.snapshot.state)[0].action).toBe("validate receipt");
  validate(final, false);
  const snapshot = final.read("a");
  expect(checkInput(snapshot, "gate", "suite").manifest).toBeTruthy();
  const forged = structuredClone(snapshot);
  attempt(forged.state, "job").receipt!.id = "old";
  expect(() => checkInput(forged, "gate", "suite")).toThrow(/changed/);
  expect(readFileSync(path, "utf8")).toBe("once");
});

it("restores two competing roots and retains both leases on unconfirmed reports", () => {
  const f = fixture();
  const owner = { project: f.project, session: "session", ownerEpoch: 1 };
  const roots: RootControl[] = ["a", "b"].map(runId => ({ ...owner, runId, paused: false,
    supervisionPaused: false, frozen: false, cancelled: [], waits: [], flights: [] }));
  const claim = (all: RootControl[], id: string, writes: string[], cap = 2) => reserveFlight(all, owner, id,
    { path: ["worker"], writes, attempt: id + all.find(r => r.runId === id)!.flights.length }, cap, 2);
  expect(claim(roots, "a", ["src/a"])).toBe(true);
  expect(claim(roots, "b", ["src/b"])).toBe(true);
  for (const root of roots) {
    f.create(root.runId);
    f.store.commit(root.runId, 1, "reserve", {}, (s, c) => {
      reserve(s, c, "write", [], root.runId + "0", root.runId);
      markSending(s.attempts[0]);
      Object.assign(s, { control: root });
    });
  }
  const store = f.restart();
  const restored = roots.map(r => structuredClone((store.read(r.runId).state as import("../src/forge/workflows/dynamic/artifacts.js").Delivery & { control: RootControl }).control));
  expect(digest(restored)).toBe(digest(roots));
  const [a, b] = restored;
  expect(settleFlight(b, "b0", false)).toBe(false);
  expect(claim(restored, "a", ["other"])).toBe(false);
  expect(cancelBranch(b, [])).toEqual(["b0"]);
  expect(claim(restored, "a", ["SRC\\b\\nested"], 3)).toBe(false);
  expect(settleFlight(b, "b0", true)).toBe(false);
  expect(claim(restored, "a", ["src/b"])).toBe(true);
  expect(a.flights).toHaveLength(2);
});
