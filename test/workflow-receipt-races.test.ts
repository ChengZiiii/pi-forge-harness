import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";
import { WakeCoordinator } from "../src/forge/reconcile-wake.js";
import { WorkflowReconciler } from "../src/forge/reconcile.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { AgentManager } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";

// Hold only the model runner. Manager cancellation, reservations, CAS and
// receipt reconciliation use the production implementations.
vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(() => new Promise(() => {})), resumeAgent: vi.fn(),
  AgentRunnerError: class extends Error {},
}));

it.each(["stopped", "not_executed", "blocked_budget", "repeated"] as const)(
  "4.3/4.13 %s does not spend a spare rework grant or create another successor", kind => {
    const cwd = mkdtempSync(join(tmpdir(), "workflow-rework-"));
    const ledger = new ForgeLedger(join(cwd, "ledger.sqlite"));
    registerAgents(new Map());
    const manager = new AgentManager(undefined, 10);
    try {
      const api = { on: vi.fn() } as any;
      ledger.createRun({ runId: "r", project: cwd, parentSession: "s" });
      const generation = ledger.acquireControl("r", "owner");
      manager.setPersistence(ledger, "r", generation);
      const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: d => d.id === "run" && d.action === "run" });
      workflows.attach(ledger, "r", generation, "s");
      const path = join(cwd, "proof.txt");
      writeFileSync(path, "before");
      workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [],
        swarm: { version: 1, runId: "r", owner: "s", objective: "verify", revision: 0, seats: 1, state: "active", ownedChildren: [],
          tasks: [{ id: "fix", state: "ready", dependencies: [], description: "fix", claims: [{ path: "proof.txt", mode: "write" }],
            acceptance: ["verified"], attempts: [] }] } });
      workflows.configureRoleResolver("s", role => manager.workflowRoleDigest(role, api, { cwd } as any));
      const read = () => workflows.getState("s", "o");
      const task = () => read().swarm!.tasks[0]!;
      workflows.decide({ id: "run", action: "run", session: "s", object: "o", generation: read().generation, digest: workflows.decisionDigest("s", "o") });
      const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd } as any);
      bridge.reconcile();
      const state = read();
      state.swarm!.tasks[0]!.rework = { budget: 3, used: 0, decisionId: "grant", authorizedAt: Date.now() };
      workflows.replace(state, state.generation);
      const count = kind === "repeated" ? 2 : 1;
      for (let i = 0; i < count; i++) {
        const id = task().attempts[i]!.callId, child = `child-${i}`;
        ledger.bind(id, generation, child); ledger.start(id, generation);
        const competingWriter = () => ledger.reserve({ runId: "r", generation, taskId: "other", dispatchId: "other", attempt: 1 }, [{ path, mode: "write" }]);
        if (kind === "stopped") {
          const signal = manager.getRecord(id)!.abortController!.signal;
          expect(manager.abort(id)).toBe(true);
          expect(signal.aborted).toBe(true);
          // A runner can still finish an in-flight write after the abort signal.
          appendFileSync(path, "-late");
          expect(() => competingWriter()).toThrow(/resource conflict/);
        }
        const report = JSON.stringify({ status: kind === "stopped" ? "stopped" : "error", error: "same failure",
          outcome: kind === "repeated" || kind === "stopped" ? "executed" : kind });
        expect(ledger.recordResult(id, generation, child, id, report)).toBe(true);
        if (kind === "stopped") expect(() => competingWriter()).toThrow(/resource conflict/);
        ledger.confirmStopped(id, "fixture writer exited");
        if (kind === "stopped") competingWriter();
        bridge.reconcile();
        expect(ledger.recordResult(id, generation, child, id, report)).toBe(false);
        bridge.reconcile();
        expect(ledger.getAttempt(id).accepted).toBe(0);
        if (i + 1 < count) expect(ledger.getContinuationClaim("r", id)?.successor_id).toBe(task().attempts[i + 1]!.callId);
        else expect(ledger.getContinuationClaim("r", id)).toBeUndefined();
      }
      expect(task()).toMatchObject({ state: "failed", decision: "needs-decision", rework: { used: count - 1 } });
      expect(task().attempts).toHaveLength(count);
      if (kind === "repeated") expect(task().waitReason).toMatch(/without progress/);
    } finally { manager.dispose(); ledger.close(); rmSync(cwd, { recursive: true, force: true }); }
  });

it.each(["unknown", "unsent", "inline"] as const)("4.5/4.12 durable receipt delivery after %s boundary", boundary => {
  const project = mkdtempSync(join(tmpdir(), "workflow-wake-"));
  const db = join(project, "ledger.sqlite"), sink = join(project, "submitted.txt");
  let ledger = new ForgeLedger(db);
  try {
    writeFileSync(sink, "");
    ledger.createRun({ runId: "r", project, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner");
    ledger.reserve({ runId: "r", generation, taskId: "fix", dispatchId: "a", attempt: 1 }, []);
    ledger.bind("a", generation, "child"); ledger.start("a", generation);
    ledger.recordResult("a", generation, "child", "gap", JSON.stringify({ status: "error", background: true }));
    ledger.confirmStopped("a");
    if (boundary === "inline") expect(ledger.ack("gap", "r")).toBe(true);
    const submit = (id: string) => appendFileSync(sink, `${id}\n`);
    const first = new WakeCoordinator(ledger, "r", generation, id => {
      if (boundary === "unsent") return false;
      submit(id);
      throw new Error("ack channel closed after write");
    }, () => true);
    first.request(); first.dispose();
    expect(ledger.getWake("r", "gap")?.state).toBe(boundary === "unknown" ? "claimed" : boundary === "inline" ? "settled" : "pending");
    ledger.releaseControl("r", "owner", generation); ledger.close();
    ledger = new ForgeLedger(db);
    const next = ledger.acquireControl("r", "takeover");
    const second = new WakeCoordinator(ledger, "r", next, submit, () => true);
    second.request(); second.observed("gap"); second.request(); second.dispose();
    expect(readFileSync(sink, "utf8")).toBe(boundary === "inline" ? "" : "gap\n");
    expect(ledger.getWake("r", "gap")?.state).toBe(boundary === "unknown" ? "claimed" : "settled");
  } finally { ledger.close(); rmSync(project, { recursive: true, force: true }); }
});
