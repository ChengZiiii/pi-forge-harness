import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";

it("binds the result of each decision across controller takeover and rejects stale or replayed switches", () => {
  const project = mkdtempSync(join(tmpdir(), "forge-ledger-switch-"));
  const ledger = new ForgeLedger(join(project, "ledger.sqlite"));
  try {
    const session = "session", object = "object", rootId = "root", workflowId = "workflow", run = "run";
    ledger.createRun({ runId: run, project, parentSession: session });
    const initial = ledger.acquireControl(run, "first");
    const authorization = (decisionId: string, digest: string) => ({ decisionId, session, digest,
      version: `sha256:${digest}`, scope: `launch:root:target:${digest}`, authorizedAt: 123 });
    const state = { session, object, rootId, targetId: "target", proposalKind: "direct", mode: "solo", ownerEpoch: 1,
      generation: 1, consumed: ["start"], executionAuthorization: authorization("start", "solo"), paused: false, stopped: false,
      swarm: { state: "active", ownedChildren: [], tasks: [{ id: "first", state: "ready", attempts: [] as object[] },
        { id: "later", state: "ready", attempts: [] as object[] }] } };
    const reserved = structuredClone(state);
    reserved.generation++;
    reserved.swarm.tasks[0]!.state = "reserved";
    reserved.swarm.tasks[0]!.attempts.push({ callId: "attempt", status: "reserved", number: 1 });
    ledger.commitWorkflowStart(run, initial, { session, objectId: object, workflowId, executionId: rootId,
      nextState: JSON.stringify(state), decision: { decisionId: "start", action: "run", session, workflowId,
        source: "trusted-ui", scope: state.executionAuthorization.scope, digest: "workflow:new", shownVersion: "workflow:new" } }, () => {
      ledger.admit(run, initial, { session, objectId: object, rootId, ownerEpoch: 1, taskId: "first", workflowTaskId: "first",
        taskDefinition: "fixture", attemptId: "attempt", attempt: 1, decisionId: "start", claims: [], role: "reader",
        definitionDigest: "fixture", roleDigest: "reader", expectedWorkflowState: JSON.stringify(state), nextWorkflowState: JSON.stringify(reserved) });
      return 1;
    });
    ledger.bind("attempt", initial, "child");
    ledger.start("attempt", initial);
    ledger.recordResult("attempt", initial, "child", "receipt", JSON.stringify({ status: "completed", outcome: "executed", result: "report" }));
    ledger.confirmStopped("attempt", "verified");
    ledger.accept("attempt", initial, ["verified"], run);
    const settled = structuredClone(reserved);
    settled.generation++;
    settled.swarm.tasks[0]!.state = "accepted";
    Object.assign(settled.swarm.tasks[0]!.attempts[0]!, { status: "reported" });
    ledger.workflowReplace(run, initial, session, object, JSON.stringify(reserved), JSON.stringify(settled));
    ledger.releaseControl(run, "first", initial);
    const controller = ledger.acquireControl(run, "second");
    const transfer = (before: typeof state, id: string, mode: string, generation = controller) => {
      const next = structuredClone(before);
      next.mode = mode;
      next.generation++;
      next.ownerEpoch++;
      next.consumed.push(id);
      next.executionAuthorization = authorization(id, mode);
      ledger.freezeWorkflow(run, generation, session, object, JSON.stringify(before), JSON.stringify(next), next.ownerEpoch, "switch", {
        id, session, object, generation: before.generation, action: "run", source: "trusted-ui", expiresAt: Date.now() + 60000,
        digest: before.executionAuthorization.digest, shownVersion: before.executionAuthorization.version, scope: next.executionAuthorization.scope });
      return next;
    };
    expect(() => transfer(settled, "one", "swarm", initial)).toThrow(/stale generation/);
    const altered = structuredClone(settled);
    altered.executionAuthorization.authorizedAt++;
    ledger.workflowReplace(run, controller, session, object, JSON.stringify(settled), JSON.stringify(altered));
    expect(() => transfer(altered, "one", "swarm")).toThrow(/original execution decision/);
    expect(ledger.getDecision("one")).toBeUndefined();
    ledger.workflowReplace(run, controller, session, object, JSON.stringify(altered), JSON.stringify(settled));
    const switched = transfer(settled, "one", "swarm");
    expect(() => transfer(settled, "one", "swarm")).toThrow(/CAS/);
    expect(() => transfer(switched, "start", "solo")).toThrow(/invalid or expired/);
    transfer(switched, "two", "solo");
    expect(ledger.getDecision("start")).toMatchObject({ generation: initial, digest: "workflow:new" });
    expect(ledger.getDecision("one")).toMatchObject({ generation: controller, digest: "solo", consumed: 1 });
    expect(ledger.getDecision("two")).toMatchObject({ generation: controller, digest: "swarm", consumed: 1 });
    expect(ledger.attemptsForRun(run)).toHaveLength(1);
  } finally {
    ledger.close();
    rmSync(project, { recursive: true, force: true });
  }
});
