import { expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentConfig } from "../src/types.js";
import { WorkflowReconciler } from "../src/forge/reconcile.js";
import { fixture } from "./workflow-admission-fixture.js";

// Admission/receipt contracts only: no host request or actual child process.
vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(() => new Promise(() => {})), resumeAgent: vi.fn(),
  AgentRunnerError: class extends Error {},
}));

const writer: AgentConfig = { name: "bounded-writer", description: "Scoped writer", builtinToolNames: ["read", "write"],
  extensions: false, skills: false, systemPrompt: "Write the assigned file", promptMode: "replace" };
function install(role: AgentConfig) { registerAgents(new Map([[role.name, role]])); }

function crew(run: (controls: ReturnType<typeof setup>) => void) {
  install(writer);
  const manager = new AgentManager(undefined, 10);
  try { run(setup(manager)); }
  finally { manager.dispose(); registerAgents(new Map()); }
}

function setup(manager: AgentManager) {
  const { directory: cwd, workflows: wf, ledger, runId, ownerGeneration: gen, session } = fixture();
  manager.setPersistence(ledger, runId, gen);
  const bridge = new WorkflowReconciler({ on: vi.fn() } as any, manager, wf, ledger, runId, gen, session, { cwd } as any);
  const state = (object: string) => wf.getState(session, object);
  const task = (object: string, index = 0) => state(object).swarm!.tasks[index]!;
  const decide = (object: string, action: "run" | "stop") => wf.decide({ session, object, action,
    id: `trusted-${object}-${action}`, generation: state(object).generation, digest: wf.decisionDigest(session, object) });
  function start(object: string, budget?: number) {
    wf.bind({ session, object, mode: "crew", generation: 0, paused: false, stopped: false, consumed: [],
      wave: { fix: 1, review: 2 }, swarm: { version: 1, runId, owner: session, objective: object,
        revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: ["fix", "review"].map(id => ({
          id, agent: writer.name, description: id, state: "ready" as const, dependencies: [], acceptance: ["verified"], attempts: [],
          claims: [{ path: `${object}-${id}.txt`, mode: "write" as const }],
        })) } });
    decide(object, "run");
    bridge.reconcile();
    expect(task(object).attempts).toHaveLength(1);
    if (budget !== undefined) {
      const s = state(object);
      s.swarm!.tasks[0]!.rework = { budget, used: 0, decisionId: `grant-${object}`, authorizedAt: Date.now() };
      wf.replace(s, s.generation);
    }
  }
  function fail(object: string, error: string, outcome = "executed") {
    const id = task(object).attempts.at(-1)!.callId, child = `child-${id}`;
    ledger.bind(id, gen, child); ledger.start(id, gen);
    expect(ledger.recordResult(id, gen, child, id, JSON.stringify({ status: "error", outcome, error }))).toBe(true);
    ledger.confirmStopped(id, "fixture exit");
    bridge.reconcile();
    return id;
  }
  return { task, start, fail, decide, state, bridge, ledger, runId, manager };
}

it("3.1 Crew distinguishes absent authorization from exhausted rework across two waves", () => {
  crew(({ start, task, fail, bridge, ledger, runId }) => {
    start("ungranted"); start("limited", 1);
    const denied = fail("ungranted", "missing evidence");
    const first = fail("limited", "missing evidence");
    expect(task("limited").attempts).toHaveLength(2);
    const last = fail("limited", "different missing check");
    bridge.reconcile();
    expect(ledger.getContinuationClaim(runId, first)?.successor_id).toBe(last);
    for (const id of [denied, last]) expect(ledger.getContinuationClaim(runId, id)).toBeUndefined();
    expect(task("ungranted").waitReason).toMatch(/explicit rework authorization/i);
    expect(task("limited").waitReason).toMatch(/budget exhausted/i);
    expect(task("limited").rework?.used).toBe(1);
    for (const object of ["limited", "ungranted"]) expect(task(object, 1).attempts).toHaveLength(0);
    expect(ledger.attemptsForRun(runId)).toHaveLength(3);
  });
});

const changes: [string, Partial<AgentConfig>][] = [
  ["provider", { model: "other/model-a" }], ["model", { model: "fixture/model-b" }],
  ["thinking", { thinking: "high" }], ["tools", { builtinToolNames: ["read", "write", "edit"] }],
  ["prompt", { systemPrompt: "Changed assignment" }],
];
it.each(changes)("3.5 Crew rework rejects %s drift before reserving a successor", (_, change) => {
  crew(({ start, task, fail, manager, ledger, runId, bridge }) => {
    const original = { ...writer, model: "fixture/model-a", thinking: "low" as const };
    install(original);
    start("root", 1);
    const spawn = vi.spyOn(manager, "spawn");
    install({ ...original, ...change });
    const id = fail("root", "missing evidence");
    bridge.reconcile();
    expect(task("root").waitReason).toMatch(/role binding missing or changed/);
    expect(task("root").rework?.used).toBe(0);
    expect(ledger.getContinuationClaim(runId, id)).toBeUndefined();
    expect(ledger.attemptsForRun(runId)).toHaveLength(1);
    expect(spawn).not.toHaveBeenCalled();
  });
});

it("4.3/4.13 stop one Crew while a sibling successor reports a safety refusal", () => {
  crew(({ start, task, fail, decide, state, manager, ledger, runId, bridge }) => {
    start("cancel", 2); start("repair", 2);
    const first = fail("repair", "missing evidence");
    expect(task("repair").attempts).toHaveLength(2);
    const current = task("repair").attempts[1]!.callId;
    const sibling = manager.getRecord(current)!.abortController!.signal;
    const stopped = task("cancel").attempts[0]!.callId;
    const target = manager.getRecord(stopped)!.abortController!.signal;
    decide("cancel", "stop");
    // The extension normally forwards cancellation; exercise Manager directly here.
    expect(manager.abort(stopped)).toBe(true);
    bridge.reconcile();
    expect(state("cancel").stopped).toBe(true);
    expect(target.aborted).toBe(true);
    expect(sibling.aborted).toBe(false);
    expect(ledger.getAttempt(stopped).stopped).toBe(0);
    expect(fail("repair", "Safety refusal", "not_executed")).toBe(current);
    bridge.reconcile();
    expect(ledger.getContinuationClaim(runId, first)?.successor_id).toBe(current);
    expect(ledger.getContinuationClaim(runId, current)).toBeUndefined();
    expect(task("repair")).toMatchObject({ state: "failed", decision: "needs-decision", rework: { used: 1 } });
    expect(task("repair", 1).attempts).toHaveLength(0);
    expect(ledger.attemptsForRun(runId)).toHaveLength(3);
  });
});
