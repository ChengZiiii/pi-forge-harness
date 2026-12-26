import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";
import { approvalDigest, goalDigest, registerWorkflows, workflowVersion, type WorkflowState } from "../src/forge/workflows/index.js";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";
import type { CompositeAdapter, CompositeChild } from "../src/forge/workflows/composite-admission.js";

function fixture(goal?: "paused" | "active" | "exhausted", initialTaskIds: string[] = []) {
  const project = mkdtempSync(path.join(tmpdir(), "forge-stage-"));
  let clock = Date.now(), role = "reader-v1";
  const ledger = new ForgeLedger(path.join(project, "stages.sqlite"), { now: () => clock });
  onTestFinished(() => { ledger.close(); rmSync(project, { recursive: true, force: true }); });
  const runId = "run", session = "session", objectId = "parent", rootId = "root", targetId = "target";
  ledger.createRun({ runId, project, parentSession: session });
  let generation = ledger.acquireControl(runId, "first");
  const launched: CompositeChild[] = [];
  const adapter: CompositeAdapter = { initialTaskIds, stages: [
    { objectId: "left", taskId: "a", mode: "crew" }, { objectId: "right", taskId: "b", mode: "swarm" },
  ], async run(child) {
    launched.push(child);
    await new Promise<void>(resolve => child.signal.addEventListener("abort", () => resolve(), { once: true }));
  } };
  function connect(owner: number) {
    const workflows = registerWorkflows({ on() {} } as unknown as ExtensionAPI, { verifySnapshot: () => true });
    workflows.attach(ledger, runId, owner, session);
    const service = new WorkflowLaunchService({ workflows, ledger, currentSession: () => session, now: () => clock,
      runId: () => runId, ownerGeneration: () => owner, projectForSession: () => project,
      verifyBasis: () => ({ valid: true, approved: true, digest: "a".repeat(64) }),
      roleDigest: () => role, isRoleAvailable: () => true, isTrustedContext: () => true,
      createContext: () => ({ cwd: project }) as ExtensionContext });
    const unregister = service.registerCompositeAdapter("staged", adapter);
    return { workflows, service, unregister };
  }
  const { workflows, service, unregister } = connect(generation);
  if (goal) {
    const state: WorkflowState = { session, object: objectId, rootId, targetId, generation: 1, ownerEpoch: 1,
      proposalKind: "direct", mode: "solo", paused: false, stopped: false, consumed: ["prior"],
      goal: { id: "original", description: "inspect", checks: [{ kind: "contains", file: "report", text: "ok" }],
        supervisionPaused: goal !== "active", startedAt: clock, maxMinutes: 60, elapsedMinutes: 4,
        turnsUsed: goal === "exhausted" ? 60 : 27, maxTurns: 60, noProgress: 0 } };
    state.goal!.authorization = goalDigest(state.goal!);
    state.executionAuthorization = { decisionId: "prior", session, digest: approvalDigest(state), version: workflowVersion(state) };
    workflows.bind(state);
  }
  const draft = service.prepare({ session, objectId, targetId, rootId,
    basis: { kind: "session", sessionId: session, messageId: "message", summaryDigest: "a".repeat(64) },
    proposal: { kind: "composite", adapterId: "staged", mode: "swarm", objective: "inspect", supervision: "none",
      seats: 1, maxTurns: 3, maxMinutes: 1, tasks: adapter.stages.map(({ taskId }) => ({ id: taskId,
        description: "inspect", dependencies: [], claims: [], acceptance: ["report"], agent: "reader" })) } });
  if (draft.status !== "prepared") throw new Error(draft.missing.join());
  const { ref } = draft.prepared;
  const event = { sessionId: session, objectId, source: "interactive" as const, eventId: "go", createdAt: clock, preparedRef: ref };
  return { service, launched, ledger, workflows, unregister, start: () => service.decide(ref, "start", { ...event, action: "start" }),
    drift: () => { role = "changed"; }, expire: () => { clock += 60000; },
    cancel: (owner: WorkflowLaunchService) => owner.control(owner.controlRef(session, objectId)!, "cancel", { ...event,
      action: "cancel", eventId: "stop", preparedRef: owner.controlRef(session, objectId)! }),
    recover() {
      ledger.releaseControl(runId, "first", generation);
      generation = ledger.acquireControl(runId, "next");
      return connect(generation).service;
    },
    reconcile() {
      expect(ledger.reconcileProjectDefinitionClaim(runId, generation, project, targetId, session, rootId, "fixture verified stop")).toBe(true);
      expect(ledger.claimProjectDefinition(runId, generation, project, targetId, session, rootId).claimed).toBe(true);
    },
  };
}

it("stageGateProbe snapshots the caller's ready list before mutation", () => {
  const ready = ["b"];
  const f = fixture(undefined, ready);
  ready[0] = "a";
  expect(f.start().status).toBe("started");
  expect(f.launched.map(child => child.taskId)).toEqual(["b"]);
  expect(f.ledger.attemptsForRun("run")).toHaveLength(1);
  expect(f.cancel(f.service).status).toBe("applied");
});

it("stageGateProbe unregister aborts the published stage and prevents later admission", () => {
  const f = fixture(undefined, ["a"]);
  expect(f.start().status).toBe("started");
  const child = f.launched[0]!;
  expect(child.signal.aborted).toBe(false);
  f.unregister();
  expect(child.signal.aborted).toBe(true);
  expect(child.takeTurn()).toBe(false);
  f.ledger.confirmStopped(child.attemptId, "fixture verified stop");
  expect(f.service.admit("root", "right", "b", "next", child.ownerEpoch).status).toBe("blocked");
  expect(f.launched).toHaveLength(1);
  expect(f.ledger.attemptsForRun("run")).toHaveLength(1);
});

it("only admits explicitly ready stages once, under the durable root and actual available seats", () => {
  const f = fixture();
  const a = () => f.service.admit("root", "left", "a", "first", 1);
  expect(a().status).toBe("blocked");
  expect(f.start().status).toBe("started");
  expect(f.launched).toHaveLength(0);
  expect(f.workflows.dispatch("session", "parent")).toEqual([]);
  expect(f.service.admit("root", "right", "a", "first", 1).status).toBe("blocked");
  expect(f.service.admit("root", "left", "a", "first", 2).status).toBe("blocked");
  expect(a()).toEqual({ status: "admitted", attemptId: "first" });
  const committed = f.workflows.snapshot("session");
  expect(a()).toEqual({ status: "blocked", reason: "stage attempt already admitted" });
  expect(f.workflows.snapshot("session")).toEqual(committed);
  expect(f.service.admit("root", "left", "a", "different", 1).status).toBe("blocked");
  expect(f.service.admit("root", "right", "b", "second", 1).status).toBe("blocked");
  expect(f.launched).toHaveLength(1);
  expect(f.ledger.attemptsForRun("run")).toHaveLength(1);
  f.ledger.confirmStopped("first", "fixture verified stop");
  expect(f.service.admit("root", "right", "b", "second", 1).status).toBe("admitted");
  expect(f.launched[1].signal).toBe(f.launched[0].signal);
  expect(f.cancel(f.service).status).toBe("applied");
  expect(f.launched.every(item => item.signal.aborted && !item.takeTurn())).toBe(true);
  expect(a().status).toBe("blocked");
});

it("reattaches explicitly after claim reconciliation without resetting the root turn budget or replaying a child", () => {
  const f = fixture(undefined, ["a"]);
  expect(f.start().status).toBe("started");
  expect(f.launched[0].takeTurn()).toBe(true);
  f.ledger.confirmStopped(f.launched[0].attemptId, "fixture verified stop");
  const next = f.recover();
  const admit = () => next.admit("root", "right", "b", "second", 1);
  expect(admit().status).toBe("blocked");
  f.reconcile();
  expect(admit().status).toBe("admitted");
  expect(f.launched.map(item => item.taskId)).toEqual(["a", "b"]);
  expect(f.launched[1].takeTurn()).toBe(false);
  expect(f.launched[0].takeTurn()).toBe(false);
  expect(f.cancel(next).status).toBe("applied");
  expect(f.launched[1].signal.aborted).toBe(true);
});

it.each(["drift", "expire"] as const)("blocks %s before reservation", change => {
  const f = fixture();
  expect(f.start().status).toBe("started");
  f[change]();
  expect(f.service.admit("root", "left", "a", "first", 1).status).toBe("blocked");
  expect(f.ledger.attemptsForRun("run")).toHaveLength(0);
});

it("preserves the original paused Goal without enabling a supervised request", () => {
  const f = fixture("paused");
  expect(f.start().status).toBe("started");
  expect(f.service.admit("root", "left", "a", "first", 2).status).toBe("admitted");
  expect(f.launched[0].supervision).toBe("none");
  expect(f.workflows.getState("session", "parent").goal).toMatchObject({ id: "original", turnsUsed: 27, supervisionPaused: true });
});

it.each(["active", "exhausted"] as const)("does not turn an %s Goal into a fresh execution budget", goal => {
  const f = fixture(goal);
  expect(f.start().status).toBe("blocked");
  expect(f.ledger.attemptsForRun("run")).toHaveLength(0);
});
