import { expect, it } from "vitest";
import { fixture, launchFixture, proposal, sessionBasis, trustedEvent } from "./workflow-admission-fixture.js";
import { approvalDigest, workflowVersion } from "../src/forge/workflows/index.js";
import { selectCompositeStages } from "../src/forge/workflows/composite-admission.js";

it("composite handoff preserves the deadline, rejects stale grants and freezes running writers", () => {
  let now = Date.now(), approved = true;
  const f = fixture({ now: () => now }), { session, workflows } = f;
  const service = launchFixture(f, { now: () => now, sourceApproved: () => approved });
  const launches: number[] = [];
  service.registerCompositeAdapter("staged", { initialTaskIds: [], stages: [
    { objectId: "child", taskId: "task-1", mode: "solo" },
  ], async run(child) { launches.push(child.ownerEpoch); } });
  const object = "parent";
  const draft = service.prepare({ session, objectId: object, targetId: "target", basis: sessionBasis(session),
    proposal: proposal({ kind: "composite", adapterId: "staged", mode: "swarm", maxTurns: 2, maxMinutes: 1 }) });
  if (draft.status !== "prepared") throw new Error(draft.missing.join());
  const { ref, rootId } = draft.prepared;
  expect(service.decide(ref, "start", trustedEvent(draft.prepared, now)).status).toBe("started");
  const started = now;
  now += 30000;
  const change = (mode: "crew" | "solo") => {
    const { before, scope } = workflows.switchPreview(session, object, mode);
    return workflows.switchExecution({ id: `trusted-${mode}`, session, object, action: "run", source: "trusted-ui",
      generation: before.generation, digest: approvalDigest(before), shownVersion: workflowVersion(before), scope, expiresAt: now + 1000 }, mode);
  };
  approved = false;
  expect(() => change("solo")).toThrow(/handoff/);
  approved = true;
  expect(change("solo")).toMatchObject({ ownerEpoch: 2, executionAuthorization: { authorizedAt: started } });
  expect(service.admit(rootId, "child", "task-1", "old", 1).status).toBe("blocked");
  expect(service.admit(rootId, "child", "task-1", "new", 2).status).toBe("admitted");
  expect(() => change("crew")).toThrow(/frozen/);
  expect(workflows.getState(session, object)).toMatchObject({ ownerEpoch: 2, paused: true, mode: "solo" });
  expect(launches).toEqual([2]);
});

it("composite selection waits on empty, old ownership and unfinished earlier waves", () => {
  const root = { mode: "crew" as const, ownerEpoch: 2, wave: { a: 1, b: 2 } };
  const a = { child: "one", task: "x", template: "a", ready: true };
  const b = { ...a, child: "two", template: "b" };
  expect(selectCompositeStages(root, [], [], 2).waiting).toBe("dependencies");
  expect(selectCompositeStages(root, [{ ...a, epoch: 1 }], [b], 2).waiting).toBe("ownership");
  expect(selectCompositeStages(root, [], [{ ...a, ready: false }, b], 2).tasks).toEqual([]);
  expect(selectCompositeStages(root, [], [b, a], 2).tasks).toEqual([a]);
  expect(selectCompositeStages({ ...root, mode: "solo" }, [], [b, a], 2).tasks).toEqual([b]);
  expect(selectCompositeStages({ ...root, mode: "swarm" }, [], [b, b, a], 2).tasks).toEqual([b, a]);
});
