import { expect, it } from "vitest";
import { reserveAttempt, settleBudget, startBudget } from "../src/forge/workflows/dynamic/budget.js";
import { emptyOverlay, installFill, requestFill, type Site } from "../src/forge/workflows/dynamic/hole.js";
import { recoverFill } from "../src/forge/workflows/dynamic/recovery.js";

const site: Site = { project: "p", session: "s", ownerEpoch: 1, runId: "run", revision: "1",
  staticSiteId: "h", instancePath: "h/1", inputs: {}, depth: 1, ancestors: [],
  hole: { op: "hole", id: "h", inputs: {}, returns: "bool", groups: ["reader"], checks: [], maxSteps: 1, maxFills: 1 } };
function waiting(active = false) {
  const budget = startBudget({ seconds: 1, attempts: 1 }, 0), o = emptyOverlay();
  const root = { ...site, paused: false, supervisionPaused: false, frozen: false, cancelled: [], waits: [], flights: [] };
  const old = requestFill(o, site, "old", 1000, () => expect(reserveAttempt(budget, "old")).toBe(true))!;
  settleBudget(budget, root, 250, active);
  settleBudget(budget, root, 5000, false);
  return { budget, o, old };
}
const proof = { authorized: true, localOnly: true, now: 5000 };
it("renews only the local reply reference after pure waiting, once per expired reference", () => {
  const { budget, o, old } = waiting();
  const next = recoverFill(o, site, "old", budget, proof)!;
  expect(next.expires).toBe(5750);
  expect(next.requestId).not.toBe("old");
  expect(recoverFill(o, site, "old", budget, proof)).toBeUndefined();
  expect(recoverFill(o, site, next.requestId, budget, proof)).toBeUndefined();
  expect(o.pending).toEqual([next]);
  expect(o.charges).toHaveLength(1);
  expect(budget.charged).toEqual(["old"]);
  expect(() => installFill(null!, o, site, old, "{}", 5000, () => true)).toThrow("$fill.stale");
});
it("rejects spent execution time, revoked authority, uncertain sends and expired supervision", () => {
  const { budget, o, old } = waiting();
  for (const delta of [{ authorized: false }, { localOnly: false }, { deadline: null }, { deadline: 5000 }]) {
    expect(recoverFill(o, site, "old", budget, { ...proof, ...delta })).toBeUndefined();
  }
  expect(recoverFill(o, site, "old", waiting(true).budget, proof)).toBeUndefined();
  expect(o.pending).toEqual([old]);
  expect(recoverFill(o, site, "old", budget, { ...proof, deadline: 5010 })?.expires).toBe(5010);
});
it("rotates an unexpired reference on owner handoff but refuses another session", () => {
  const { budget, o } = waiting();
  const first = recoverFill(o, site, "old", budget, proof)!;
  const next = { ...site, ownerEpoch: 2 };
  expect(() => recoverFill(o, { ...next, session: "other" }, first.requestId, budget, proof)).toThrow("$fill.recovery");
  const renewed = recoverFill(o, next, first.requestId, budget, proof)!;
  expect(renewed.ownerEpoch).toBe(2);
  expect(renewed.reservation).toBe("old");
  expect(() => installFill(null!, o, site, first, "{}", 5000, () => true)).toThrow("$fill.stale");
});
