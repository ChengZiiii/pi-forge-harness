import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ForgeLedger } from "../src/forge/ledger.js";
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

function withBridge(run: (f: ReturnType<typeof setup>) => void) {
  const cwd = mkdtempSync(join(tmpdir(), "dispatch-interleave-"));
  const ledger = new ForgeLedger(join(cwd, "ledger.sqlite"));
  // The default shell-capable role claims the whole workspace, even with distinct files.
  registerAgents(new Map([["crew-writer", { name: "crew-writer", description: "Scoped writer",
    builtinToolNames: ["read", "write"], extensions: false, skills: false, systemPrompt: "Write", promptMode: "replace" }]]));
  const manager = new AgentManager(undefined, 10);
  try { run(setup(cwd, ledger, manager)); }
  finally { manager.dispose(); registerAgents(new Map()); ledger.close(); rmSync(cwd, { recursive: true, force: true }); }
}

function setup(cwd: string, ledger: ForgeLedger, manager: AgentManager) {
  const api = { on: vi.fn() } as any;
  ledger.createRun({ runId: "r", project: cwd, parentSession: "s" });
  const gen = ledger.acquireControl("r", "owner");
  manager.setPersistence(ledger, "r", gen);
  const wf = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: d => d.id === `${d.object}-${d.action}` });
  wf.attach(ledger, "r", gen, "s");
  wf.configureRoleResolver("s", role => manager.workflowRoleDigest(role, api, { cwd } as any));
  const bridge = new WorkflowReconciler(api, manager, wf, ledger, "r", gen, "s", { cwd } as any);
  const state = (object: string) => wf.getState("s", object);
  const task = (object: string, index = 0) => state(object).swarm!.tasks[index]!;
  const decide = (object: string, action: "run" | "stop") => wf.decide({ session: "s", object, action,
    id: `${object}-${action}`, generation: state(object).generation, digest: wf.decisionDigest("s", object) });
  function start(object: string, agent?: string) {
    wf.bind({ session: "s", object, mode: "crew", generation: 0, paused: false, stopped: false, consumed: [],
      wave: { fix: 1, review: 2 }, swarm: { version: 1, runId: "r", owner: "s", objective: object,
        revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: ["fix", "review"].map(id => ({
          id, ...(agent ? { agent } : {}), description: id, state: "ready" as const, dependencies: [], acceptance: ["verified"], attempts: [],
          claims: [{ path: `${object}-${id}.txt`, mode: "write" as const }],
        })) } });
    decide(object, "run");
    bridge.reconcile();
    const s = state(object);
    s.swarm!.tasks[0]!.rework = { budget: 1, used: 0, decisionId: `grant-${object}`, authorizedAt: Date.now() };
    wf.replace(s, s.generation);
  }
  function receipt(object: string, kind: "failed" | "refusal" | "done") {
    const id = task(object).attempts.at(-1)!.callId, child = `child-${id}`;
    ledger.bind(id, gen, child); ledger.start(id, gen);
    const result = kind === "done" ? { status: "completed", outcome: "executed", result: "report" }
      : kind === "refusal" ? { status: "error", outcome: "not_executed", error: "Safety refusal", outcomeReason: "policy denied" }
      : { status: "error", outcome: "executed", error: "missing check" };
    expect(ledger.recordResult(id, gen, child, id, JSON.stringify(result))).toBe(true);
    ledger.confirmStopped(id, "isolated runner stopped");
    return id;
  }
  return { ledger, bridge, task, start, decide, receipt, state };
}

it("3.1/4.12/4.13 one free Crew seat repairs only its own gap; a refused sibling stays blocked", () => {
  withBridge(({ start, task, receipt, bridge, ledger }) => {
    start("left", "crew-writer"); start("right", "crew-writer");
    const left = receipt("left", "failed"), right = receipt("right", "refusal");
    bridge.reconcile(); bridge.reconcile();
    expect(task("left").attempts).toHaveLength(2);
    expect(task("left").rework?.used).toBe(1);
    expect(ledger.getContinuationClaim("r", left)?.successor_id).toBe(task("left").attempts[1]!.callId);
    expect(task("left", 1).attempts).toHaveLength(0);
    receipt("left", "done"); bridge.reconcile();
    expect(task("left", 1).attempts).toHaveLength(0); // vacant, but still awaiting acceptance
    bridge.accept("left", "fix", ["independent verification passed"]);
    bridge.reconcile();
    expect(task("left", 1).attempts).toHaveLength(1);
    expect(task("right")).toMatchObject({ state: "failed", decision: "needs-decision", rework: { used: 0 } });
    expect(task("right").attempts).toHaveLength(1);
    expect(task("right", 1).attempts).toHaveLength(0);
    expect(ledger.getContinuationClaim("r", right)).toBeUndefined();
  });
});

it("4.3 stop between Manager preflight and SQLite admission wins without debiting the spare seat", () => {
  withBridge(({ start, task, receipt, bridge, ledger, decide, state }) => {
    start("race");
    const prior = receipt("race", "failed");
    const admit = ledger.admit.bind(ledger);
    const edge = vi.spyOn(ledger, "admit").mockImplementationOnce((...args) => {
      decide("race", "stop");
      return admit(...args);
    });
    bridge.reconcile(); bridge.reconcile();
    expect(edge).toHaveBeenCalledTimes(1);
    expect(state("race").stopped).toBe(true);
    expect(task("race").rework?.used).toBe(0);
    expect(ledger.getContinuationClaim("r", prior)).toBeUndefined();
    expect(ledger.attemptsForRun("r")).toHaveLength(1);
  });
});
