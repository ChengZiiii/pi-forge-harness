import { workflowBackend } from "../src/forge/workflows/workflow-backend.js";
import path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { approvalDigest, goalDigest, planFile, workflowVersion, type WorkflowState } from "../src/forge/workflows/index.js";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";
import { projectWorkflowStore } from "../src/forge/workflows/workflow-ledger-store.js";
import type { WorkflowBasis, WorkflowProposal } from "../src/forge/workflows/launch-control.js";
import { fixture, launchFixture, proposal, sessionBasis, trustedEvent } from "./workflow-admission-fixture.js";

function readyTask() {
  return {
    id: "task-1",
    description: "Inspect the isolated fixture",
    dependencies: [],
    claims: [],
    acceptance: ["fixture inspected"],
    state: "ready" as const,
    attempts: [],
  };
}

function emptyState(session: string, object: string): WorkflowState {
  return { session, object, generation: 0, revision: 0, mode: "solo", paused: false, stopped: false, consumed: [] };
}

function planState(session: string, object = "workflow-a"): WorkflowState {
  const swarm = {
    version: 1 as const,
    runId: object,
    owner: session,
    objective: "Inspect a fixture",
    revision: 1,
    seats: 1,
    state: "active" as const,
    ownedChildren: [] as string[],
    tasks: [readyTask()],
  };
  return {
    session,
    object,
    generation: 0,
    plan: planFile.renderPlan({
      goal: "Inspect a fixture",
      context: "A local test fixture",
      approach: "Read the fixture and report",
      tasks: ["Inspect task-1"],
      risks: "None",
      acceptance: ["fixture inspected"],
    }, "2026-01-01"),
    mode: "swarm",
    paused: false,
    stopped: false,
    swarm,
    consumed: [],
  };
}

describe("workflow launch compatibility boundary", () => {
  it("keeps draft and approve-only decisions non-executable; a matching run only returns candidates", () => {
    const f = fixture();
    f.workflows.bind(planState(f.session));
    expect(f.workflows.dispatch(f.session, "workflow-a")).toEqual([]);

    const draft = f.workflows.getState(f.session, "workflow-a");
    f.workflows.decide({
      id: "trusted-approve-only",
      session: f.session,
      object: draft.object,
      generation: draft.generation,
      digest: f.workflows.decisionDigest(f.session, draft.object),
      action: "approve",
      source: "fixture-user-confirmation",
    });
    expect(f.workflows.dispatch(f.session, "workflow-a")).toEqual([]);
    expect(f.ledger.getDecision("trusted-approve-only")).toMatchObject({ consumed: 1, action: "approve" });
    expect(() => f.workflows.decide({
      id: "trusted-approve-only",
      session: f.session,
      object: draft.object,
      generation: draft.generation,
      digest: draft.plan ? f.workflows.decisionDigest(f.session, draft.object) : "stale",
      action: "approve",
    })).toThrow(/stale or mismatched decision/);

    const approved = f.workflows.getState(f.session, "workflow-a");
    f.workflows.decide({
      id: "trusted-explicit-run",
      session: f.session,
      object: approved.object,
      generation: approved.generation,
      digest: f.workflows.decisionDigest(f.session, approved.object),
      action: "run",
      source: "fixture-user-confirmation",
    });
    expect(f.workflows.dispatch(f.session, "workflow-a").map(task => task.id)).toEqual(["task-1"]);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
    expect(f.ledger.getDecision("trusted-explicit-run")).toMatchObject({ consumed: 1, action: "run" });
  });

  it("rejects expired and stale proposals without consuming decisions or creating dispatches", () => {
    let now = 1_000;
    const f = fixture({ now: () => now });
    f.workflows.bind(planState(f.session));
    const before = f.workflows.getState(f.session, "workflow-a");
    const digest = f.workflows.decisionDigest(f.session, before.object);

    expect(() => f.workflows.decide({
      id: "trusted-expired",
      session: f.session,
      object: before.object,
      generation: before.generation,
      digest,
      action: "approve_run",
      expiresAt: now,
    })).toThrow(/expired/);
    expect(f.ledger.getDecision("trusted-expired")).toBeUndefined();
    expect(f.workflows.getState(f.session, before.object)).toEqual(before);

    const changed = structuredClone(before);
    changed.swarm!.tasks[0]!.description = "Changed after preview";
    f.workflows.replace(changed, changed.generation);
    expect(() => f.workflows.decide({
      id: "trusted-stale-preview",
      session: f.session,
      object: before.object,
      generation: before.generation,
      digest,
      action: "approve_run",
      expiresAt: now + 10_000,
    })).toThrow(/stale or mismatched decision/);
    now += 1;
    expect(f.ledger.getDecision("trusted-stale-preview")).toBeUndefined();
    expect(f.workflows.dispatch(f.session, before.object)).toEqual([]);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("uses the durable decision row as a one-time compare-and-set across readers", () => {
    const f = fixture();
    f.workflows.bind(planState(f.session));
    const identity = f.ledger.workflowIdentity(f.runId, f.session, "workflow-a");
    expect(identity?.workflow_id).toBeTruthy();
    const input = {
      decisionId: "trusted-cas",
      workflowId: identity!.workflow_id,
      action: "approve_run",
      scope: "workflow-a",
      digest: f.workflows.decisionDigest(f.session, "workflow-a"),
      shownVersion: f.workflows.version(f.session, "workflow-a"),
      session: f.session,
      source: "fixture-user-confirmation",
      expiresAt: Date.now() + 10_000,
    };
    expect(f.ledger.recordDecision(f.runId, f.ownerGeneration, input)).toMatchObject({ created: true });
    expect(f.ledger.recordDecision(f.runId, f.ownerGeneration, input)).toMatchObject({ created: false });
    expect(() => f.ledger.recordDecision(f.runId, f.ownerGeneration, { ...input, digest: "different" })).toThrow(/collision/);

    const expected = {
      workflowId: input.workflowId,
      action: input.action,
      digest: input.digest,
      shownVersion: input.shownVersion,
      session: input.session,
    };
    const consumers = [
      f.ledger.consumeDecision(f.runId, f.ownerGeneration, input.decisionId, expected),
      f.ledger.consumeDecision(f.runId, f.ownerGeneration, input.decisionId, expected),
    ];
    expect(consumers.filter(Boolean)).toHaveLength(1);
    expect(f.ledger.getDecision(input.decisionId)).toMatchObject({ consumed: 1 });
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("does not charge ordinary Pi events to an unbound Goal on the unified host", () => {
    const f = fixture({ now: () => 1000 });
    launchFixture(f);
    const state = planState(f.session);
    delete state.plan;
    const goal = { description: "Unbound", checks: [{ kind: "contains" as const, file: "proof.txt", text: "verified" }],
      maxMinutes: 4320, elapsedMinutes: 0, maxTurns: 60, turnsUsed: 27, noProgress: 1, startedAt: 1000 };
    state.goal = { ...goal, authorization: goalDigest(goal) };
    f.workflows.bind(state);
    const before = f.workflows.getState(f.session, state.object);
    const ctx = { sessionManager: { getSessionId: () => f.session } };
    for (const messageEntryId of ["ordinary-a", "ordinary-b"]) {
      f.handlers.get("turn_end")!({ messageEntryId }, ctx);
      f.handlers.get("agent_settled")!({ aborted: messageEntryId === "ordinary-b" }, ctx);
    }
    expect(f.workflows.getState(f.session, state.object)).toEqual(before);
    const next = emptyState(f.session, "next-goal");
    const later = { ...goal, startedAt: 1001, turnsUsed: 3 };
    next.goal = { ...later, authorization: goalDigest(later) };
    f.workflows.bind(next);
    expect(f.workflows.goalDecision(f.session).object).toBe(state.object);
    f.workflows.replace({ ...before, paused: true }, before.generation);
    expect(f.workflows.goalDecision(f.session).object).toBe(next.object);
    const switched = f.workflows.snapshot(f.session);
    for (const aborted of [false, false, true]) {
      f.handlers.get("turn_end")!({ messageEntryId: "late-a" }, ctx);
      f.handlers.get("agent_settled")!({ aborted }, ctx);
    }
    expect(f.workflows.snapshot(f.session)).toEqual(switched);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("preserves the original Goal budget across execution pause and resume, and stop stays terminal", () => {
    let now = 1_000;
    const f = fixture({ now: () => now });
    const state = planState(f.session);
    const goal = {
      description: "Keep the existing target",
      checks: [{ kind: "contains" as const, file: "proof.txt", text: "verified" }],
      maxMinutes: 5_760,
      elapsedMinutes: 12,
      maxTurns: 60,
      turnsUsed: 27,
      noProgress: 0,
      startedAt: 1_000,
    };
    state.goal = { ...goal, authorization: goalDigest(goal) };
    state.plan = undefined;
    state.executionAuthorization = { decisionId: "ordinary", digest: "digest", version: "version", session: f.session, authorizedAt: now };
    state.consumed.push("ordinary");
    f.workflows.bind(state);
    expect(f.workflows.dispatch(f.session, state.object)).toHaveLength(1);
    now += 60_000;

    const pause = f.workflows.getState(f.session, state.object);
    f.workflows.decide({
      id: "trusted-pause",
      session: f.session,
      object: state.object,
      generation: pause.generation,
      digest: f.workflows.decisionDigest(f.session, state.object),
      action: "pause",
    });
    expect(f.workflows.dispatch(f.session, state.object)).toEqual([]);
    expect(f.workflows.getState(f.session, state.object).goal).toMatchObject({ turnsUsed: 27, maxTurns: 60, elapsedMinutes: 12, maxMinutes: 5_760 });

    const paused = f.workflows.getState(f.session, state.object);
    f.workflows.decide({
      id: "trusted-resume",
      session: f.session,
      object: state.object,
      generation: paused.generation,
      digest: f.workflows.decisionDigest(f.session, state.object),
      action: "resume",
    });
    expect(f.workflows.dispatch(f.session, state.object)).toHaveLength(1);

    const resumed = f.workflows.getState(f.session, state.object);
    f.workflows.decide({
      id: "trusted-stop",
      session: f.session,
      object: state.object,
      generation: resumed.generation,
      digest: f.workflows.decisionDigest(f.session, state.object),
      action: "stop",
    });
    const stopped = f.workflows.getState(f.session, state.object);
    f.workflows.decide({
      id: "trusted-resume-after-stop",
      session: f.session,
      object: state.object,
      generation: stopped.generation,
      digest: f.workflows.decisionDigest(f.session, state.object),
      action: "resume",
    });
    expect(f.workflows.getState(f.session, state.object).stopped).toBe(true);
    expect(f.workflows.dispatch(f.session, state.object)).toEqual([]);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("does not expose attached state to a different session and deduplicates repeated progress IDs", () => {
    const f = fixture();
    const state = planState(f.session);
    const goal = {
      description: "Track only this session",
      checks: [{ kind: "contains" as const, file: "proof.txt", text: "verified" }],
      maxMinutes: 4_320,
      elapsedMinutes: 0,
      maxTurns: 10,
      turnsUsed: 0,
      noProgress: 0,
      startedAt: 1_000,
    };
    state.goal = { ...goal, authorization: goalDigest(goal) };
    state.plan = undefined;
    f.workflows.bind(state);

    expect(f.workflows.snapshot("session-b")).toEqual([]);
    expect(f.workflows.recordProgress(f.session, state.object, "receipt-1", { continuation: true })).toBe(true);
    expect(f.workflows.recordProgress(f.session, state.object, "receipt-1", { continuation: true })).toBe(false);
    expect(f.workflows.snapshot("session-b")).toEqual([]);
    expect(f.workflows.getState(f.session, state.object).goal?.progressEventIds).toEqual(["receipt-1"]);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });
});

describe("WorkflowLaunchService contract", () => {
  function input(f: ReturnType<typeof fixture>, overrides: Partial<{ session: string; rootId: string; objectId: string; targetId: string; basis: WorkflowBasis; proposal: WorkflowProposal }> = {}) {
    return {
      session: f.session, objectId: "launch-object", targetId: "definition-a",
      basis: sessionBasis(f.session), proposal: proposal(), ...overrides,
    };
  }

  it("registers the launch service and preparation is side-effect free", () => {
    const f = fixture();
    const service = launchFixture(f);
    expect(f.workflows.getLaunchService()).toBe(service);
    const before = f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session);
    const prepared = service.prepare(input(f));
    expect(prepared.status).toBe("prepared");
    if (prepared.status !== "prepared") throw new Error("expected prepared workflow");
    expect(f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session)).toEqual(before);
    expect(f.workflows.snapshot(f.session)).toEqual([]);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
    expect(f.ledger.getDecision(`launch-${prepared.prepared.ref}`)).toBeUndefined();
  });

  it("accepts each supported source kind for preparation without starting execution", () => {
    const f = fixture();
    const service = launchFixture(f);
    const plan = { ...planState(f.session, "plan-source"), revision: 0 };
    f.workflows.bind(plan);
    const bases: Array<{ basis: WorkflowBasis; objectId: string }> = [
      { basis: { kind: "plan", objectId: "plan-source", revision: 0, digest: f.workflows.decisionDigest(f.session, "plan-source") }, objectId: "plan-source" },
      { basis: { kind: "openspec", project: f.directory, changeId: "change-a", revision: "r1", digest: "c".repeat(64), approvalRef: "approved-change" }, objectId: "source-openspec" },
      { basis: { kind: "file", project: f.directory, path: "docs/brief.md", digest: "d".repeat(64), approvalRef: "approved-file" }, objectId: "source-file" },
      { basis: sessionBasis(f.session, "message-source"), objectId: "source-session" },
    ];
    for (const { basis, objectId } of bases) {
      const result = service.prepare(input(f, { objectId, targetId: `target-${objectId}`, basis }));
      expect(result.status, basis.kind).toBe("prepared");
    }
    expect(f.workflows.snapshot(f.session)).toMatchObject([{ object: "plan-source", generation: 0 }]);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("rechecks approval for each source kind before a start decision and preserves zero side effects", () => {
    for (const kind of ["openspec", "file", "session", "plan"] as const) {
      const f = fixture();
      let approved = true;
      let admissionCalls = 0;
      const service = launchFixture(f, { sourceApproved: () => approved, admission: () => { admissionCalls++; return { admitted: 1, blocked: [] }; } });
      if (kind === "plan") {
        const sourcePlan = planState(f.session, "plan-source");
        sourcePlan.revision = 0;
        f.workflows.bind(sourcePlan);
      }
      const basis: WorkflowBasis = kind === "openspec"
        ? { kind, project: f.directory, changeId: "change-a", revision: "r1", digest: "c".repeat(64), approvalRef: "approval-a" }
        : kind === "file"
          ? { kind, project: f.directory, path: "docs/brief.md", digest: "d".repeat(64), approvalRef: "approval-b" }
          : kind === "session"
            ? sessionBasis(f.session, "message-source")
            : { kind, objectId: "plan-source", revision: 0, digest: f.workflows.decisionDigest(f.session, "plan-source") };
      const objectId = kind === "plan" ? "plan-source" : `approval-${kind}`;
      const result = service.prepare(input(f, { objectId, targetId: `target-${kind}`, basis }));
      expect(result.status, kind).toBe("prepared");
      if (result.status !== "prepared") continue;
      approved = false;
      if (kind !== "plan") f.workflows.bind(emptyState(f.session, result.prepared.objectId));
      const before = f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session);
      const outcome = service.decide(result.prepared.ref, "start", trustedEvent(result.prepared, Date.now(), { eventId: `event-unapproved-${kind}` }));
      expect(outcome, kind).toMatchObject({ status: "blocked", missing: ["source approval is not independently verified"] });
      expect(admissionCalls, kind).toBe(0);
      expect(f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session), kind).toEqual(before);
      expect(f.ledger.getDecision(`launch-event-unapproved-${kind}`), kind).toBeUndefined();
      expect(f.ledger.attemptsForRun(f.runId), kind).toEqual([]);
    }
  });

  function reserveFirst(f: ReturnType<typeof fixture>, request: {
    session: string; objectId: string; rootId: string; ownerEpoch: number; decisionId: string;
  }) {
    const state = f.workflows.getState(f.session, request.objectId);
    const next = structuredClone(state);
    next.generation++;
    const task = next.swarm!.tasks[0]!;
    task.state = "reserved";
    task.attempts.push({ number: 1, callId: "attempt-first", status: "reserved", agent: "fixture-reader" });
    f.ledger.admit(f.runId, f.ownerGeneration, {
      ...request, taskId: JSON.stringify([request.objectId, task.id]), workflowTaskId: task.id,
      taskDefinition: "fixture", attemptId: "attempt-first", attempt: 1, role: "fixture-reader", roleDigest: "fixture",
      expectedWorkflowState: JSON.stringify(state), nextWorkflowState: JSON.stringify(next),
      claims: [{ path: path.join(f.directory, "marker"), mode: "write" }], definitionDigest: "fixture", requestId: "attempt-first",
    });
    expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(1);
  }

  it("pins two Plan mappings, rejects duplicate links, partial approval and drift, ignores ticks", () => {
    const f = fixture();
    const service = launchFixture(f, { admission: request => { reserveFirst(f, request); return { admitted: 1, blocked: [] }; } });
    const plans = ["A", "B"].map(object => {
      f.workflows.bind({ ...emptyState(f.session, object), plan: planState(f.session).plan });
      return { kind: "plan" as const, objectId: object, revision: 0, digest: f.workflows.decisionDigest(f.session, object), links: [{ task: "task-1", entry: 1 }] };
    });
    const approve = (object: string) => f.workflows.decide({ id: `trusted-approve-${object}`, session: f.session, object, generation: 0,
      digest: f.workflows.decisionDigest(f.session, object), action: "approve", source: "fixture-user-confirmation" });
    approve("A"); plans[0]!.revision = 1;
    const prepare = () => service.prepare(input(f, { proposal: proposal({ mode: "swarm", plans, adaptive: true, tentative: ["review"] }) }));
    plans.push(plans[0]!);
    expect(prepare).toThrow(/duplicate/);
    plans.pop();
    const prep = prepare();
    if (prep.status !== "prepared") throw Error(JSON.stringify(prep));
    expect(prep.warnings.join(" ")).toContain("Plan B is not approved");
    const ref = prep.prepared.ref;
    expect(service.decide(ref, "start", trustedEvent(prep.prepared)).status).toBe("blocked");
    expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(0);
    approve("B");
    f.workflows.tick(f.session, "A", 1);
    expect(service.decide(ref, "start", trustedEvent(prep.prepared)).status).toBe("blocked");
    plans[1]!.revision = 1;
    const again = prepare();
    if (again.status !== "prepared") throw Error(JSON.stringify(again));
    const event = trustedEvent(again.prepared, Date.now(), { eventId: "combined" });
    const result = service.decide(again.prepared.ref, "start", event);
    expect(result).toMatchObject({ status: "started" });
    expect(service.decide(again.prepared.ref, "start", event)).toEqual(result);
    const run = f.workflows.getState(f.session, again.prepared.objectId);
    const task = run.swarm!.tasks[0]!, id = task.attempts[0]!.callId;
    f.ledger.bind(id, f.ownerGeneration, id); f.ledger.start(id, f.ownerGeneration);
    f.ledger.recordResult(id, f.ownerGeneration, id, id, "worker result");
    f.ledger.confirmStopped(id);
    expect(f.workflows.settleMapped(f.session, run.object)).toHaveLength(2);
    const evidence = ["shared check inspected"];
    f.ledger.accept(id, f.ownerGeneration, evidence);
    task.state = "accepted"; Object.assign(task.attempts[0]!, { status: "reported", evidence });
    f.workflows.replace(run, run.generation);
    const changed = f.workflows.getState(f.session, "B");
    changed.revision!++;
    f.workflows.replace(changed, changed.generation);
    for (let replay = 0; replay < 2; replay++) {
      expect(f.workflows.settleMapped(f.session, run.object)).toEqual(["B/1: source revision changed"]);
      expect(f.workflows.getState(f.session, "A").taskEvidence).toHaveLength(1);
      expect(f.workflows.getState(f.session, "B").taskEvidence).toBeUndefined();
      expect(f.workflows.getState(f.session, "A").planCompletion).toBeUndefined();
    }
    expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(1);
  });

  it("checks only the adjusted task's Plan plus shared authority", () => {
    const f = fixture();
    const service = launchFixture(f, { admission: request => { reserveFirst(f, request); return { admitted: 1, eligible: 1, blocked: [] }; } });
    const plans = ["A", "B"].map(object => {
      f.workflows.bind({ ...emptyState(f.session, object), plan: planState(f.session).plan });
      const digest = f.workflows.decisionDigest(f.session, object);
      f.workflows.decide({ id: `trusted-approve-${object}`, session: f.session, object, generation: 0, digest, action: "approve", source: "fixture-user-confirmation" });
      return { kind: "plan" as const, objectId: object, revision: 1, digest, links: [{ task: object, entry: 1 }] };
    });
    const task = (id: string) => ({ ...proposal().tasks[0]!, id });
    const prep = service.prepare(input(f, { proposal: proposal({ mode: "swarm", seats: 2, adaptive: true, plans, tasks: [task("first"), task("A"), task("B")] }) }));
    if (prep.status !== "prepared") throw Error(JSON.stringify(prep));
    expect(service.decide(prep.prepared.ref, "start", trustedEvent(prep.prepared))).toMatchObject({status: "started"});
    const changed = f.workflows.getState(f.session, "A");
    changed.revision!++;
    f.workflows.replace(changed, changed.generation);
    const object = prep.prepared.objectId;
    const update = (id: string, dependencies: string[] = []) => service.updateArrangement(f.session, object, {
      generation: f.workflows.getState(f.session, object).generation, tasks: [{ ...task(id), dependencies, description: "inspect again" }], reason: "adjust",
    });
    expect(f.workflows.dispatch(f.session, object).map(t => t.id)).toEqual(["B"]);
    expect(update("B").swarm!.tasks.at(-1)?.description).toBe("inspect again");
    expect(() => update("A")).toThrow(/Plan A missing or changed/);
    expect(() => update("B", ["A"])).toThrow(/Plan A missing or changed/);
  });

  it("rolls six Swarm tasks through two seats while splitting unissued work atomically", () => {
    const f = fixture();
    const service = launchFixture(f, { admission: request => { reserveFirst(f, request); return { admitted: 1, eligible: 1, blocked: [] }; } });
    const job = (id: string, ...dependencies: string[]) => ({ ...proposal().tasks[0]!, id, dependencies });
    const tasks = [job("slow"), job("fast"), job("fill"), job("split"), job("duplicate"), job("confirm", "split")];
    const prep = service.prepare(input(f, { proposal: proposal({ mode: "swarm", seats: 2, tasks, adaptive: true }) }));
    if (prep.status !== "prepared") throw Error(JSON.stringify(prep));
    expect(service.decide(prep.prepared.ref, "start", trustedEvent(prep.prepared)).status).toBe("started");
    const object = prep.prepared.objectId, api = workflowBackend(service, f.session);
    const snapshot = () => f.workflows.getState(f.session, object);
    const ready = () => f.workflows.dispatch(f.session, object).map(t => t.id);
    expect(ready()).toEqual(["fast"]);
    const state = snapshot();
    state.swarm!.tasks[0]!.state = "running";
    state.swarm!.tasks[1]!.state = "accepted";
    f.workflows.replace(state, state.generation);
    expect(ready()).toEqual(["fill"]);
    const before = snapshot();
    const update = { generation: before.generation, reason: "new finding", tentative: ["note"], remove: ["duplicate", "split"],
      tasks: [job("investigate", "fill"), job("verify", "investigate"), job("confirm", "investigate")] };
    for (const [jobs, error] of [[[job("confirm", "absent")], /confirm.*absent/],
      [[job("confirm", "loop"), job("loop", "confirm")], /confirm.*loop.*confirm/]] as const) {
      expect(() => api.update(object, { ...update, tasks: [...jobs] })).toThrow(error);
      expect(snapshot()).toEqual(before);
    }
    const next = api.update(object, update);
    expect(next.goal).toBeUndefined();
    expect(next.executionAuthorization).toEqual(before.executionAuthorization);
    expect(next.swarm!.tasks.map(t => t.id)).toEqual(["slow", "fast", "fill", "investigate", "verify", "confirm"]);
    expect(ready()).toEqual(["fill"]);
    expect(next.swarm!.tasks[0]!.attempts).toEqual(before.swarm!.tasks[0]!.attempts);
    for (const [i, expected] of [[2, ["investigate"]], [3, ["verify"]], [0, ["verify", "confirm"]], [4, ["confirm"]], [5, []]] as const) {
      const live = snapshot(); live.swarm!.tasks[i]!.state = "accepted";
      f.workflows.replace(live, live.generation);
      expect(ready()).toEqual(expected);
    }
  });

  it.each([true, false])("reuses exact Crew definition with adaptive=%s without mutating future waves", adaptive => {
    const f = fixture();
    const service = launchFixture(f, { admission: request => { reserveFirst(f, request); return { admitted: 1, eligible: 1, blocked: [] }; } });
    const first = { ...proposal().tasks[0]!, wave: 1 };
    const later = { ...first, id: "later", wave: 2 };
    const original = proposal({ mode: "crew", seats: 2, tasks: [first, later] });
    const source = sessionBasis(f.session);
    service.saveProjectDefinition(f.directory, "definition-a", undefined, source, original);
    const prepare = () => service.prepare({ ...input(f, { proposal: { ...original, ...(adaptive && { adaptive }) } }), definitionRevision: 1 });
    const stale = prepare(), current = prepare();
    if (stale.status !== "prepared" || current.status !== "prepared") throw Error(JSON.stringify(current));
    expect(service.decide(stale.prepared.ref, "start", trustedEvent(stale.prepared)).status).toBe("blocked");
    expect(service.decide(current.prepared.ref, "start", trustedEvent(current.prepared))).toMatchObject({ status: "started" });
    const object = current.prepared.objectId;
    const state = f.workflows.getState(f.session, object);
    const backend = workflowBackend(service, f.session);
    const update = { generation: state.generation, tasks: [{ ...later, id: "regression" }, { ...later, id: "review" }], reason: "feedback", tentative: ["release", "docs"] };
    expect(() => backend.update(object, update)).toThrow();
    state.swarm!.tasks[0]!.state = "failed";
    const failed = f.workflows.replace(state, state.generation);
    expect(f.workflows.dispatch(f.session, object).some(t => t.id === "later")).toBe(false);
    failed.swarm!.tasks[0]!.state = "accepted";
    const settled = f.workflows.replace(failed, failed.generation);
    expect(f.workflows.dispatch(f.session, object).map(t => t.id)).toEqual(adaptive ? [] : ["later"]);
    if (!adaptive) return;
    expect(settled.swarm!.state).toBe("active");
    expect(settled.workRecord!.tentative![0]).toContain("later");
    update.generation = settled.generation;
    expect(() => backend.update(object, { ...update, tasks: [{ ...later, claims: [{ path: "extra", mode: "write" }] }] })).toThrow(/scope/);
    for (const tasks of [[{ ...later, dependencies: ["absent"] }],
      [{ ...later, dependencies: ["peer"] }, { ...later, id: "peer", dependencies: ["later"] }]]) {
      expect(() => backend.update(object, { ...update, tasks })).toThrow(/later.*(absent|peer)/);
      expect(f.workflows.getState(f.session, object)).toEqual(settled);
    }
    const next = backend.update(object, update);
    expect(next.executionAuthorization).toEqual(state.executionAuthorization);
    expect(next.workRecord?.tentative).toEqual(update.tentative);
    expect(f.workflows.dispatch(f.session, object).map(t => t.id)).toEqual(["regression", "review"]);
    expect(() => backend.update(object, update)).toThrow();
    expect(service.getPrepared(current.prepared.ref)?.proposal.tasks).toEqual(original.tasks);
  });

  it("binds UI-free operations to the host session and requires an actual decision", () => {
    const f = fixture();
    const service = launchFixture(f, { admission: request => {
      reserveFirst(f, request);
      return { admitted: 1, blocked: [] };
    } });
    const api = workflowBackend(service, f.session);
    const result = api.prepare(input(f));
    if (result.status !== "prepared") throw new Error("expected preparation");
    const { ref } = result.prepared;
    const event = trustedEvent(api.prepared(ref));
    expect(() => workflowBackend(service, "other").prepared(ref)).toThrow();
    expect(() => api.decide(ref, "start", undefined as never)).toThrow();
    expect(() => api.decide(ref, "start", { ...event, sessionId: "other" })).toThrow();
    expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(0);
    expect(api.decide(ref, "start", event).status).toBe("started");
    expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(1);
  });

  it("transfers a durable owner through Solo, Crew, Swarm and Solo without duplicating the accepted attempt", () => {
    const f = fixture();
    const service = launchFixture(f, { admission: request => {
      reserveFirst(f, request);
      return { admitted: 1, eligible: 1, blocked: [] };
    } });
    const first = proposal().tasks[0]!;
    const prepared = service.prepare(input(f, { proposal: proposal({ tasks: [first, { ...first, id: "next", dependencies: [first.id] }] }) }));
    if (prepared.status !== "prepared") throw new Error("expected preparation");
    const { ref, rootId, objectId } = prepared.prepared;
    expect(service.decide(ref, "start", trustedEvent(prepared.prepared, Date.now())).status).toBe("started");
    const { ledger, ownerGeneration: generation, workflows, session, runId } = f;
    ledger.bind("attempt-first", generation, "child");
    ledger.start("attempt-first", generation);
    ledger.recordResult("attempt-first", generation, "child", "receipt", JSON.stringify({ status: "completed", outcome: "executed", result: "report" }));
    ledger.confirmStopped("attempt-first", "verified");
    ledger.accept("attempt-first", generation, ["verified"], runId);
    const saved = workflows.getState(session, objectId);
    const task = saved.swarm!.tasks[0]!;
    task.state = "accepted";
    Object.assign(task.attempts[0]!, { status: "reported", evidence: ["verified"] });
    workflows.replace(saved, saved.generation);
    for (const mode of ["crew", "swarm", "solo"] as const) {
      const { before, scope } = workflows.switchPreview(session, objectId, mode);
      const decision = { id: "trusted-switch-" + mode, action: "run" as const, session, object: objectId, generation: before.generation,
        source: "trusted-ui", scope, digest: workflows.decisionDigest(session, objectId), shownVersion: workflows.version(session, objectId), expiresAt: Date.now() + 60000 };
      const changed = workflows.switchExecution(decision, mode);
      expect(ledger.getDecision(decision.id)).toMatchObject({ consumed: 1, scope, generation });
      expect(ledger.workflowAdmission(runId, rootId, JSON.stringify([objectId, first.id]))).toMatchObject({ owner_epoch: changed.ownerEpoch, attempt_id: "attempt-first" });
      expect(workflows.dispatch(session, objectId).map(t => t.id)).toEqual(["next"]);
      expect(changed.swarm).toEqual(saved.swarm);
      expect(ledger.attemptsForRun(runId)).toHaveLength(1);
    }
  });

  it("passes a trusted start to the admission seam once and reports a fully admitted decision", () => {
    const f = fixture();
    const calls: unknown[] = [];
    const service = launchFixture(f, { admission: request => { calls.push(request); reserveFirst(f, request); return { admitted: 1, blocked: [] }; } });
    const prepared = service.prepare(input(f, { objectId: "admitted-object" }));
    expect(prepared.status).toBe("prepared");
    if (prepared.status !== "prepared") throw new Error("expected prepared workflow");
    f.workflows.bind(emptyState(f.session, prepared.prepared.objectId));
    const event = trustedEvent(prepared.prepared, Date.now(), { eventId: "event-admitted" });

    const result = service.decide(prepared.prepared.ref, "start", event);
    expect(result).toMatchObject({ status: "started", objectId: "admitted-object", mode: "solo", supervision: "none" });
    expect(calls).toEqual([{
      session: f.session, objectId: "admitted-object", rootId: prepared.prepared.rootId,
      ownerEpoch: 1, decisionId: "launch-event-admitted", allowedTaskIds: ["task-1"],
      nextState: expect.objectContaining({ generation: 1, ownerEpoch: 1, rootId: prepared.prepared.rootId }),
    }]);
    expect(service.decide(prepared.prepared.ref, "start", event)).toEqual(result);
    expect(calls).toHaveLength(1);
    const restarted = launchFixture(f);
    const ref = restarted.controlRef(f.session, "admitted-object")!;
    const pause = { ...event, preparedRef: ref, action: "pause_dispatch" as const, eventId: "after-restart" };
    expect(restarted.getPrepared(ref)).toBeUndefined();
    f.ownerGeneration++;
    expect(restarted.control(ref, pause.action, { ...pause, eventId: "owner-changed" }).status).toBe("stale");
    f.ownerGeneration--;
    expect(f.workflows.getState(f.session, "admitted-object").paused).toBe(false);
    expect(restarted.control(ref, pause.action, pause).status).toBe("applied");
    expect(restarted.control(ref, pause.action, { ...pause, eventId: "stale-display" }).status).toBe("stale");
    expect(calls).toHaveLength(1);
  });

  it("rejects a preparation after leaving and returning to normal mode", () => {
    const f = fixture();
    const service = launchFixture(f, { admission: () => { throw new Error("unexpected dispatch"); } });
    const result = service.prepare(input(f));
    if (result.status !== "prepared") throw new Error("expected prepared workflow");
    f.workflows.setMode(f.session, "plan");
    f.workflows.setMode(f.session, "normal");
    expect(service.decide(result.prepared.ref, "start", trustedEvent(result.prepared))).toMatchObject({
      status: "blocked", missing: ["planning mode or proposal changed; prepare again in normal mode"],
    });
    expect(f.workflows.snapshot(f.session)).toEqual([]);
    expect(f.ledger.getDecision("launch-event-start-1")).toBeUndefined();
  });

  it("rolls back authority and actual reservations when first-batch admission fails", () => {
    const f = fixture();
    let admissionCalls = 0;
    const service = launchFixture(f, { admission: request => {
      admissionCalls++;
      reserveFirst(f, request);
      return { admitted: 1, blocked: ["next seat unavailable"] };
    } });
    const prepared = service.prepare(input(f, { objectId: "partial-admission" }));
    expect(prepared.status).toBe("prepared");
    if (prepared.status !== "prepared") throw new Error("expected prepared workflow");
    f.workflows.bind(emptyState(f.session, prepared.prepared.objectId));

    const result = service.decide(prepared.prepared.ref, "start", trustedEvent(prepared.prepared, Date.now(), { eventId: "event-partial-admission" }));
    expect(result).toMatchObject({ status: "blocked", missing: ["next seat unavailable"] });
    expect(result).not.toHaveProperty("committedDecisionId");
    expect(f.ledger.getDecision("launch-event-partial-admission")).toBeUndefined();
    expect(f.workflows.getState(f.session, "partial-admission")).toEqual(emptyState(f.session, "partial-admission"));
    expect(f.ledger.getProjectDefinition(f.directory, "claim:definition-a")).toBeUndefined();
    expect(admissionCalls).toBe(1);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("rejects extension, mismatched, and expired events without authorizing; a trusted start is one-shot", () => {
    let now = 50_000;
    const f = fixture({ now: () => now });
    const service = launchFixture(f, { now: () => now });
    const result = service.prepare(input(f));
    expect(result.status).toBe("prepared");
    if (result.status !== "prepared") throw new Error("expected prepared workflow");
    const prepared = result.prepared;
    f.workflows.bind(emptyState(f.session, prepared.objectId));
    const before = f.workflows.snapshot(f.session);

    const extension = trustedEvent(prepared, now, { eventId: "event-extension", source: "extension" as "interactive" });
    expect(service.decide(prepared.ref, "start", extension)).toMatchObject({ status: "blocked" });
    expect(service.decide(prepared.ref, "start", trustedEvent(prepared, now, { eventId: "event-wrong-session", sessionId: "other-session" }))).toMatchObject({ status: "blocked" });
    expect(service.decide(prepared.ref, "start", trustedEvent(prepared, now - 5 * 60_000 - 1, { eventId: "event-expired" }))).toMatchObject({ status: "blocked" });
    expect(f.workflows.snapshot(f.session)).toEqual(before);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
    expect(f.ledger.getDecision("launch-event-extension")).toBeUndefined();

    const event = trustedEvent(prepared, now, { eventId: "event-start" });
    const beforeAdmission = f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session);
    expect(service.decide(prepared.ref, "start", event)).toMatchObject({
      status: "blocked", missing: ["active workflow reconciler and durable admission manager are unavailable"],
    });
    expect(f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session)).toEqual(beforeAdmission);
    expect(f.ledger.getDecision("launch-event-start")).toBeUndefined();
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
    expect(service.decide(prepared.ref, "start", trustedEvent(prepared, now, { eventId: "event-replay" }))).toMatchObject({ status: "blocked" });
  });

  it("rechecks source approval and digest after preparation before any state or ledger write", () => {
    let valid = true;
    const f = fixture();
    const context = { cwd: f.directory } as unknown as ExtensionContext;
    const service = new WorkflowLaunchService({
      workflows: f.workflows, ledger: f.ledger,
      verifyBasis: basis => ({ valid, approved: valid, digest: basis.kind === "session" ? basis.summaryDigest : basis.digest, reason: "fixture source changed" }),
      isTrustedContext: ctx => ctx === context,
      projectForSession: session => session === f.session ? f.directory : undefined,
      isRoleAvailable: role => role === "fixture-reader", createContext: () => context,
      now: () => 60_000,
    });
    const result = service.prepare(input(f));
    expect(result.status).toBe("prepared");
    if (result.status !== "prepared") throw new Error("expected prepared workflow");
    valid = false;
    const outcome = service.decide(result.prepared.ref, "start", trustedEvent(result.prepared, 60_000, { eventId: "event-source-changed" }));
    expect(outcome).toMatchObject({ status: "stale", missing: ["fixture source changed"] });
    expect(f.workflows.snapshot(f.session)).toEqual([]);
    expect(f.ledger.getDecision("launch-event-source-changed")).toBeUndefined();
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("keeps defer non-executable, rejects invalid proposals, and does not expand composite adapters implicitly", () => {
    const f = fixture();
    const service = launchFixture(f);
    const deferred = service.prepare(input(f, { objectId: "deferred-object" }));
    expect(deferred.status).toBe("prepared");
    if (deferred.status !== "prepared") throw new Error("expected prepared workflow");
    expect(service.decide(deferred.prepared.ref, "defer", trustedEvent(deferred.prepared, Date.now(), { eventId: "event-defer", action: "defer" }))).toMatchObject({ status: "deferred" });
    expect(f.workflows.snapshot(f.session)).toEqual([]);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);

    expect(() => service.prepare(input(f, { objectId: "bad-role", proposal: proposal({ tasks: [{ ...proposal().tasks[0]!, agent: "unknown-role" }] }) }))).toThrow(/unavailable role/);
    expect(() => service.prepare(input(f, { objectId: "bad-cycle", proposal: proposal({ tasks: [
      { ...proposal().tasks[0]!, id: "a", dependencies: ["b"] },
      { ...proposal().tasks[0]!, id: "b", dependencies: ["a"] },
    ] }) }))).toThrow(/cyclic/);
    expect(() => service.prepare(input(f, { objectId: "composite-unregistered", proposal: proposal({ kind: "composite", adapterId: "adapter-x" }) }))).toThrow(/unregistered composite workflow adapter/);
    const unregister = service.registerCompositeAdapter("adapter-x");
    const draft = service.prepare(input(f, { objectId: "composite-registered", proposal: proposal({ kind: "composite", adapterId: "adapter-x" }) }));
    expect(draft.status).toBe("prepared");
    if (draft.status !== "prepared") throw new Error("expected a composite draft");
    const attempt = (eventId: string) => service.decide(draft.prepared.ref, "start", trustedEvent(draft.prepared, Date.now(), { eventId }));
    expect(attempt("composite-direct")).toMatchObject({ status: "blocked", missing: [expect.stringContaining("child admission")] });
    unregister();
    expect(attempt("composite-removed")).toMatchObject({ status: "blocked", missing: [expect.stringContaining("no longer registered")] });
    expect(f.workflows.snapshot(f.session)).toEqual([]);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("persists project definitions with CAS and isolates them by project without dispatch", () => {
    const f = fixture();
    const store = projectWorkflowStore(f.ledger, f.runId, () => f.ownerGeneration, f.directory);
    const service = launchFixture(f, { projectStore: project => project === f.directory ? store : undefined });
    const basis = sessionBasis(f.session);
    const saved = service.saveProjectDefinition(f.directory, "shared-template", undefined, basis, proposal());
    expect(saved).toMatchObject({ id: "shared-template", revision: 1, dispatched: false });
    expect(() => service.saveProjectDefinition(f.directory, "shared-template", undefined, basis, proposal())).toThrow(/stale project definition revision/);
    expect(service.listProject(f.directory)).toMatchObject({ items: [{ definitionId: "shared-template", revision: 1 }] });
    expect(() => service.listProject(path.join(f.directory, "other-project"))).toThrow(/project scope mismatch/);
    expect(f.workflows.snapshot(f.session)).toEqual([]);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("attaches and resumes the same Goal without a second admission or a reset", () => {
    const f = fixture();
    const service = launchFixture(f, {
      model: () => ({ provider: "fixture-provider", modelId: "fixture-model", source: "inherited" }),
      admission: request => { reserveFirst(f, request); return { admitted: 1, blocked: [] }; },
    });
    const result = service.prepare(input(f));
    if (result.status !== "prepared") throw new Error("expected preparation");
    const p = result.prepared;
    f.workflows.bind(emptyState(f.session, p.objectId));
    const event = (action: "start" | "attach_goal" | "resume_goal", eventId: string) => trustedEvent(p, Date.now(), { action, eventId });
    const goal = { description: "Verify", checks: [{ kind: "contains" as const, file: "proof.txt", text: "ok" }], maxTurns: 10 };
    expect(service.decide(p.ref, "start", event("start", "initial"))).toMatchObject({ status: "started" });
    const attached = service.decide(p.ref, "attach_goal", event("attach_goal", "attach"), goal);
    expect(attached, JSON.stringify(attached)).toMatchObject({ status: "started", executionAuthorization: "launch-initial" });
    expect(service.decide(p.ref, "attach_goal", event("attach_goal", "second"), goal)).toMatchObject({ status: "blocked" });
    const state = f.workflows.getState(f.session, p.objectId);
    Object.assign(state.goal!, { turnsUsed: 3, elapsedMinutes: 4, supervisionPaused: true });
    f.workflows.replace(state, state.generation);
    expect(service.decide(p.ref, "resume_goal", event("resume_goal", "resume"))).toMatchObject({ status: "started", executionAuthorization: "launch-initial" });
    expect(f.workflows.getState(f.session, p.objectId).goal).toMatchObject({ id: state.goal!.id, turnsUsed: 3, elapsedMinutes: 4, supervisionPaused: false });
    expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(1);
    expect(f.ledger.getDecision("goal-second")).toBeUndefined();
  });

  it("requires frozen checks and commits Goal supervision with the authorized first batch", () => {
    let now = 70_000;
    const f = fixture({ now: () => now });
    let available = false;
    const service = launchFixture(f, { now: () => now,
      model: () => available ? { provider: "fixture-provider", modelId: "fixture-model", source: "explicit" } : undefined,
      admission: request => { reserveFirst(f, request); return { admitted: 1, blocked: [] }; } });
    const missingChecks = proposal({ supervision: "goal", maxTurns: 27, maxMinutes: 5_760 });
    const blocked = service.prepare(input(f, { objectId: "goal-missing-checks", proposal: missingChecks }));
    expect(blocked.status).toBe("prepared");
    if (blocked.status !== "prepared") throw new Error("expected prepared workflow");
    f.workflows.bind(emptyState(f.session, blocked.prepared.objectId));
    expect(service.decide(blocked.prepared.ref, "start", trustedEvent(blocked.prepared, now, { eventId: "event-no-checks" }))).toMatchObject({ status: "blocked", missing: ["supervised workflows require at least one frozen Goal check"] });
    expect(f.workflows.getState(f.session, blocked.prepared.objectId).executionAuthorization).toBeUndefined();
    expect(f.ledger.getDecision("launch-event-no-checks")).toBeUndefined();

    const checkedProposal = proposal({
      supervision: "goal", maxTurns: 27, maxMinutes: 5_760,
      tasks: [{ ...proposal().tasks[0]!, checks: [{ kind: "contains", file: "proof.txt", text: "verified" }] }],
    });
    const ready = service.prepare(input(f, { objectId: "goal-checked", proposal: checkedProposal }));
    expect(ready.status).toBe("prepared");
    if (ready.status !== "prepared") throw new Error("expected prepared workflow");
    f.workflows.bind(emptyState(f.session, ready.prepared.objectId));
    const before = f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session);
    expect(service.decide(ready.prepared.ref, "start", trustedEvent(ready.prepared, now, { eventId: "event-goal-start" }))).toMatchObject({
      status: "blocked", missing: ["current supervised-request provider/model binding"],
    });
    expect(f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session)).toEqual(before);
    expect(f.workflows.getState(f.session, ready.prepared.objectId).goal).toBeUndefined();
    expect(f.workflows.getState(f.session, ready.prepared.objectId).executionAuthorization).toBeUndefined();
    expect(f.workflows.executionAuthorized(f.session, ready.prepared.objectId)).toBe(false);
    expect(f.workflows.dispatch(f.session, ready.prepared.objectId)).toEqual([]);
    expect(f.ledger.getDecision("launch-event-goal-start")).toBeUndefined();
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
    available = true;
    const event = trustedEvent(ready.prepared, now, { eventId: "event-goal-bound" });
    expect(service.decide(ready.prepared.ref, "start", event)).toMatchObject({ status: "started", supervision: "queued" });
    expect(service.decide(ready.prepared.ref, "start", event)).toMatchObject({ status: "started" });
    const object = ready.prepared.objectId;
    const state = f.workflows.getState(f.session, object);
    expect(state.goal).toMatchObject({ turnsUsed: 0, maxTurns: 27, maxMinutes: 5760, binding: { modelId: "fixture-model" } });
    expect(f.ledger.attemptsForRun(f.runId)).toHaveLength(1);
    expect(f.workflows.beginGoalActivity(f.session, object, state.goal!.id!, "wake-interrupt")).toBe(true);
    f.workflows.accountGoalActivity(f.session, object, "wake-interrupt", { aborted: true });
    const paused = f.workflows.getState(f.session, object);
    expect(paused.goal).toMatchObject({ turnsUsed: 0, supervisionPaused: true });
    expect(paused.goal?.activity).toBeUndefined();
    expect(paused.goal?.activeSince).toBeUndefined();
    paused.goal!.supervisionPaused = false;
    f.workflows.replace(paused, paused.generation);
    expect(f.workflows.beginGoalActivity(f.session, object, state.goal!.id!, "wake-test")).toBe(true);
    now += 60_000;
    for (const turnId of ["one", "two", "one"]) f.workflows.accountGoalActivity(f.session, object, "wake-test", { turnId });
    const interrupted = f.workflows.getState(f.session, object);
    interrupted.goal!.supervisionPaused = true;
    f.workflows.replace(interrupted, interrupted.generation);
    now += 120_000; // Late settlement must not bill the paused interval.
    for (let i = 0; i < 2; i++) f.workflows.accountGoalActivity(f.session, object, "wake-test", { aborted: false });
    expect(f.workflows.getState(f.session, object).goal).toMatchObject({ turnsUsed: 2, elapsedMinutes: 1, supervisionPaused: true });
  });

  it("keeps committed controls on callback failure and refuses both terminal resumes", () => {
    const f = fixture();
    const service = launchFixture(f, { onStarted: () => { throw new Error("publish failed"); } });
    const result = service.prepare(input(f, { objectId: "terminal-goal" }));
    if (result.status !== "prepared") throw new Error("expected prepared workflow");
    const state = emptyState(f.session, result.prepared.objectId);
    state.goal = { maxMinutes: 60, elapsedMinutes: 4, maxTurns: 10, turnsUsed: 2, noProgress: 1, supervisionPaused: true };
    f.workflows.bind(state);
    const control = (action: Parameters<typeof service.control>[1]) => {
      const ref = service.controlRef(f.session, state.object)!;
      return service.control(ref, action, trustedEvent(result.prepared, Date.now(), { eventId: `terminal-${action}`, action, preparedRef: ref }));
    };
    const paused = f.workflows.getState(f.session, state.object);
    const resumeRef = service.controlRef(f.session, state.object)!;
    expect(service.control(resumeRef, "resume_supervision", trustedEvent(result.prepared, Date.now(), {
      eventId: "before-cancel", action: "resume_supervision", preparedRef: resumeRef,
    }))).toMatchObject({ status: "blocked", reasons: ["unauthorized"] });
    expect(f.workflows.getState(f.session, state.object)).toEqual(paused);
    expect(control("cancel")).toMatchObject({ status: "applied", reasons: [expect.stringContaining("committed")] });
    const before = f.workflows.getState(f.session, state.object);
    expect(before.stopped).toBe(true);
    for (const action of ["resume_dispatch", "resume_supervision"] as const) {
      expect(control(action)).toMatchObject({ status: "blocked", reasons: ["terminal workflow cannot resume"] });
    }
    expect(f.workflows.getState(f.session, state.object)).toEqual(before);
    expect(service.inspect(f.session, state.object).supervision).toBe("blocked");
  });

  it("applies dispatch pause, resume, and terminal cancel independently of supervision", () => {
    const f = fixture();
    const service = launchFixture(f);
    const prepared = service.prepare(input(f, { objectId: "control-object" }));
    expect(prepared.status).toBe("prepared");
    if (prepared.status !== "prepared") throw new Error("expected prepared workflow");
    f.workflows.bind(emptyState(f.session, prepared.prepared.objectId));
    const control = (eventId: string, action: Parameters<typeof service.control>[1]) => {
      const ref = service.controlRef(f.session, prepared.prepared.objectId)!;
      return service.control(ref, action, trustedEvent(prepared.prepared, Date.now(), { eventId, action, preparedRef: ref }));
    };

    expect(control("event-pause-dispatch", "pause_dispatch")).toMatchObject({ status: "applied", reasons: [] });
    expect(service.inspect(f.session, prepared.prepared.objectId)).toMatchObject({ dispatch: "paused", supervision: "none", reasons: ["dispatch paused"], progress: { accepted: null, total: null, currentTask: null }, goal: null, queueHead: null, tasks: null });
    expect(control("event-resume-dispatch", "resume_dispatch")).toMatchObject({ status: "applied" });
    expect(service.inspect(f.session, prepared.prepared.objectId)).toMatchObject({ dispatch: "not-started", supervision: "none", reasons: [], rootId: null, targetId: null, sourceType: null, ownerEpoch: null, mode: "solo", progress: { accepted: null, total: null, currentTask: null }, goal: null, queueHead: null, tasks: null });
    expect(control("event-cancel", "cancel")).toMatchObject({ status: "applied" });
    expect(control("event-resume-cancelled", "resume_dispatch")).toMatchObject({ status: "blocked", reasons: ["terminal workflow cannot resume"] });
    expect(f.workflows.getState(f.session, prepared.prepared.objectId).stopped).toBe(true);
    expect(service.inspect(f.session, prepared.prepared.objectId)).toMatchObject({ stop: "stopped", dispatch: "stopped", reasons: ["stopped"], nextAction: "workflow is terminal; create a new explicitly authorized revision", progress: { accepted: null, total: null, currentTask: null }, goal: null, queueHead: null, tasks: null });
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("projects the complete bounded inspect snapshot without writing or settling workflow state", () => {
    let now = 91_000;
    const f = fixture({ now: () => now });
    const service = launchFixture(f, { now: () => now });
    const state = emptyState(f.session, "inspect-object");
    state.rootId = "inspect-root";
    state.targetId = "inspect-target";
    state.basisKind = "openspec";
    state.proposalKind = "direct";
    state.ownerEpoch = 3;
    state.mode = "swarm";
    state.consumed.push("inspect-run");
    state.goal = {
      id: "inspect-goal", description: "Keep the inspect fixture bounded",
      checks: [{ kind: "contains", file: "proof.txt", text: "verified" }],
      maxMinutes: 5_760, elapsedMinutes: 2, activeSince: 31_000,
      maxTurns: 12, turnsUsed: 4, noProgress: 1, startedAt: 1_000,
    };
    state.goal.authorization = goalDigest(state.goal);
    const accepted = readyTask(); accepted.id = "accepted"; accepted.state = "accepted";
    accepted.attempts = [{ number: 1, callId: "attempt-accepted", agent: "fixture-reader", status: "reported", report: "accepted fixture" }];
    const running = readyTask(); running.id = "running"; running.description = "Running short task"; running.state = "running";
    running.attempts = [{ number: 1, callId: "attempt-running", agent: "fixture-reader", status: "running" }];
    const reported = readyTask(); reported.id = "reported"; reported.state = "reported";
    reported.attempts = [{ number: 1, callId: "attempt-reported", agent: "fixture-reader", status: "reported", report: "waiting for independent verification" }];
    state.swarm = { version: 1, runId: "inspect-root", owner: f.session, objective: "Inspect projections", revision: 3, seats: 2, state: "active", tasks: [accepted, running, reported], ownedChildren: [] };
    state.executionAuthorization = { decisionId: "inspect-run", digest: approvalDigest(state), version: workflowVersion(state), session: f.session, authorizedAt: 1_000 };
    f.workflows.bind(state);
    const before = f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session);

    expect(() => service.inspect("session-b", state.object)).toThrow(/not bound to session/);
    const firstProjection = service.inspect(f.session, state.object);
    const brokenConsumer = () => {
      const view = service.inspect(f.session, state.object);
      view.reasons.push("consumer-only");
      throw new Error("consumer failed");
    };
    expect(brokenConsumer).toThrow("consumer failed");
    expect(service.inspect(f.session, state.object)).toEqual(firstProjection);
    expect(firstProjection).toEqual({
      sessionId: f.session, objectId: state.object,
      rootId: "inspect-root", targetId: "inspect-target", ownerEpoch: 3, revision: 0,
      kind: "direct", sourceType: "openspec", mode: "swarm",
      progress: { accepted: 1, total: 3, currentTask: "Running short task" },
      supervision: "blocked", dispatch: "enabled", stop: "none",
      reasons: ["Goal supervision pending verification: check original model binding or unfinished activity", "independent verification pending", "report received; acceptance pending"],
      nextAction: "verify reported work independently before unlocking dependents",
      goal: { id: "inspect-goal", turnsUsed: 4, maxTurns: 12, elapsedMinutes: 2, maxMinutes: 5_760, activeSince: null, noProgress: 1 },
      queueHead: { objectId: state.object, rootId: "inspect-root" },
      tasks: { running: 1, failed: 0, blocked: 0, pendingVerification: 1, unique: 3 },
    });
    expect(f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, f.session)).toEqual(before);
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
    const secretState = f.workflows.getState(f.session, state.object);
    secretState.swarm!.tasks.find(task => task.id === "running")!.description = "Run with API_KEY=super-secret and Bearer abc.def plus sk-12345678901234567890 at https://private.example/path";
    f.workflows.replace(secretState, secretState.generation);
    expect(service.inspect(f.session, state.object).progress.currentTask).toBe("Run with API_KEY=[redacted] and Bearer [redacted] plus [redacted] at [redacted-url]");
    const unsafeLabels = f.workflows.getState(f.session, state.object);
    unsafeLabels.rootId = "https://private.example/path";
    unsafeLabels.targetId = "target with spaces";
    unsafeLabels.goal!.id = "token=private";
    f.workflows.replace(unsafeLabels, unsafeLabels.generation);
    expect(service.inspect(f.session, state.object)).toMatchObject({ rootId: null, targetId: null, goal: { id: null } });
    const readyBlocked = f.workflows.getState(f.session, state.object);
    readyBlocked.swarm!.tasks.push({ ...readyTask(), id: "needs-decision", decision: "needs-decision", waitReason: "Explicit rework authorization required" });
    f.workflows.replace(readyBlocked, readyBlocked.generation);
    expect(service.inspect(f.session, state.object).tasks).toMatchObject({ blocked: 1, unique: 4 });
    expect(service.inspect(f.session, state.object).reasons).toContain("task awaits an explicit decision or reconciliation");
    const childBlocked = f.workflows.getState(f.session, state.object);
    childBlocked.swarm!.ownedChildren.push("child-unknown");
    f.workflows.replace(childBlocked, childBlocked.generation);
    const childView = service.inspect(f.session, state.object);
    expect(childView.nextAction).toBe("reconcile owned child work before close or handoff");
    expect(childView.reasons).toEqual(expect.arrayContaining([
      "owned child execution is not yet confirmed stopped", "Goal supervision pending verification: check original model binding or unfinished activity",
    ]));
    expect(childView.dispatch).toBe("blocked");
    const invalidClock = f.workflows.getState(f.session, state.object);
    // An unverified legacy timestamp cannot be overwritten through replace.
    invalidClock.goal!.activeSince = now + 60_000;
    f.workflows.replace(invalidClock, invalidClock.generation);
    expect(f.workflows.getState(f.session, state.object).goal!.activeSince).toBe(31_000);
    expect(service.inspect(f.session, state.object)).toMatchObject({
      reasons: expect.arrayContaining(["Goal supervision pending verification: check original model binding or unfinished activity"]),
      supervision: "blocked",
      goal: { elapsedMinutes: 2, activeSince: null },
    });
  });

  it("claims one project definition once and keeps unknown executions blocked for reconciliation", () => {
    const f = fixture();
    const store = projectWorkflowStore(f.ledger, f.runId, () => f.ownerGeneration, f.directory);
    const service = launchFixture(f, { projectStore: project => project === f.directory ? store : undefined });
    expect(service.claimProjectDefinition(f.directory, "shared-template", f.session, "execution-a")).toEqual({ claimed: true });
    expect(service.claimProjectDefinition(f.directory, "shared-template", f.session, "execution-b")).toMatchObject({ claimed: false, reason: expect.stringContaining("active or uncertain execution") });
    const row = store.get("claim:shared-template") as { revision: number };
    store.put("claim:shared-template", row.revision, { state: "unknown", session: f.session, executionId: "execution-a" });
    expect(service.claimProjectDefinition(f.directory, "shared-template", f.session, "execution-c")).toMatchObject({ claimed: false, reason: expect.stringContaining("requires reconciliation") });
    expect(f.ledger.attemptsForRun(f.runId)).toEqual([]);
  });

  it("pins a supervised request to its captured provider/model binding and fails closed on drift", () => {
    const f = fixture();
    let binding = { provider: "fixture-provider", modelId: "fixture-model", source: "explicit" as const };
    const service = launchFixture(f, { model: () => binding });
    expect(service.captureRequestBinding(f.session, "request-a")).toEqual(binding);
    expect(service.verifyRequestBinding(f.session, "request-a")).toEqual({ valid: true });
    binding = { provider: "fixture-provider", modelId: "changed-model", source: "explicit" };
    expect(service.verifyRequestBinding(f.session, "request-a")).toMatchObject({ valid: false, reason: expect.stringContaining("binding changed") });
    expect(() => service.requireRequestBinding(f.session, "request-a")).toThrow(/binding changed/);
    service.removeRequestBinding(f.session, "request-a");
    expect(service.verifyRequestBinding(f.session, "request-a")).toMatchObject({ valid: false });
  });
});
