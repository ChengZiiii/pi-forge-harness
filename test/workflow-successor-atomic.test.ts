import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";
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

it("commits only one successor and one debit across a lost response, SQL fault, competing continuation and restart", () => {
  const project = mkdtempSync(join(tmpdir(), "workflow-successor-")), db = join(project, "ledger.sqlite");
  let ledger = new ForgeLedger(db);
  try {
    ledger.createRun({ runId: run, project, parentSession: session });
    let generation = ledger.acquireControl(run, "controller");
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
    const service = new WorkflowLaunchService({ workflows: { getState: () => failed, executionAuthorized: () => true, goalDecision: () => ({ action: "stop", queue: [] }) } } as unknown as WorkflowLaunchDependencies);
    const summary = service.inspect(session, object);
    expect(summary.reasons).toContain("fix: worker failed; attempts=1; authorized rework remaining=0");
    expect(JSON.stringify(summary)).not.toContain("private worker output");
    expect(ledger.pendingWakes(run)).toEqual(["receipt"]);
    expect(ledger.ack("receipt", run)).toBe(true);
    const ready = structuredClone(failed);
    ready.generation++;
    ready.swarm!.tasks[0]!.state = "ready";
    ready.swarm!.tasks[0]!.rework = { decisionId: "repair", authorizedAt: 2, budget: 2, used: 1 };
    ready.goal = { maxTurns: 4, turnsUsed: 3, maxMinutes: 10, elapsedMinutes: 7, noProgress: 1, supervisionPaused: true };
    replace(failed, ready);
    const winner = reserve(ready, "b"), other = reserve(ready, "c");
    const submit = (input = winner.input) => ledger.admit(run, generation, input);
    ledger.releaseClaims("a", "writer unobservable");
    expect(() => submit()).toThrow(/unresolved/);
    ledger.confirmStopped("a", "independently verified process exit and writes");
    for (const stop of [{ paused: true }, { stopped: true, executionAuthorization: undefined }]) {
      const halted = { ...ready, ...stop, generation: ready.generation + 1 };
      replace(ready, halted);
      expect(() => submit()).toThrow(/changed before admission/);
      expect(() => submit(reserve(halted, "blocked").input)).toThrow(/no longer authorized/);
      replace(halted, ready);
    }
    const reset = structuredClone(winner.next);
    reset.goal!.turnsUsed = 0;
    expect(() => submit({ ...winner.input, nextWorkflowState: encode(reset) })).toThrow(/balances/);
    expect(ledger.claimContinuation(run, generation, "a", "manual", "agent-resume")).toBe(true);
    expect(() => submit()).toThrow(/already has a successor/);
    ledger.releaseContinuationClaim(run, generation, "a", "manual");
    // Duplicate the first request key at the final INSERT, after claim, workflow CAS and attempt insertion.
    expect(() => submit({ ...winner.input, requestId: "a" })).toThrow(/UNIQUE/);
    expect(ledger.getContinuationClaim(run, "a")).toBeUndefined();
    expect(ledger.workflowSnapshot(run, generation, session)).toEqual([encode(ready)]);
    expect(ledger.attemptsForRun(run)).toHaveLength(1);
    submit();
    expect(() => submit(other.input)).toThrow(/changed before admission/);
    expect(ledger.recordResult("a", generation, "child", "receipt", report)).toBe(false);
    expect(ledger.pendingWakes(run)).toEqual([]);
    expect(submit().state).toBe(encode(winner.next));
    ledger.releaseControl(run, "controller", generation); ledger.close();
    ledger = new ForgeLedger(db);
    generation = ledger.acquireControl(run, "takeover");
    expect(ledger.getContinuationClaim(run, "a")).toMatchObject({ successor_id: "b", kind: expect.stringMatching(/^workflow:/) });
    expect(ledger.getAttempt("b").state).toBe("unknown");
    expect(() => submit()).toThrow(/replay/);
    expect(ledger.workflowSnapshot(run, generation, session)).toEqual([encode(winner.next)]);
    expect(ledger.attemptsForRun(run)).toHaveLength(2);
    expect(() => submit(other.input)).toThrow(/changed before admission/);
  } finally {
    ledger.close(); rmSync(project, { recursive: true, force: true });
  }
});
