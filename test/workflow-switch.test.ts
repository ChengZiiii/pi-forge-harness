import { expect, it } from "vitest";
import { approvalDigest, registerWorkflows, workflowVersion, type WorkflowState } from "../src/forge/workflows/index.js";

it("changes only scheduler ownership, retaining evidence and holding unknown writers", () => {
  let state: WorkflowState = {
    session: "s", object: "o", rootId: "r", targetId: "t", ownerEpoch: 1, proposalKind: "direct", generation: 4,
    consumed: ["initial"], mode: "solo", paused: false, stopped: false, roleDigests: { a: "fixed", b: "fixed" },
    swarm: { version: 1, runId: "r", owner: "s", revision: 1, state: "active", objective: "test", ownedChildren: [], seats: 1,
      tasks: [
        { id: "a", description: "first", dependencies: [], state: "accepted", claims: [], acceptance: ["ok"], attempts: [{ number: 1, callId: "old", status: "reported", evidence: ["ok"] }] },
        { id: "b", description: "next", dependencies: ["a"], state: "ready", claims: [{ path: "b", mode: "write" }], acceptance: ["ok"], attempts: [] },
      ] },
  };
  state.executionAuthorization = { decisionId: "initial", session: "s", digest: approvalDigest(state), version: workflowVersion(state) };
  const original = structuredClone(state.swarm);
  const workflows = registerWorkflows({ on() {} } as any, { verifyDecision: () => true });
  workflows.attach({
    workflowSnapshot: () => [JSON.stringify(state)], workflowScope: () => ({ project: "p" }), getSessionModeRecord: () => undefined,
    freezeWorkflow(...args: any[]) { expect(args[4]).toBe(JSON.stringify(state)); expect(args[8].scope).toBe(JSON.parse(args[5]).executionAuthorization.scope); state = JSON.parse(args[5]); },
    workflowReplace(...args: any[]) { state = JSON.parse(args[5]); },
  } as any, "run", 9, "s");
  workflows.configureRoleResolver("s", () => "fixed");
  const change = (mode: WorkflowState["mode"]) => workflows.switchExecution({
    id: `switch-${state.generation}`, session: "s", object: "o", generation: state.generation, action: "run", source: "trusted-ui",
    shownVersion: workflowVersion(state), digest: approvalDigest(state), expiresAt: Date.now() + 5000,
    scope: workflows.switchPreview("s", "o", mode).scope,
  }, mode);
  for (const mode of ["crew", "swarm", "solo"] as const) {
    change(mode);
    expect(state.mode).toBe(mode);
    expect(state.swarm).toEqual(original);
    expect(workflows.dispatch("s", "o").map(t => t.id)).toEqual(["b"]);
  }
  expect(state.ownerEpoch).toBe(4);
  state.swarm!.tasks[1]!.state = "unknown";
  expect(() => change("crew")).toThrow(/frozen/);
  expect(state).toMatchObject({ paused: true, mode: "solo", ownerEpoch: 4 });
});
