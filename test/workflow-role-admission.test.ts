import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";
import { ForgeLedger } from "../src/forge/ledger.js";
import { WorkflowReconciler } from "../src/forge/reconcile.js";
import { planFile, registerWorkflows } from "../src/forge/workflows/index.js";

it.each(["missing", "drift"])("legacy independent execution: restart with %s binding cannot spawn a worker", issue => {
  const cwd = mkdtempSync(path.join(tmpdir(), "forge-role-"));
  const file = path.join(cwd, "ledger.sqlite");
  let ledger = new ForgeLedger(file);
  registerAgents(new Map());
  const api = { on: vi.fn() } as any;
  const manager = new AgentManager();
  const resolve = vi.spyOn(manager, "workflowRoleDigest").mockImplementation(role => `original:${role}`);
  const spawn = vi.spyOn(manager, "spawn").mockImplementation(() => { throw new Error("unexpected worker"); });
  try {
    ledger.createRun({ runId: "r", project: cwd, parentSession: "s" });
    let generation = ledger.acquireControl("r", "owner");
    function attach() {
      const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: () => true });
      workflows.attach(ledger, "r", generation, "s");
      const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd } as any);
      return { workflows, bridge };
    }
    const { workflows } = attach();
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [],
      plan: planFile.renderPlan({ goal: "Inspect", context: "Fixture", approach: "Read", tasks: ["a", "b"], risks: "None", acceptance: ["Done"] }, "2026-01-01"),
      swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [],
        tasks: ["a", "b"].map(id => ({ id, description: id, dependencies: id === "b" ? ["a"] : [], state: "ready",
          claims: [{ path: id, mode: id === "a" ? "read" : "write" }], acceptance: [], attempts: [] })) } });
    const action = issue === "missing" ? "approve_run" : "approve";
    const decide = (action: "run" | "approve_run" | "approve") => workflows.decide({ id: action, action, session: "s", object: "o",
      generation: workflows.getState("s", "o").generation, digest: workflows.decisionDigest("s", "o") });
    decide(action);
    if (action === "approve") decide("run");
    const state = workflows.getState("s", "o");
    expect(state.roleDigests).toEqual({ a: "original:Explore", b: "original:general-purpose" });
    if (issue === "missing") {
      delete state.roleDigests;
      workflows.replace(state, state.generation);
    } else resolve.mockReturnValue("different-provider:model");
    ledger.releaseControl("r", "owner", generation);
    ledger.close();
    ledger = new ForgeLedger(file);
    generation = ledger.acquireControl("r", "restarted");
    const restarted = attach();
    expect(restarted.workflows.dispatch("s", "o").map(task => task.id)).toEqual(["a"]);
    restarted.bridge.reconcile();
    expect(spawn).not.toHaveBeenCalled();
    expect(restarted.workflows.getState("s", "o").swarm!.tasks[0]).toMatchObject({
      attempts: [], waitReason: expect.stringContaining("role binding missing or changed"),
    });
  } finally {
    manager.dispose(); ledger.close(); rmSync(cwd, { recursive: true, force: true });
  }
});
