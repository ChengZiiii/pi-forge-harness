import { expect, it } from "vitest";
import { fixture } from "./dynamic-store-fixture.js";
import { advanceEngine } from "../src/forge/workflows/dynamic/engine.js";
import { planSuccession, type RevisionFacts } from "../src/forge/workflows/dynamic/revision.js";

function start() {
  const f = fixture();
  const first = advanceEngine(f.preview, { runId: "old", ownerEpoch: 1, revision: 1, instances: {} });
  const finish = (raw: string) => advanceEngine(f.preview, first.state, { ...first.ready[0], kind: "stage",
    stopped: true, accepted: true, raw, evidence: "worker-receipt" });
  return { ...f, finish };
}

it("4.9 stopped successful stage and zero exit without final proof cannot publish", () => {
  const { preview, finish } = start();
  const next = finish("true");
  expect(next.ready.map(i => i.path)).toEqual(["final/0"]);
  const missing = advanceEngine(preview, next.state, { ...next.ready[0], kind: "check", stopped: true, exitCode: 0, evidence: "" });
  expect(missing.complete).toBe(false);
  expect(missing.result).toBeUndefined();
  expect(missing.state.instances[next.ready[0].key].state).not.toBe("accepted");
});

it.each(["input", "role", "limit", "check", "active"])("4.9 format repair cannot smuggle %s into succession", field => {
  const { preview, bindings, finish } = start();
  const facts: RevisionFacts = { original: preview, predecessor: "old", seq: 2, priorSteps: 0, fills: 0,
    engine: finish('"wrong"').state, failedPath: "body/write", permission: "reader", artifacts: "report", checks: "suite",
    authorized: () => true, verify: () => true,
    budget: { v: 1, limitMs: 10000, elapsedMs: 1, last: 1, activeSince: null, maxAttempts: 8, charged: ["job"] } };
  const program = structuredClone(preview.program);
  bindings.groups.write.tasks.job.output = "string";
  const plan = (token?: string) => planSuccession(facts, JSON.stringify(program), JSON.stringify(bindings), token);
  const clean = plan();
  if (clean.status !== "handoff") throw Error("expected technical repair");
  if (field === "active") {
    facts.budget.activeSince = 1;
    expect(() => plan(clean.review)).toThrow(/revision.owner/);
    return;
  }
  if (field === "input") bindings.inputs.answer.value = "changed";
  if (field === "role") { bindings.roles.push("writer"); bindings.groups.write.tasks.job.role = "writer"; }
  if (field === "limit") program.limits.attempts++;
  if (field === "check") bindings.checks.suite.entry = "replacement.mjs";
  expect(plan().status).toBe("review");
  expect(() => plan(clean.review)).toThrow(/revision.stale/);
});
