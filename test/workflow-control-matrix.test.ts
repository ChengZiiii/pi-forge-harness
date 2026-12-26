import { recordWorkflowInput } from "../src/forge/reconcile-wake.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";
import { approvalDigest, goalDigest, planFile, registerWorkflows, workflowVersion, type GoalState, type WorkflowState } from "../src/forge/workflows/index.js";
import type { TrustedWorkflowEvent, WorkflowControlAction, WorkflowProposal } from "../src/forge/workflows/launch-control.js";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";
import { projectWorkflowStore } from "../src/forge/workflows/workflow-ledger-store.js";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
const checks = [{ kind: "contains" as const, file: "out", text: "ok" }];
function state(object = "a", independent = false): WorkflowState {
  const goal: GoalState = { description: "verify", checks, startedAt: 1000, elapsedMinutes: 12,
    maxMinutes: 5760, turnsUsed: 27, maxTurns: 60, noProgress: 0 };
  goal.authorization = goalDigest(goal);
  const value: WorkflowState = { session: "A", object, generation: 0, rootId: `root-${object}`, targetId: object,
    ownerEpoch: 1, proposalKind: "direct", mode: "solo", paused: false, stopped: false, consumed: [], goal,
    swarm: { version: 1, runId: object, owner: "A", objective: "inspect", revision: 1, seats: 1, state: "active",
      ownedChildren: [], tasks: [{ id: "read", description: "read", dependencies: [], claims: [], acceptance: ["report"], state: "ready", attempts: [] }] } };
  if (independent) {
    const decisionId = `run-${object}`;
    value.consumed.push(decisionId);
    value.executionAuthorization = { session: "A", decisionId, digest: approvalDigest(value), version: workflowVersion(value) };
  }
  return value;
}

function fixture() {
  const project = mkdtempSync(path.join(tmpdir(), "forge-matrix-"));
  cleanups.push(() => rmSync(project, { recursive: true, force: true }));
  const file = path.join(project, "ledger.sqlite");
  const open = (name = file) => {
    const db = new ForgeLedger(name);
    cleanups.push(() => db.close());
    return db;
  };
  const db = open();
  db.createRun({ runId: "r", parentSession: "A", project });
  const generation = db.acquireControl("r", "first");
  let time = 120_000;
  const now = () => time;
  function attach(ledger = db, owner = generation, session = "A", run = "r") {
    const workflows = registerWorkflows({ on() {} } as unknown as ExtensionAPI, { now, verifySnapshot: () => true, verifyDecision: () => true });
    workflows.attach(ledger, run, owner, session);
    const store = projectWorkflowStore(ledger, run, () => owner, project);
    const service = new WorkflowLaunchService({ workflows, ledger, now, runId: () => run, ownerGeneration: () => owner,
      currentSession: () => session, projectForSession: () => project, projectStore: () => store,
      isTrustedContext: () => true, createContext: () => ({ cwd: project }) as ExtensionContext,
      isRoleAvailable: () => true, verifyBasis: basis => ({ valid: true, approved: false,
        digest: basis.kind === "session" ? basis.summaryDigest : basis.digest }) });
    const read = (object = "a") => workflows.getState(session, object);
    let serial = 0;
    function control(action: Exclude<WorkflowControlAction, "attach_goal" | "resume_goal">, source = "interactive") {
      const ref = service.controlRef(session, "a")!;
      expect(ref).toBeTruthy();
      return service.control(ref, action, { eventId: `event-${++serial}`, sessionId: session, objectId: "a", action,
        createdAt: now(), source: source as TrustedWorkflowEvent["source"], preparedRef: ref });
    }
    return { workflows, service, store, read, control };
  }
  return { ...attach(), attach, project, db, open, generation, advance: (minutes: number) => { time += minutes * 60_000; } };
}

it.each([true, false])("4.1 separates supervision and planning from independent dispatch (%s)", independent => {
  const { workflows, control, service } = fixture();
  workflows.bind(state("a", independent));
  expect(control("pause_supervision").status).toBe("applied");
  const paused = workflows.getState("A", "a");
  expect(control("resume_supervision").status).toBe("blocked");
  expect(workflows.getState("A", "a")).toEqual(paused);
  expect(workflows.executionAuthorized("A", "a")).toBe(independent);
  expect(control("pause_dispatch").status).toBe("applied");
  workflows.setMode("A", "plan", "a");
  expect(control("resume_dispatch").status).toBe("applied");
  expect(workflows.dispatch("A", "a")).toEqual([]);
  workflows.setMode("A", "normal");
  expect(service.inspect("A", "a").reasons).toContain(independent ? "supervision paused; independent execution remains authorized" : "supervision paused");
  expect(workflows.dispatch("A", "a").map(t => t.id)).toEqual(independent ? ["read"] : []);
});

it("4.1 keeps exhausted budgets, no progress and child uncertainty after releasing a single pause", () => {
  const { workflows, control, service } = fixture();
  const value = state();
  Object.assign(value.goal!, { turnsUsed: 60, elapsedMinutes: 5760, noProgress: 2 });
  value.swarm!.ownedChildren.push("child");
  workflows.bind(value);
  const reasons = ["turn budget exhausted", "time budget exhausted", "no-progress limit reached", "owned child execution is not yet confirmed stopped"];
  expect(control("pause_dispatch").status).toBe("applied");
  expect(service.inspect("A", "a").reasons).toEqual(expect.arrayContaining([...reasons, "dispatch paused"]));
  expect(control("resume_dispatch").status).toBe("applied");
  expect(service.inspect("A", "a").reasons).toEqual(expect.arrayContaining(reasons));
  expect(workflows.dispatch("A", "a")).toEqual([]);
});

it.each(["pause_dispatch", "cancel", "revoke"] as const)("4.3 %s fences the next candidate without disturbing another root or releasing a live writer", action => {
  const { workflows, control, db, generation, project, read } = fixture();
  for (const id of ["a", "b"]) workflows.bind(state(id, true));
  expect(workflows.dispatch("A", "a")).toHaveLength(1);
  const reserve = (dispatchId: string) => db.reserve({ runId: "r", taskId: dispatchId, attempt: 1, dispatchId, generation }, [{ path: project, mode: "write" }]);
  reserve("inflight");
  db.bind("inflight", generation, "child");
  db.start("inflight", generation);
  if (action === "revoke") {
    const before = read();
    delete before.executionAuthorization;
    workflows.replace(before, before.generation);
  } else expect(control(action).status).toBe("applied");
  expect(workflows.dispatch("A", "a")).toEqual([]);
  expect(db.recordResult("inflight", generation, "child", "receipt", "late")).toBe(true);
  expect(db.recordResult("inflight", generation, "child", "receipt", "late")).toBe(false);
  expect(() => reserve("writer")).toThrow(/conflict/);
  expect(workflows.dispatch("A", "b")).toHaveLength(1);
  db.confirmStopped("inflight", "verified child and descendants stopped");
  db.accept("inflight", generation, ["verified output"]);
  reserve("writer");
  expect(read().stopped).toBe(action === "cancel");
  expect(workflows.dispatch("A", "a")).toEqual([]);
});

it.each(["attach_goal", "resume_goal"] as const)("refuses unverified %s before recording or consuming the decision", action => {
  const { workflows, db, read } = fixture();
  const initial = state();
  if (action === "attach_goal") delete initial.goal;
  else { initial.goal!.id = "original"; initial.goal!.supervisionPaused = true; }
  workflows.bind(initial);
  const before = read();
  const goal = { id: action === "resume_goal" ? "original" : "new", description: "verify", checks,
    maxMinutes: 5760, maxTurns: 60 };
  expect(() => workflows.decide({ session: "A", object: "a", id: `blocked-${action}`, generation: before.generation,
    digest: workflows.decisionDigest("A", "a"), action, source: "trusted-ui", goal })).toThrow(/pending verification/);
  expect(read()).toEqual(before);
  expect(db.getDecision(`blocked-${action}`)).toBeUndefined();
});

it.each([undefined, 5760])("4.4 applies the attach budget %s before switching heads at the exact limit", maxMinutes => {
  const { workflows, advance, read } = fixture();
  const first = state();
  first.goal = { description: "verify", checks, startedAt: 1000, maxMinutes: maxMinutes ?? 4320,
    elapsedMinutes: 0, turnsUsed: 0, maxTurns: 60, noProgress: 0 };
  first.goal.authorization = goalDigest(first.goal);
  workflows.bind(first); // trusted recovered historical snapshot; not a new attach decision
  const second = state("b");
  second.goal!.startedAt = 180_000;
  second.goal!.authorization = goalDigest(second.goal!);
  workflows.bind(second);
  const limit = maxMinutes ?? 4320;
  const approved = read();
  expect(approved.goal).toMatchObject({ maxMinutes: limit, elapsedMinutes: 0, turnsUsed: 0 });
  expect(approved.goal?.authorization).toBe(goalDigest(approved.goal!));
  expect(approved.executionAuthorization).toBeUndefined();
  expect(approved.goal?.activeSince).toBeUndefined();
  expect(workflows.goalDecision("A").object).toBe("a");
  expect(read("b").goal?.activeSince).toBeUndefined();
  advance(limit);
  expect(read()).toEqual(approved);
  expect(workflows.goalDecision("A").object).toBe("a");
  expect(workflows.dispatch("A", "a")).toEqual([]);
  workflows.replace({ ...approved, goal: { ...approved.goal!, elapsedMinutes: limit } }, approved.generation);
  expect(workflows.goalDecision("A")).toMatchObject({ object: "b", queue: [{ object: "a", reason: "budget-time" }, { object: "b" }] });
  expect(workflows.dispatch("A", "a")).toEqual([]);
  const before = read();
  workflows.replace({ ...before, paused: true }, before.generation);
  expect(read().goal).toMatchObject({ elapsedMinutes: limit, turnsUsed: 0 });
  expect(read("b").goal?.activeSince).toBeUndefined();
  advance(5);
  expect(read("b").goal).toMatchObject({ elapsedMinutes: 12, turnsUsed: 27 });
  expect(read("b").goal?.activeSince).toBeUndefined();
  expect(read().goal?.elapsedMinutes).toBe(limit);
});

it("4.4/4.10 restores 27/60 only in the original session, preserving an unverified legacy clock without charging offline time", () => {
  const f = fixture();
  const legacy = state();
  Object.assign(legacy.goal!, { activeSince: 120_000, lastTurnId: "old-turn", continuationEvents: ["uncertain"],
    completionEvidence: [{ pass: false, evidence: "missing output" }] });
  f.db.workflowBind("r", f.generation, "A", "a", JSON.stringify(legacy));
  expect(() => f.workflows.handoff("A", "a", "B")).toThrow(/original session/);
  f.db.createRun({ runId: "other", parentSession: "B", project: f.project });
  const other = f.attach(f.db, f.db.acquireControl("other", "other-owner"), "B", "other");
  expect(other.workflows.goalDecision("B").reason).toBe("no-goal");
  expect(other.workflows.snapshot("B")).toEqual([]);
  f.advance(8);
  const reopened = f.open();
  const owner = reopened.recoverControl("r", "first", f.generation, "second", "previous controller stopped");
  for (let i = 0; i < 2; i++) {
    const restored = f.attach(reopened, owner);
    expect(restored.service.inspect("A", "a").supervision).toBe("blocked");
    expect(restored.read().goal).toMatchObject(legacy.goal!);
    expect(restored.workflows.dispatch("A", "a")).toEqual([]);
    expect(restored.read().ownerEpoch).toBe(1);
  }
  const restored = f.attach(reopened, owner);
  expect(restored.control("pause_dispatch").status).toBe("applied");
  f.advance(20);
  expect(f.attach(reopened, owner).read().goal).toMatchObject({ turnsUsed: 27, elapsedMinutes: 12,
    lastTurnId: "old-turn", continuationEvents: ["uncertain"], completionEvidence: legacy.goal!.completionEvidence });
  expect(reopened.attemptsForRun("r")).toEqual([]);
  expect(reopened.attemptsForRun("other")).toEqual([]);
});

it.each(["pending", "released", "claimed", "settled"] as const)("4.5 recovers %s wake and isolated pre-recovery snapshot without duplicate claims", phase => {
  const f = fixture();
  const draft = state();
  delete draft.goal;
  delete draft.swarm;
  draft.plan = planFile.renderPlan({ goal: "inspect", context: "local", approach: "read", tasks: ["read"], risks: "none", acceptance: ["report"] }, "2026-01-01");
  f.workflows.bind(draft);
  expect(f.db.queueWake("r", f.generation, "wake")).toBe(true);
  if (phase !== "pending") expect(f.db.claimWake("r", f.generation, "wake")).toBe(true);
  if (phase === "released") expect(f.db.releaseWake("r", f.generation, "wake")).toBe(true);
  if (phase === "settled") expect(f.db.settleWake("r", f.generation, "wake")).toBe(true);
  const backup = path.join(f.project, "snapshot.sqlite");
  const previous = f.db.getWake("r", "wake");
  expect(f.db.backupTo(backup, { confirmStopped: true }).integrity).toBe("ok");
  const reopened = f.open();
  const owner = reopened.recoverControl("r", "first", f.generation, "second", "previous controller stopped");
  const restored = f.attach(reopened, owner);
  expect(restored.workflows.dispatch("A", "a")).toEqual([]);
  expect(reopened.attemptsForRun("r")).toEqual([]);
  const retryable = phase === "pending" || phase === "released";
  expect(reopened.claimWake("r", owner, "wake")).toBe(retryable);
  expect(reopened.claimWake("r", owner, "wake")).toBe(false);
  if (retryable) expect(reopened.settleWake("r", owner, "wake")).toBe(true);
  if (phase === "claimed") {
    expect(reopened.claimedWakes("r")).toEqual(["wake"]);
    f.advance(5761);
    f.attach(reopened, owner);
    expect(reopened.getWake("r", "wake")).toEqual(previous);
    expect(reopened.claimWake("r", owner, "wake")).toBe(false);
  }
  const rollback = f.open(backup);
  expect(rollback.getWake("r", "wake")).toEqual(previous);
  expect(rollback.attemptsForRun("r")).toEqual([]);
});

it("4.7 requires rebinding a saved session agreement before another session can prepare it", () => {
  const f = fixture();
  const basis = { kind: "session" as const, sessionId: "A", messageId: "message-a", summaryDigest: "a".repeat(64) };
  const proposal: WorkflowProposal = { kind: "direct", mode: "solo", objective: "inspect", seats: 1, supervision: "none",
    tasks: [{ id: "read", description: "read", acceptance: ["report"], dependencies: [], claims: [], agent: "reader" }] };
  expect(f.service.saveProjectDefinition(f.project, "template", undefined, basis, proposal).dispatched).toBe(false);
  f.db.createRun({ runId: "other", parentSession: "B", project: f.project });
  const other = f.attach(f.db, f.db.acquireControl("other", "other-owner"), "B", "other");
  const saved = other.store.get("template") as { basis: unknown; proposal: unknown };
  expect(saved.basis).toEqual(basis);
  const input = { session: "B", objectId: "copy", targetId: "copy", basis: saved.basis, proposal: saved.proposal };
  expect(other.service.prepare(input)).toMatchObject({ status: "blocked", missing: ["session basis belongs to another session"] });
  const rebound = { ...basis, sessionId: "B", messageId: "message-b", summaryDigest: "b".repeat(64) };
  expect(other.service.prepare({ ...input, basis: rebound })).toMatchObject({ status: "prepared", prepared: { basis: rebound } });
  expect(other.workflows.snapshot("B")).toEqual([]);
  for (const run of ["r", "other"]) expect(f.db.attemptsForRun(run)).toEqual([]);
});

it.each(["pause_dispatch", "resume_dispatch", "pause_supervision", "resume_supervision", "cancel"] as const)("4.10 refuses worker-originated %s even with a current control reference", action => {
  const f = fixture();
  f.workflows.bind(state("a", true));
  const before = f.read();
  expect(f.control(action, "worker")).toMatchObject({ status: "blocked", reasons: [expect.stringContaining("interactive or RPC")] });
  expect(f.read()).toEqual(before);
  expect(f.db.attemptsForRun("r")).toEqual([]);
});

it("4.5 does not overwrite or dispatch an unreadable historical object", () => {
  const f = fixture();
  const broken = '{"session":"A",';
  f.db.workflowBind("r", f.generation, "A", "legacy", broken);
  const restored = f.attach();
  expect(() => restored.workflows.dispatch("A", "legacy")).toThrow();
  expect(() => restored.service.controlRef("A", "legacy")).toThrow();
  expect(f.db.workflowSnapshot("r", f.generation, "A")).toEqual([broken]);
  expect(f.db.attemptsForRun("r")).toEqual([]);
});

it.each([
  ["newline", "/workflow\n先等等，范围变了"],
  ["tab", "/goal\t先等等"],
  ["case", "/Workflow 先等等"],
  ["leading space", " /workflow 先等等"],
])("4.2 command lookalike (%s) yields supervision without stopping independent dispatch", (_, text) => {
  const { workflows, read } = fixture();
  workflows.bind(state("a", true));
  const before = read();
  for (const query of ["/workflow inspect a", "当前进度？", "workflow status"]) {
    recordWorkflowInput(workflows, "A", { source: "rpc", text: query });
    expect(read()).toEqual(before);
  }
  recordWorkflowInput(workflows, "A", { source: "rpc", text });
  expect(read()).toMatchObject({ userIntervened: true, paused: false, goal: { supervisionPaused: true } });
  expect(workflows.dispatch("A", "a").map(task => task.id)).toEqual(["read"]);
});

it.each(["interactive", "rpc"])("4.2 live interruption from %s separates approval and independent dispatch", source => {
  const { workflows, service, read, advance, control } = fixture();
  workflows.bind(state("a", true));
  const pending = state("pending");
  pending.plan = planFile.renderPlan({ goal: "inspect", context: "local", approach: "read", tasks: ["read"], risks: "none", acceptance: ["report"] }, "2026-01-01");
  workflows.bind(pending);
  const before = workflows.snapshot("A");
  for (const text of ["/workflow inspect a", "当前进度？", "status"]) recordWorkflowInput(workflows, "A", { source, text });
  recordWorkflowInput(workflows, "A", { source: "extension", text: "interrupt" });
  expect(workflows.snapshot("A")).toEqual(before);
  recordWorkflowInput(workflows, "A", { source, text: "wait, scope changed" });
  expect(read()).toMatchObject({ userIntervened: true, paused: false, goal: { supervisionPaused: true, turnsUsed: 27 } });
  expect(workflows.executionAuthorized("A", "a")).toBe(true);
  expect(service.inspect("A", "pending").reasons).toEqual(expect.arrayContaining([
    "Plan approval required", "user intervention; automatic follow-up paused",
  ]));
  const generation = read().generation;
  recordWorkflowInput(workflows, "A", { source, text: "hello" });
  expect(read().generation).toBe(generation);
  advance(30);
  const interrupted = read();
  expect(interrupted.goal?.activeSince).toBeUndefined();
  expect(interrupted.goal?.elapsedMinutes).toBe(12);
  expect(control("resume_supervision").status).toBe("blocked");
  expect(read()).toEqual(interrupted);
  expect(workflows.dispatch("A", "a").map(task => task.id)).toEqual(["read"]);
});
