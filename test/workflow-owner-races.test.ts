import { expect, it } from "vitest";
import { fixture, launchFixture, proposal, sessionBasis, trustedEvent } from "./workflow-admission-fixture.js";
import { goalDigest, type WorkflowState } from "../src/forge/workflows/index.js";

function launched() {
  const f = fixture();
  const { session, workflows, ledger, ownerGeneration: generation, runId } = f;
  const object = "object";
  const read = () => workflows.getState(session, object);
  const service = launchFixture(f, { admission: request => {
    const state = read(), next = structuredClone(state);
    const first = next.swarm!.tasks[0]!;
    next.generation++;
    first.state = "reserved";
    first.attempts.push({ number: 1, callId: "old", status: "reserved", agent: "fixture-reader" });
    ledger.admit(runId, generation, { ...request, taskId: JSON.stringify([object, first.id]), workflowTaskId: first.id,
      taskDefinition: "fixture", attemptId: "old", attempt: 1, role: "fixture-reader", roleDigest: "fixture:fixture-reader",
      expectedWorkflowState: JSON.stringify(state), nextWorkflowState: JSON.stringify(next), claims: [], definitionDigest: "fixture" });
    return { admitted: 1, eligible: 1, blocked: [] };
  } });
  const first = proposal().tasks[0]!;
  const prepared = service.prepare({ session, objectId: object, targetId: "target", basis: sessionBasis(session),
    proposal: proposal({ tasks: [first, { ...first, id: "next", dependencies: [first.id] }] }) });
  if (prepared.status !== "prepared") throw new Error("expected prepared");
  expect(service.decide(prepared.prepared.ref, "start", trustedEvent(prepared.prepared)).status).toBe("started");
  ledger.bind("old", generation, "child");
  ledger.start("old", generation);
  const receipt = (result = "report") => ledger.recordResult("old", generation, "child", "receipt",
    JSON.stringify({ status: "completed", outcome: "executed", result }));
  expect(receipt()).toBe(true);
  const acceptedProjection = () => {
    const state = read(), first = state.swarm!.tasks[0]!;
    first.state = "accepted";
    Object.assign(first.attempts[0]!, { status: "reported", evidence: ["checked"] });
    workflows.replace(state, state.generation);
  };
  const change = () => {
    const { before, scope } = workflows.switchPreview(session, object, "crew");
    return workflows.switchExecution({ session, object, action: "run", id: "trusted-change", source: "trusted-ui",
      generation: before.generation, scope, shownVersion: workflows.version(session, object),
      expiresAt: Date.now() + 60000, digest: workflows.decisionDigest(session, object) }, "crew");
  };
  return { ...f, read, receipt, acceptedProjection, change, ready: () => workflows.dispatch(session, object).map(t => t.id) };
}

it("3.2 freezes the old scheduler when a projected acceptance races an unconfirmed ledger writer", () => {
  const f = launched();
  f.acceptedProjection();
  expect(() => f.change()).toThrow(/unresolved attempt or writer/);
  expect(f.read()).toMatchObject({ paused: true, mode: "solo", ownerEpoch: 1 });
  expect(f.ready()).toEqual([]);
  expect(f.ledger.getDecision("trusted-change")).toBeUndefined();
});

it("3.1/3.2/3.5 fences role drift and duplicate or conflicting old receipts after owner exchange", () => {
  const f = launched();
  f.ledger.confirmStopped("old", "verified");
  f.ledger.accept("old", f.ownerGeneration, ["checked"], f.runId);
  f.acceptedProjection();
  f.workflows.configureRoleResolver(f.session, () => "changed-model");
  expect(() => f.change()).toThrow(/Role binding changed/);
  f.workflows.configureRoleResolver(f.session, role => `fixture:${role}`);
  expect(f.change().ownerEpoch).toBe(2);
  const snapshot = f.read(), wakes = f.ledger.wakeDiagnostics(f.runId);
  expect(f.ready()).toEqual(["next"]);
  expect(f.receipt()).toBe(false);
  expect(() => f.receipt("different")).toThrow(/receipt collision/);
  expect(f.read()).toEqual(snapshot);
  expect(f.ledger.wakeDiagnostics(f.runId)).toEqual(wakes);
  expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(1);
  expect(f.ready()).toEqual(["next"]);
});

it("3.3/4.1/4.4 does not charge worker-only waiting, freezes during planning, and refuses a sibling Goal", () => {
  let time = 60000;
  const { session, workflows } = fixture({ now: () => time });
  const checks = [{ kind: "contains" as const, file: "out", text: "ok" }];
  const state: WorkflowState = { session, object: "a", rootId: "root", generation: 0, mode: "solo", consumed: [], paused: false, stopped: false,
    goal: { description: "verify", checks, startedAt: time, maxMinutes: 10, elapsedMinutes: 0, maxTurns: 5, turnsUsed: 2, noProgress: 0 },
    swarm: { version: 1, runId: "root", owner: session, revision: 1, state: "active", objective: "verify", seats: 1, ownedChildren: ["worker"],
      tasks: [{ id: "work", description: "work", dependencies: [], claims: [], acceptance: ["ok"], state: "running",
        attempts: [{ number: 1, callId: "worker", status: "running" }] }] } };
  state.goal!.authorization = goalDigest(state.goal!);
  workflows.bind(state);
  workflows.bind({ session, object: "b", rootId: "root", generation: 0, mode: "solo", consumed: [], paused: false, stopped: false });
  expect(() => workflows.decide({ session, object: "b", id: "trusted-attach", generation: 0, action: "attach_goal",
    digest: workflows.decisionDigest(session, "b"), goal: { description: "second", checks } })).toThrow(/already attached/);
  time += 4 * 60000;
  workflows.setMode(session, "plan", "a");
  const read = () => workflows.getState(session, "a");
  expect(read().goal).toMatchObject({ elapsedMinutes: 0, turnsUsed: 2 });
  expect(read().goal?.activeSince).toBeUndefined();
  time += 30 * 60000;
  const returned = read();
  returned.swarm!.ownedChildren = [];
  returned.swarm!.tasks[0]!.state = "reported";
  returned.swarm!.tasks[0]!.attempts[0]!.status = "reported";
  workflows.replace(returned, returned.generation);
  expect(workflows.goalDecision(session).reason).toBe("planning");
  workflows.setMode(session, "normal");
  expect(read().goal).toMatchObject({ elapsedMinutes: 0, turnsUsed: 2 });
  expect(read().goal?.activeSince).toBeUndefined();
  time += 6 * 60000;
  const exhausted = read();
  expect(exhausted.goal?.elapsedMinutes).toBe(0);
  exhausted.goal!.elapsedMinutes = exhausted.goal!.maxMinutes;
  workflows.replace(exhausted, exhausted.generation);
  expect(workflows.goalDecision(session).reason).toBe("budget-time");
  expect(workflows.dispatch(session, "a")).toEqual([]);
});
