import { fixture } from "./workflow-admission-fixture.js";
import { expect, it } from "vitest";
import { WorkflowLaunchService, type WorkflowState } from "../src/forge/workflows/launch-service.js";
import type { WorkflowLaunchDependencies } from "../src/forge/workflows/workflow-launch-types.js";

const session = "parent", object = "crew", rootId = "root", run = "run", taskId = JSON.stringify([object, "fix"]);
const scope = "launch:root:target:original";
const encode = (state: WorkflowState) => JSON.stringify(state);
function reserve(state: WorkflowState, attemptId: string) {
  const next = structuredClone(state), task = next.swarm!.tasks[0]!;
  const attempt = task.attempts.length + 1;
  if (task.rework) task.rework.used++;
  task.state = "reserved";
  task.attempts.push({ callId: attemptId, number: attempt, status: "reserved" });
  next.generation++;
  return { next, input: { session, objectId: object, rootId, taskId, workflowTaskId: "fix", ownerEpoch: 1,
    taskDefinition: "frozen", definitionDigest: "definition", decisionId: "launch", role: "worker", roleDigest: "role",
    attemptId, requestId: attemptId, attempt, claims: [], unknownWrite: true,
    expectedWorkflowState: encode(state), nextWorkflowState: encode(next) } };
}

// Same original admission as workflow-successor-atomic, but vary the authority of the continuation.
it.each(["mode", "legacy", "revoked", "child", "independent", "session", "save-only"])('4.13 refuses %s successor without reserving', kind => {
    const { ledger, ownerGeneration: generation, runId: run } = fixture({session});
    const initial: WorkflowState = { session, object, rootId, targetId: "target", mode: "crew", proposalKind: "direct",
      ownerEpoch: 1, generation: 1, paused: false, stopped: false, consumed: ["launch"], roleDigests: { fix: "role" },
      executionAuthorization: { session, scope, decisionId: "launch", digest: "original", version: "sha256:original", authorizedAt: 1 },
      swarm: { version: 1, runId: rootId, owner: session, objective: "repair", revision: 1, seats: 1, state: "active", ownedChildren: [],
        tasks: [{ id: "fix", description: "fix", state: "ready", attempts: [], dependencies: [], claims: [], acceptance: ["verify"] }] } };
    const first = reserve(initial, "a");
    ledger.commitWorkflowStart(run, generation, { session, objectId: object, workflowId: "workflow", executionId: rootId,
      nextState: encode(initial), decision: { decisionId: "launch", action: "run", session, workflowId: "workflow",
        source: "trusted-ui", scope, digest: "preview", shownVersion: "preview" } }, () => {
      ledger.admit(run, generation, first.input); return 1;
    });
    ledger.bind("a", generation, "child"); ledger.start("a", generation);
    const report = JSON.stringify({ status: "failed", error: "private worker output" });
    ledger.recordResult("a", generation, "child", "receipt", report);
    const replace = (before: WorkflowState, next: WorkflowState) => ledger.workflowReplace(run, generation, session, object, encode(before), encode(next));
    const failed = structuredClone(first.next);
    failed.generation++;
    const task = failed.swarm!.tasks[0]!;
    task.state = "failed";
    Object.assign(task.attempts[0]!, { status: "failed", report });
    replace(first.next, failed);
    ledger.confirmStopped("a", "fixture exit");
    ledger.releaseClaims("a", "fixture exit");
    const ready = structuredClone(failed);
    ready.generation++;
    ready.swarm!.tasks[0]!.state = "ready";
    ready.swarm!.tasks[0]!.rework = { decisionId: "repair", authorizedAt: 2, budget: 2, used: 0 };
    if (kind === "legacy") delete ready.executionAuthorization;
    if (kind === "revoked") ready.consumed = [];
    if (kind === "save-only") { delete ready.executionAuthorization; ready.consumed = []; }
    replace(failed, ready);
    const { input, next } = reserve(ready, "blocked");
    if (kind === "mode") next.mode = "swarm";
    if (kind === "independent") input.rootId = "new-root";
    if (kind === "child") input.decisionId = "child-generated";
    if (kind === "session") input.session = "other";
    input.nextWorkflowState = encode(next);
    expect(() => ledger.admit(run, generation, input)).toThrow();
    expect(ledger.getContinuationClaim(run, "a")).toBeUndefined();
    expect(ledger.attemptsForRun(run)).toHaveLength(1);
});

it('4.11 projects a planless Crew once even with mapped child stages', () => {
  const { session } = fixture();
  const state: WorkflowState = { session, object, mode: "crew", paused: false, stopped: false, consumed: [], generation: 1,
    swarm: { version: 1, runId: rootId, owner: session, objective: "repair", revision: 1, seats: 2, state: "active", ownedChildren: [],
      tasks: ["fix", "review"].map((id,i) => ({ id, description: id, state: i ? "running" : "accepted", attempts: [], dependencies: [], claims: [], acceptance: ["verify"] })) } };
  const service = new WorkflowLaunchService({ workflows: { getState: () => state, goalDecision: () => ({ action: "stop", queue: [] }) } } as unknown as WorkflowLaunchDependencies);
  const check = () => expect(service.inspect(session, object)).toMatchObject({progress:{accepted:1,total:2},tasks:{unique:2,running:1},goal:null});
  check();
  state.proposalKind = "composite";
  state.composite = { stages: [{objectId:"one",taskId:"fix",mode:"solo"},{objectId:"two",taskId:"review",mode:"crew"}] } as WorkflowState["composite"];
  check();
});
