import { expect, it } from "vitest";
import { fixture, launchFixture, proposal, sessionBasis, trustedEvent } from "./workflow-admission-fixture.js";

it.each(["owner", "source-check", "target"] as const)("rejects a late start after %s changes generation", phase => {
  const f = fixture();
  const { session, ledger, runId, workflows } = f;
  const object = "pending";
  workflows.bind({ session, object, generation: 0, revision: 0, mode: "solo", paused: false, stopped: false, consumed: [] });
  let deciding = false;
  let admitted = 0;
  function takeover() {
    f.ownerGeneration = ledger.recoverControl(runId, "fixture-owner", f.ownerGeneration, "replacement", "original controller stopped");
    workflows.attach(ledger, runId, f.ownerGeneration, session);
  }
  const service = launchFixture(f, {
    sourceApproved: () => {
      if (deciding && phase === "source-check") takeover();
      return true;
    },
    admission: () => { admitted++; return { admitted: 1, blocked: [] }; },
  });
  const result = service.prepare({ session, objectId: object, targetId: "definition", basis: sessionBasis(session), proposal: proposal() });
  if (result.status !== "prepared") throw new Error(JSON.stringify(result));
  if (phase === "owner") takeover();
  if (phase === "target") workflows.replace(workflows.getState(session, object), 0);
  const before = ledger.workflowSnapshot(runId, f.ownerGeneration, session);
  deciding = true;
  const event = trustedEvent(result.prepared);
  expect(service.decide(result.prepared.ref, "start", event)).toMatchObject({ status: "blocked" });
  expect(admitted).toBe(0);
  expect(ledger.workflowSnapshot(runId, f.ownerGeneration, session)).toEqual(before);
  expect(ledger.getDecision(`launch-${event.eventId}`)).toBeUndefined();
  expect(ledger.attemptsForRun(runId)).toEqual([]);
});
