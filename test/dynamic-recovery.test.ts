import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { accept, attempt, markSending, recordReceipt, recordStop, recoveryPlan, recoverSend, reserve } from "../src/forge/workflows/dynamic/recovery.js";
import { capture, checkInput, deliverySummary } from "../src/forge/workflows/dynamic/artifacts.js";
import { fixture } from "./dynamic-store-fixture.js";

function reserved(path?: string) {
  const f = fixture(path);
  f.create();
  f.store.commit("a", 1, "reserve", {}, (s, c) => reserve(s, c, "write", [], "job", "dispatch"));
  return f;
}

it.each(["reserved", "sent", "receipt", "accepted"])("reopens twice after %s without duplicating writes", boundary => {
  const { store, restart, project } = reserved();
  const file = join(project, "report.txt");
  if (boundary !== "reserved") {
    store.commit("a", 2, "send", {}, s => markSending(attempt(s, "job")));
    appendFileSync(file, "x");
  }
  if (["receipt", "accepted"].includes(boundary)) {
    store.commit("a", 3, "receipt", {}, s => recordReceipt(attempt(s, "job"), "dispatch", "child", "receipt", true));
  }
  if (boundary === "accepted") {
    store.commit("a", 4, "stop", {}, s => recordStop(attempt(s, "job"), "dispatch", "stopped"));
    store.commit("a", 5, "accept", {}, (s, c) => accept(s, c, "job", "verified"));
  }
  const seq = store.read("a").seq;
  for (let i = 0; i < 2; i++) {
    const active = restart();
    expect(recoverSend(active, "a", "job", () => ({ authorized: false, unsubmitted: true, evidence: "revoked" }))).toBe(false);
    if (recoverSend(active, "a", "job", () => ({ authorized: true, unsubmitted: boundary === "reserved", evidence: "dispatch log" }))) appendFileSync(file, "x");
    const snapshot = active.read("a");
    expect(snapshot.seq).toBe(seq + Number(boundary === "reserved"));
    expect(snapshot.state.attempts).toHaveLength(1);
    expect(recoveryPlan(snapshot.state)[0].protected).toBe(boundary !== "accepted");
    expect(readFileSync(file, "utf8")).toBe("x");
  }
});

function produced(path?: string) {
  const f = reserved(path);
  f.store.commit("a", 2, "result", {}, s => {
    const a = attempt(s, "job");
    markSending(a);
    recordReceipt(a, "dispatch", "child", "receipt", true);
    recordStop(a, "dispatch", "stopped");
  });
  return f;
}

it("rejects missing, escaping and linked paths", () => {
  expect(() => fixture("../outside")).toThrow();
  const { store, project } = produced("link/report.txt");
  expect(() => capture(store.read("a"), "job", "report")).toThrow();
  mkdirSync(join(project, "target"));
  writeFileSync(join(project, "target/report.txt"), "report");
  symlinkSync(join(project, "target"), join(project, "link"), "junction");
  expect(() => capture(store.read("a"), "job", "report")).toThrow(/link/);
});

it("ties final proof to the stopped producer and exact files, never signs the source", () => {
  const { store, project, restart } = produced();
  const file = join(project, "report.txt");
  writeFileSync(file, "original");
  store.commit("a", 3, "job-accepted", {}, (s, c) => {
    accept(s, c, "job", "verified");
    s.artifacts.push(capture(c, "job", "report"));
    s.required.push(attempt(s, "job").instance);
    reserve(s, c, "suite", [], "gate", "gate-dispatch");
    markSending(attempt(s, "gate"));
  });
  const check = { ...checkInput(store.read("a"), "gate", "suite"), exit: 0 };
  store.commit("a", 4, "gate-result", check, s => {
    const a = attempt(s, "gate");
    recordReceipt(a, a.dispatch, "validator", "gate-receipt", check);
    recordStop(a, a.dispatch, "exit");
  });
  expect(() => deliverySummary(store.read("a"))).toThrow();
  store.commit("a", 5, "gate-accepted", {}, (s, c) => {
    accept(s, c, "gate", "verified");
    s.checks.push(check);
    s.expansionComplete = true;
  });
  const current = restart().read("a");
  const summary = deliverySummary(current);
  expect(summary).toMatchObject({ source: "proposal", version: "v1", revision: expect.any(String), checks: [{ attempt: "gate" }], artifacts: [{ attempt: "job", instance: expect.any(String) }] });
  expect(summary).not.toHaveProperty("approval");
  const forged = structuredClone(current);
  forged.state.checks[0].root = "old";
  expect(() => deliverySummary(forged)).toThrow();
  writeFileSync(file, "modified");
  expect(() => deliverySummary(current)).toThrow();
  rmSync(file);
  expect(() => deliverySummary(current)).toThrow();
});
