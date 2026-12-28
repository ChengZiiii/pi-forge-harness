import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";
import { ordinaryGap } from "../src/forge/reconcile-wake.js";
import { proposal, sessionBasis, trustedEvent } from "./workflow-admission-fixture.js";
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
  return { ledger, bridge, task, start, decide, receipt, state, api, manager, wf, cwd, gen };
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

for (const seats of [2, undefined]) it(`adaptive Swarm seats=${seats} rolls within live capacity and settles a pre-edit receipt`, () => {
  withBridge(({ ledger, bridge, task, state, api, manager, wf, cwd, gen }) => {
    writeFileSync(join(cwd, "file.txt"), "fixture");
    manager.setMaxConcurrent(3);
    const ctx = { cwd } as any;
    const service = new WorkflowLaunchService({ workflows: wf, ledger, runId: () => "r", ownerGeneration: () => gen,
      currentSession: () => "s", projectForSession: () => cwd, isTrustedContext: () => true,
      isRoleAvailable: () => true, roleDigest: role => manager.workflowRoleDigest(role, api, ctx), createContext: () => ctx,
      verifyBasis: () => ({ valid: true, approved: true, digest: "a".repeat(64) }),
      getAdmissionContext: () => ({ manager, reconciler: bridge }), onStarted: () => bridge.admitReady() });
    wf.configureLaunch(service);
    const job = (id: string, ...dependencies: string[]) => ({ ...proposal().tasks[0]!, agent: "crew-writer", id, dependencies,
      claims: [{ path: "file.txt", mode: "read" as const }] });
    const tasks = ["slow", "fast", "fill", "split", "duplicate", "verify"].map(id => job(id));
    const prepared = service.prepare({ session: "s", objectId: "o", targetId: "target", basis: sessionBasis("s"),
      proposal: proposal({ mode: "swarm", adaptive: true, seats, tasks }) });
    if (prepared.status !== "prepared") throw Error(JSON.stringify(prepared));
    const result = service.decide(prepared.prepared.ref, "start", trustedEvent(prepared.prepared));
    expect(result, JSON.stringify(result)).toMatchObject({ status: "started" });
    expect(state("o").swarm!.seats).toBe(seats ?? 4);
    expect(ledger.attemptsForRun("r")).toHaveLength(seats ?? 3);
    if (!seats) return;
    const report = (index: number) => {
      const id = task("o", index).attempts[0]!.callId;
      ledger.bind(id, gen, id); ledger.start(id, gen);
      ledger.recordResult(id, gen, id, id, JSON.stringify({ status: "completed", outcome: "executed", result: "finding" }));
      ledger.confirmStopped(id); bridge.reconcile();
      expect(ordinaryGap(state("o"), id, ledger, "r", gen, "s")?.reason).toBe("review worker report");
      return id;
    };
    report(1);
    expect(task("o", 2).attempts).toHaveLength(1);
    const slow = task("o").attempts[0]!.callId;
    service.updateArrangement("s", "o", { generation: state("o").generation, reason: "finding", remove: ["split", "duplicate"],
      tasks: [job("extra", "fill"), job("verify", "extra"), job("check", "extra")] });
    expect(report(0)).toBe(slow);
    bridge.accept("o", "slow", ["independent"]);
    bridge.reconcile();
    expect(ledger.getAttempt(slow).accepted).toBe(1);
    expect(ledger.attemptsForRun("r")).toHaveLength(3);
    const id = task("o", 2).attempts[0]!.callId;
    const intervene = (target: string, callId?: string) => service.updateArrangement("s", "o", {
      generation: state("o").generation, reason: "withdraw", tasks: [], control: { task: target, action: "cancel", callId } });
    expect(() => intervene("fill", slow)).toThrow(/current task/);
    intervene("extra");
    intervene("fill", id);
    ledger.bind(id, gen, id); ledger.start(id, gen);
    ledger.recordResult(id, gen, id, id, JSON.stringify({ status: "completed", outcome: "executed", result: "late" }));
    bridge.reconcile();
    expect(task("o", 2).attempts[0]?.report).toBe("late");
    expect(task("o", 2).intervention?.stopped).toBe(false);
    ledger.confirmStopped(id); bridge.reconcile(); bridge.reconcile();
    expect(task("o", 2).intervention?.stopped).toBe(true);
    expect(ledger.getAttempt(id).accepted).toBe(0);
    expect(ledger.attemptsForRun("r")).toHaveLength(3);
  });
});
