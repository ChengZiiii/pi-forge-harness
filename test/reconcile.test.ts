import { describe, expect, it, vi } from "vitest";
vi.mock("node:fs", async importOriginal => {
  const original = await importOriginal<typeof import("node:fs")>();
  return { ...original, openSync: vi.fn(original.openSync) };
});
vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(() => new Promise(() => {})),
  resumeAgent: vi.fn(),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(message: string, public readonly code: string, public readonly context?: Record<string, unknown>) {
      super(message); this.name = "AgentRunnerError";
    }
  },
}));
import { buildWorkerPrompt, reconcileSwarm, WorkflowReconciler } from "../src/forge/reconcile.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { ForgeLedger } from "../src/forge/ledger.js";
import { AgentManager } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";
import { linkSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SwarmLedger, SwarmTask } from "../src/forge/workflows/swarm-scheduler.js";

const task = (id: string, state: SwarmTask["state"], dependencies: string[] = []): SwarmTask => ({
  id, state, dependencies, description: id, claims: [{ path: id, mode: "write" }], acceptance: [], attempts: [],
});

describe("pure reconciliation", () => {
  it("proposes review and refill simultaneously without mutating its input", () => {
    const ledger: SwarmLedger = { version: 1, runId: "run", owner: "parent", objective: "test", revision: 1, seats: 2, state: "active", ownedChildren: [], tasks: [task("done", "reported"), task("ready", "ready"), task("dependent", "ready", ["done"])] };
    const before = structuredClone(ledger);
    const result = reconcileSwarm(ledger);
    expect(result.review.map(t => t.id)).toEqual(["done"]);
    expect(result.dispatch.map(t => t.id)).toEqual(["ready"]);
    result.review[0].state = "accepted";
    expect(ledger).toEqual(before);
  });
});

// Freeze the graph before any synthetic crash boundary, never on reopen.
function authorizeFixture(workflows: ReturnType<typeof registerWorkflows>, api: ConstructorParameters<typeof WorkflowReconciler>[0], cwd: string) {
  registerAgents(new Map());
  const resolver = new AgentManager();
  try {
    workflows.configureRoleResolver("s", role => resolver.workflowRoleDigest(role, api, { cwd } as any));
    workflows.decide({ id: "fixture-run", action: "run", session: "s", object: "o",
      generation: workflows.getState("s", "o").generation, digest: workflows.decisionDigest("s", "o") });
  } finally { resolver.dispose(); }
}

describe("durable workflow manager bridge", () => {
  it("dispatches via the real manager and unlocks only after independent acceptance", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-bridge-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner");
    const api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    const first = task("first", "ready"), next = task("next", "ready", ["first"]);
    mkdirSync(path.join(dir, "ActualCase")); writeFileSync(path.join(dir, "ActualCase", "File.ts"), "fixture");
    first.claims = [{ path: "ActualCase/File.ts", mode: "read" }];
    next.claims = [{ path: "ActualCase/File.ts", mode: "read" }];
    first.acceptance = ["verified"];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 2, state: "active", ownedChildren: [], tasks: [first, next] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager();
    manager.setPersistence(ledger, "r", generation);
    
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      const running = workflows.getState("s", "o").swarm!.tasks[0];
      const id = running.attempts[0].callId;
      expect(manager.getRecord(id)?.status).toBe("running");
      expect(ledger.getAttempt(id).task_id).toBe(JSON.stringify(["o", "first"]));
      expect(JSON.parse(ledger.getTask("r", JSON.stringify(["o", "first"]))!).claims.map((c: {path: string}) => c.path)).toContain(path.join(dir, "ActualCase", "File.ts"));
      expect(workflows.getState("s", "o").swarm!.tasks[1].state).toBe("ready");
      ledger.bind(id, generation, "child");
      ledger.start(id, generation);
      ledger.recordResult(id, generation, "child", id, JSON.stringify({ status: "completed", outcome: "executed", result: "worker report", background: true }));
      ledger.confirmStopped(id, "read-only worker");
      ledger.ack(id, "r"); // Delivery must not erase the scheduler's durable receipt.
      bridge.reconcile();
      expect(workflows.getState("s", "o").swarm!.tasks.map(t => t.state)).toEqual(["reported", "ready"]);
      expect(() => bridge.accept("o", "first", ["worker report"])).toThrow();
      bridge.accept("o", "first", ["independent check passed"]);
      expect(workflows.getState("s", "o").swarm!.tasks.map(t => t.state)).toEqual(["accepted", "running"]);
      bridge.reconcile();
      expect(workflows.getState("s", "o").swarm!.tasks[1].attempts).toHaveLength(1);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("automatically checks the frozen file criterion and starts a dependent task without approval", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-auto-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    const first = task("first", "ready"), next = task("next", "ready", ["first"]);
    writeFileSync(path.join(dir, "result.txt"), "not yet");
    first.claims = [{ path: "result.txt", mode: "write" }];
    next.claims = [{ path: "result.txt", mode: "read" }];
    first.acceptance = ["result has expected content", "result has another marker"];
    first.checks = [{ kind: "contains", file: "result.txt", text: "verified" }, { kind: "contains", file: "result.txt", text: "marker" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 2, state: "active", ownedChildren: [], tasks: [first, next] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation); 
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      const id = workflows.getState("s", "o").swarm!.tasks[0].attempts[0].callId;
      expect(ledger.getAttempt(id).state).toBe("reserved");
      ledger.bind(id, generation, "child"); ledger.start(id, generation);
      ledger.recordResult(id, generation, "child", id, JSON.stringify({ status: "completed", outcome: "executed", result: "untrusted report" }));
      ledger.confirmStopped(id, "read-only worker");
      writeFileSync(path.join(dir, "result.txt"), "not yet");
      bridge.reconcile();
      expect(workflows.getState("s", "o").swarm!.tasks.map(t => t.state)).toEqual(["reported", "ready"]);
      expect(workflows.getState("s", "o").swarm!.tasks[0].attempts[0].checkFailure).toContain("Contains check failed");
      writeFileSync(path.join(dir, "result.txt"), "verified");
      linkSync(path.join(dir, "result.txt"), path.join(dir, "alias.txt"));
      bridge.reconcile();
      expect(workflows.getState("s", "o").swarm!.tasks[0].attempts[0].checkFailure).toContain("single-link");
      unlinkSync(path.join(dir, "alias.txt"));
      writeFileSync(path.join(dir, "result.txt"), Buffer.alloc(4 * 1024 * 1024 + 1));
      bridge.reconcile();
      expect(workflows.getState("s", "o").swarm!.tasks[0].attempts[0].checkFailure).toContain("exceeds 4 MiB");
      writeFileSync(path.join(dir, "result.txt"), "verified marker");
      const open = vi.mocked(fs.openSync);
      open.mockClear();
      bridge.reconcile();
      expect(open.mock.calls.filter(([file]) => file === path.join(dir, "result.txt"))).toHaveLength(1);
      const tasks = workflows.getState("s", "o").swarm!.tasks;
      expect(tasks.map(t => t.state)).toEqual(["accepted", "running"]);
      expect(tasks[0].attempts[0].evidence).toHaveLength(2);
      expect(tasks[0].attempts[0].evidence?.[0]).toContain("sha256=");
      expect(ledger.getAttempt(id).accepted).toBe(1);
      expect(tasks[1].attempts).toHaveLength(1);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("retries a stopped read-only content mismatch once and preserves its evidence", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-rework-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    const first = task("first", "ready"); first.claims = [{ path: "proof.txt", mode: "read" }];
    first.acceptance = ["proof"]; first.checks = [{ kind: "contains", file: "proof.txt", text: "good" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [first] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation); 
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      writeFileSync(path.join(dir, "proof.txt"), "bad"); bridge.reconcile();
      const id = workflows.getState("s", "o").swarm!.tasks[0].attempts[0].callId;
      ledger.bind(id, generation, "child1"); ledger.start(id, generation);
      ledger.recordResult(id, generation, "child1", id, JSON.stringify({ status: "completed", outcome: "executed", result: "report 1" }));
      bridge.reconcile();
      expect(workflows.getState("s", "o").swarm!.tasks[0].attempts).toHaveLength(1);
      ledger.confirmStopped(id, "confirmed"); bridge.reconcile();
      let result = workflows.getState("s", "o").swarm!.tasks[0];
      expect(result.attempts).toHaveLength(2); expect(result.attempts[0].report).toBe("report 1");
      expect(result.attempts[0].checkFailure).toContain("Contains check failed");
      const second = result.attempts[1].callId;
      ledger.bind(second, generation, "child2"); ledger.start(second, generation);
      ledger.recordResult(second, generation, "child2", second, JSON.stringify({ status: "completed", outcome: "executed", result: "report 2" }));
      ledger.confirmStopped(second, "confirmed"); bridge.reconcile(); bridge.reconcile();
      result = workflows.getState("s", "o").swarm!.tasks[0];
      expect(result.state).toBe("reported"); expect(result.attempts).toHaveLength(2);
      expect(result.attempts[1].checkFailure).toContain("Contains check failed");
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("blocks a directory claim before durable reservation or dispatch", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-missing-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    mkdirSync(path.join(dir, "dir-claim"));
    const missing = task("missing", "ready"); missing.claims = [{ path: "dir-claim", mode: "write" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [missing] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation);
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      await new Promise(r => setTimeout(r, 20));
      bridge.reconcile();
      const result = workflows.getState("s", "o").swarm!.tasks[0];
      expect(result.state).toBe("failed"); expect(result.attempts).toHaveLength(1);
      expect(result.attempts[0].report).toMatch(/Directory claims are not supported/);
      const id = result.attempts[0].callId;
      expect(manager.getRecord(id)).toBeUndefined();
      expect(() => ledger.getAttempt(id)).toThrow("unknown dispatch");
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("never infers executed work from missing outcome or not_executed receipts", () => {
    for (const receipt of [
      { status: "completed", result: "legacy report" },
      { status: "completed", outcome: "not_executed", result: "nothing ran" },
      { status: "completed", outcome: "blocked_budget", outcomeReason: "budget exhausted", result: "" },
      { status: "error", outcome: "executed", error: "provider failed", result: "partial" },
    ]) {
      const dir = mkdtempSync(path.join(tmpdir(), "forge-outcome-"));
      const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
      ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
      const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
      const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
      workflows.attach(ledger, "r", generation, "s");
      writeFileSync(path.join(dir, "proof.txt"), "existing proof");
      const t = task("t", "ready"); t.claims = [{ path: "proof.txt", mode: "read" }]; t.acceptance = ["proof"];
      workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [t] } });
      authorizeFixture(workflows, api, dir);
      const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation);
      const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
      try {
        bridge.reconcile();
        const id = workflows.getState("s", "o").swarm!.tasks[0].attempts[0].callId;
        ledger.bind(id, generation, "child"); ledger.start(id, generation);
        ledger.recordResult(id, generation, "child", id, JSON.stringify(receipt));
        ledger.confirmStopped(id, "confirmed");
        bridge.reconcile();
        const result = workflows.getState("s", "o").swarm!.tasks[0];
        expect(result.state).toBe("failed");
        expect(result.attempts[0].status).toBe("failed");
        expect(result.attempts[0].noModification).toBeUndefined();
        expect(result.decision).toBe("needs-decision");
        expect(ledger.getAttempt(id).accepted).toBe(0);
      } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it("refuses pre-existing check content until an explicit trusted no-modification decision, then records it idempotently", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-preexisting-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    writeFileSync(path.join(dir, "result.txt"), "already verified");
    const t = task("t", "ready"); t.claims = [{ path: "result.txt", mode: "read" }];
    t.acceptance = ["result is verified", "result exists"]; t.checks = [{ kind: "contains", file: "result.txt", text: "verified" }, { kind: "contains", file: "result.txt", text: "already" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [t] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation);
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      const id = workflows.getState("s", "o").swarm!.tasks[0].attempts[0].callId;
      expect(workflows.getState("s", "o").swarm!.tasks[0].attempts[0].baseline).toEqual({ "result.txt": expect.any(String) });
      ledger.bind(id, generation, "child"); ledger.start(id, generation);
      ledger.recordResult(id, generation, "child", id, JSON.stringify({ status: "completed", outcome: "executed", result: "report" }));
      ledger.confirmStopped(id, "confirmed");
      bridge.reconcile();
      let current = workflows.getState("s", "o").swarm!.tasks[0];
      expect(current.state).toBe("reported");
      expect(current.attempts).toHaveLength(1);
      expect(current.attempts[0].checkFailure).toContain("Pre-existing content already satisfied check");
      const evidence = ["independently confirmed no change needed", "independently confirmed existence"];
      const open = vi.mocked(fs.openSync); open.mockClear();
      expect(() => bridge.accept("o", "t", evidence)).toThrow(/trusted no-modification/);
      expect(open.mock.calls.filter(([file]) => file === path.join(dir, "result.txt"))).toHaveLength(1);
      expect(ledger.getAttempt(id).accepted).toBe(0);
      open.mockClear();
      bridge.accept("o", "t", evidence, { trustedDecision: true });
      expect(open.mock.calls.filter(([file]) => file === path.join(dir, "result.txt"))).toHaveLength(1);
      current = workflows.getState("s", "o").swarm!.tasks[0];
      expect(current.state).toBe("accepted");
      expect(current.attempts[0].noModification).toEqual({ reason: expect.stringContaining("Pre-existing content"), evidence, checks: ["result.txt", "result.txt"], trusted: true });
      expect(ledger.getAttempt(id).accepted).toBe(1);
      bridge.accept("o", "t", evidence, { trustedDecision: true });
      expect(() => bridge.accept("o", "t", ["different evidence"])).toThrow(/different evidence/);
      expect(workflows.getState("s", "o").swarm!.tasks[0].state).toBe("accepted");
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("does not treat an unreadable baseline as an absent file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-unknown-baseline-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    writeFileSync(path.join(dir, "result.txt"), "already verified");
    linkSync(path.join(dir, "result.txt"), path.join(dir, "other.txt"));
    const t = task("t", "ready"); t.claims = [];
    t.acceptance = ["result is verified"]; t.checks = [{ kind: "contains", file: "result.txt", text: "verified" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [t] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation);
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      const attempt = workflows.getState("s", "o").swarm!.tasks[0].attempts[0];
      expect(attempt.baseline).toEqual({});
      unlinkSync(path.join(dir, "other.txt"));
      ledger.bind(attempt.callId, generation, "child"); ledger.start(attempt.callId, generation);
      ledger.recordResult(attempt.callId, generation, "child", attempt.callId, JSON.stringify({ status: "completed", outcome: "executed", result: "report" }));
      ledger.confirmStopped(attempt.callId, "confirmed"); bridge.reconcile();
      expect(workflows.getState("s", "o").swarm!.tasks[0].attempts[0].checkFailure).toContain("Baseline unavailable");
      expect(ledger.getAttempt(attempt.callId).accepted).toBe(0);
      bridge.accept("o", "t", ["independent evidence"], { trustedDecision: true });
      expect(ledger.getAttempt(attempt.callId).accepted).toBe(1);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("recovers an acceptance committed to the ledger before the workflow state update", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-accept-crash-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    const first = task("first", "reported"), next = task("next", "ready", ["first"]);
    first.claims = []; next.claims = []; first.acceptance = ["proof"];
    const attempt = { number: 1, callId: "call-crash", childId: "child", agent: "Explore", status: "reported" as const, report: "worker report" };
    first.attempts = [attempt];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [first, next] } });
    authorizeFixture(workflows, api, dir);
    const taskKey = JSON.stringify(["o", "first"]);
    ledger.reserve({ runId: "r", taskId: taskKey, attempt: 1, dispatchId: "call-crash", generation }, []);
    ledger.bind("call-crash", generation, "child"); ledger.start("call-crash", generation);
    ledger.recordResult("call-crash", generation, "child", "receipt-crash", JSON.stringify({ status: "completed", outcome: "executed", result: "worker report" }));
    ledger.confirmStopped("call-crash", "confirmed");
    // Crash after durable acceptance, before the workflow state was updated.
    ledger.accept("call-crash", generation, ["independent verification"], "r");
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation);
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      expect(workflows.getState("s", "o").swarm!.tasks[0].state).toBe("reported");
      bridge.accept("o", "first", ["independent verification"]);
      expect(workflows.getState("s", "o").swarm!.tasks.map(t => t.state)).toEqual(["accepted", "running"]);
      expect(workflows.getState("s", "o").swarm!.tasks[1].attempts).toHaveLength(1);
      bridge.reconcile(); bridge.accept("o", "first", ["independent verification"]);
      expect(workflows.getState("s", "o").swarm!.tasks[1].attempts).toHaveLength(1);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("refuses acceptance for unconfirmed stop, failed checks, missing evidence or report reuse", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-accept-gates-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    writeFileSync(path.join(dir, "bad.txt"), "bad"); writeFileSync(path.join(dir, "other.txt"), "other");
    const a = task("a", "ready"); a.claims = [{ path: "bad.txt", mode: "write" }];
    a.acceptance = ["proof"]; a.checks = [{ kind: "contains", file: "bad.txt", text: "good" }];
    const b = task("b", "ready"); b.claims = [{ path: "other.txt", mode: "read" }]; b.acceptance = ["proof"];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 2, state: "active", ownedChildren: [], tasks: [a, b] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation);
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      const attemptA = workflows.getState("s", "o").swarm!.tasks[0].attempts[0].callId;
      ledger.bind(attemptA, generation, "childA"); ledger.start(attemptA, generation);
      ledger.recordResult(attemptA, generation, "childA", attemptA, JSON.stringify({ status: "completed", outcome: "executed", result: "report A" }));
      ledger.confirmStopped(attemptA, "confirmed"); bridge.reconcile();
      expect(() => bridge.accept("o", "a", ["independent"])).toThrow(/Frozen checks failed/);
      const attemptB = workflows.getState("s", "o").swarm!.tasks[1].attempts[0].callId;
      ledger.bind(attemptB, generation, "childB"); ledger.start(attemptB, generation);
      ledger.recordResult(attemptB, generation, "childB", attemptB, JSON.stringify({ status: "completed", outcome: "executed", result: "worker report B" }));
      bridge.reconcile();
      expect(workflows.getState("s", "o").swarm!.tasks[1].state).toBe("reported");
      expect(() => bridge.accept("o", "b", ["independent"])).toThrow(/stop is not confirmed/);
      ledger.confirmStopped(attemptB, "confirmed");
      expect(() => bridge.accept("o", "b", [])).toThrow(/Independent evidence/);
      expect(() => bridge.accept("o", "b", ["worker report B"])).toThrow(/Independent evidence/);
      bridge.accept("o", "b", ["independent"]);
      expect(workflows.getState("s", "o").swarm!.tasks[1].state).toBe("accepted");
      expect(ledger.getAttempt(attemptB).accepted).toBe(1);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps reported dependencies from unlocking work and only sends accepted summaries to dependents", () => {
    const swarm: SwarmLedger = { version: 1, runId: "r", owner: "s", objective: "x", revision: 1, seats: 2, state: "active", ownedChildren: [], tasks: [
      task("first", "reported"), task("next", "ready", ["first"]),
    ] };
    swarm.tasks[0].attempts = [{ number: 1, callId: "c1", status: "reported", report: "UNACCEPTED-SECRET" }];
    const promptBefore = buildWorkerPrompt(swarm, swarm.tasks[1]);
    expect(promptBefore).not.toContain("UNACCEPTED-SECRET");
    expect(promptBefore).toContain("no accepted summary");
    swarm.tasks[0].state = "accepted";
    swarm.tasks[0].attempts[0].report = "ACCEPTED-SUMMARY";
    const promptAfter = buildWorkerPrompt(swarm, swarm.tasks[1]);
    expect(promptAfter).toContain("ACCEPTED-SUMMARY");
  });

  it("retains failed prior-attempt evidence while a rework attempt is accepted", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-rework-evidence-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    writeFileSync(path.join(dir, "proof.txt"), "bad");
    const t = task("t", "ready"); t.claims = [{ path: "proof.txt", mode: "read" }];
    t.acceptance = ["proof"]; t.checks = [{ kind: "contains", file: "proof.txt", text: "good" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [t] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation);
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      const first = workflows.getState("s", "o").swarm!.tasks[0].attempts[0].callId;
      ledger.bind(first, generation, "child1"); ledger.start(first, generation);
      ledger.recordResult(first, generation, "child1", first, JSON.stringify({ status: "completed", outcome: "executed", result: "OLD-REPORT" }));
      ledger.confirmStopped(first, "confirmed"); bridge.reconcile();
      const second = workflows.getState("s", "o").swarm!.tasks[0].attempts[1].callId;
      expect(second).not.toBe(first);
      ledger.bind(second, generation, "child2"); ledger.start(second, generation);
      writeFileSync(path.join(dir, "proof.txt"), "good");
      ledger.recordResult(second, generation, "child2", second, JSON.stringify({ status: "completed", outcome: "executed", result: "NEW-REPORT" }));
      ledger.confirmStopped(second, "confirmed"); bridge.reconcile();
      const accepted = workflows.getState("s", "o").swarm!.tasks[0];
      expect(accepted.state).toBe("accepted");
      expect(accepted.attempts).toHaveLength(2);
      expect(accepted.attempts[0].checkFailure).toContain("Contains check failed");
      expect(accepted.attempts[0].evidence).toBeUndefined();
      expect(accepted.attempts[1].evidence?.[0]).toContain("sha256=");
      expect(accepted.attempts[1].evidence?.[0]).not.toContain("OLD-REPORT");
      expect(ledger.getAttempt(second).accepted).toBe(1);
      expect(ledger.getAttempt(first).accepted).toBe(0);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("blocks writable rework without trusted authorization, bounds it by budget, and never reruns accepted tasks or reuses old reports", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-write-rework-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    writeFileSync(path.join(dir, "a-proof.txt"), "bad");
    writeFileSync(path.join(dir, "b-proof.txt"), "bad");
    const a = task("a", "ready"); a.claims = [{ path: "a-proof.txt", mode: "write" }];
    a.acceptance = ["a proof"]; a.checks = [{ kind: "contains", file: "a-proof.txt", text: "good" }];
    const b = task("b", "ready", ["a"]); b.claims = [{ path: "b-proof.txt", mode: "write" }];
    b.acceptance = ["b proof"]; b.checks = [{ kind: "contains", file: "b-proof.txt", text: "good" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 2, state: "active", ownedChildren: [], tasks: [a, b] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(undefined, 10); manager.setPersistence(ledger, "r", generation);
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    const currentTask = (id: string) => workflows.getState("s", "o").swarm!.tasks.find(t => t.id === id)!;
    const mutateTask = (id: string, change: (t: SwarmTask) => void) => {
      const state = workflows.getState("s", "o");
      const target = state.swarm!.tasks.find(t => t.id === id)!;
      change(target);
      workflows.replace(state, state.generation);
    };
    try {
      bridge.reconcile();
      await new Promise(r => setTimeout(r, 30));
      const attemptA1 = currentTask("a").attempts[0].callId;
      expect(currentTask("a").state).toBe("running");
      expect(currentTask("b").attempts).toHaveLength(0);
      ledger.bind(attemptA1, generation, "childA1"); ledger.start(attemptA1, generation);
      writeFileSync(path.join(dir, "a-proof.txt"), "good");
      ledger.recordResult(attemptA1, generation, "childA1", attemptA1, JSON.stringify({ status: "completed", outcome: "executed", result: "A old report" }));
      ledger.confirmStopped(attemptA1, "confirmed");
      bridge.reconcile();
      await new Promise(r => setTimeout(r, 30));
      expect(currentTask("a").state).toBe("accepted");
      expect(currentTask("a").attempts).toHaveLength(1);
      expect(ledger.getAttempt(attemptA1).accepted).toBe(1);
      let bNow = currentTask("b");
      expect(bNow.state).toBe("running");
      const attemptB1 = bNow.attempts[0].callId;
      expect(attemptB1).not.toBe(attemptA1);
      ledger.bind(attemptB1, generation, "childB1"); ledger.start(attemptB1, generation);
      ledger.recordResult(attemptB1, generation, "childB1", attemptB1, JSON.stringify({ status: "completed", outcome: "executed", result: "B OLD REPORT" }));
      ledger.confirmStopped(attemptB1, "confirmed");
      bridge.reconcile();
      bNow = currentTask("b");
      expect(bNow.state).toBe("reported");
      expect(bNow.decision).toBe("needs-decision");
      expect(bNow.attempts).toHaveLength(1);
      expect(bNow.attempts[0].checkFailure).toContain("Contains check failed");
      bridge.reconcile();
      expect(currentTask("b").attempts).toHaveLength(1);
      expect(() => bridge.accept("o", "b", ["independent reviewer accepted old report"])).toThrow(/Frozen checks failed/);
      expect(currentTask("b").state).toBe("reported");
      expect(ledger.getAttempt(attemptB1).accepted).toBe(0);

      // Trusted authorization grants one bounded writable rework attempt.
      mutateTask("b", t => {
        t.rework = { budget: 1, used: 0, decisionId: "d1", authorizedAt: Date.now() };
        t.state = "ready";
        delete t.decision; delete t.waitReason;
      });
      bridge.reconcile();
      bNow = currentTask("b");
      expect(bNow.attempts).toHaveLength(2);
      expect(bNow.rework?.used).toBe(1);
      expect(bNow.attempts[0].report).toBe("B OLD REPORT");
      expect(bNow.attempts[0].checkFailure).toContain("Contains check failed");
      const attemptB2 = bNow.attempts[1].callId;
      expect(attemptB2).not.toBe(attemptB1);
      // The second attempt also fails its check; exhausted budget blocks automatic retry.
      ledger.bind(attemptB2, generation, "childB2"); ledger.start(attemptB2, generation);
      ledger.recordResult(attemptB2, generation, "childB2", attemptB2, JSON.stringify({ status: "completed", outcome: "executed", result: "B SECOND REPORT" }));
      ledger.confirmStopped(attemptB2, "confirmed");
      bridge.reconcile();
      bNow = currentTask("b");
      expect(bNow.state).toBe("reported");
      expect(bNow.attempts).toHaveLength(2);
      expect(bNow.decision).toBe("needs-decision");
      expect(bNow.waitReason).toMatch(/budget exhausted/i);
      expect(bNow.attempts[1].checkFailure).toContain("Contains check failed");
      expect(currentTask("a").attempts).toHaveLength(1);
      expect(ledger.getAttempt(attemptA1).accepted).toBe(1);

      // Even a ready flag cannot bypass an exhausted rework budget.
      mutateTask("b", t => {
        t.rework = { budget: 1, used: 1, decisionId: "d1", authorizedAt: Date.now() };
        t.state = "ready"; delete t.decision; delete t.waitReason;
      });
      bridge.reconcile();
      bNow = currentTask("b");
      expect(bNow.attempts).toHaveLength(2);
      expect(bNow.state).toBe("reported");
      expect(bNow.decision).toBe("needs-decision");
      expect(bNow.waitReason).toMatch(/budget exhausted/i);

      // A fresh trusted authorization allows a third attempt; only the latest evidence can accept.
      mutateTask("b", t => {
        t.rework = { budget: 1, used: 0, decisionId: "d2", authorizedAt: Date.now() };
        t.state = "ready"; delete t.decision; delete t.waitReason;
      });
      bridge.reconcile();
      bNow = currentTask("b");
      expect(bNow.attempts).toHaveLength(3);
      const attemptB3 = bNow.attempts[2].callId;
      ledger.bind(attemptB3, generation, "childB3"); ledger.start(attemptB3, generation);
      writeFileSync(path.join(dir, "b-proof.txt"), "good");
      ledger.recordResult(attemptB3, generation, "childB3", attemptB3, JSON.stringify({ status: "completed", outcome: "executed", result: "B NEW REPORT" }));
      ledger.confirmStopped(attemptB3, "confirmed");
      bridge.reconcile();
      bNow = currentTask("b");
      expect(bNow.state).toBe("accepted");
      expect(bNow.attempts).toHaveLength(3);
      expect(bNow.attempts[0].checkFailure).toContain("Contains check failed");
      expect(bNow.attempts[0].evidence).toBeUndefined();
      expect(bNow.attempts[1].checkFailure).toContain("Contains check failed");
      expect(bNow.attempts[1].evidence).toBeUndefined();
      expect(bNow.attempts[2].evidence?.[0]).toContain("sha256=");
      expect(bNow.attempts[2].evidence?.[0]).not.toContain("B OLD REPORT");
      expect(ledger.getAttempt(attemptB1).accepted).toBe(0);
      expect(ledger.getAttempt(attemptB2).accepted).toBe(0);
      expect(ledger.getAttempt(attemptB3).accepted).toBe(1);
      // Accepted A is never rerun during any rework round.
      expect(currentTask("a").attempts).toHaveLength(1);
      expect(currentTask("a").state).toBe("accepted");
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("blocks rework when the previous writer stop is unknown even with authorization and budget", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-rework-unknown-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner"), api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    writeFileSync(path.join(dir, "proof.txt"), "bad");
    const t = task("t", "ready"); t.claims = [{ path: "proof.txt", mode: "write" }];
    t.acceptance = ["proof"]; t.checks = [{ kind: "contains", file: "proof.txt", text: "good" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [t] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation);
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      let now = workflows.getState("s", "o").swarm!.tasks[0];
      const first = now.attempts[0].callId;
      ledger.bind(first, generation, "child"); ledger.start(first, generation);
      ledger.recordResult(first, generation, "child", first, JSON.stringify({ status: "completed", outcome: "executed", result: "OLD REPORT" }));
      // Stop is NOT confirmed: ledger row stopped=0.
      expect(ledger.getAttempt(first).stopped).toBe(0);
      bridge.reconcile();
      now = workflows.getState("s", "o").swarm!.tasks[0];
      expect(now.state).toBe("reported");
      expect(now.decision).toBe("unknown");
      expect(now.attempts[0].checkFailure).toMatch(/stop not confirmed/i);
      // Authorization and budget exist, yet the unconfirmed previous stop blocks a new writer attempt.
      const state = workflows.getState("s", "o");
      state.swarm!.tasks[0].rework = { budget: 1, used: 0, decisionId: "d", authorizedAt: Date.now() };
      state.swarm!.tasks[0].state = "ready";
      delete state.swarm!.tasks[0].decision; delete state.swarm!.tasks[0].waitReason;
      workflows.replace(state, state.generation);
      bridge.reconcile();
      now = workflows.getState("s", "o").swarm!.tasks[0];
      expect(now.attempts).toHaveLength(1);
      expect(now.state).toBe("reported");
      expect(now.decision).toBe("unknown");
      expect(now.waitReason).toMatch(/stop is not confirmed/i);
      expect(ledger.getAttempt(first).stopped).toBe(0);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("R04: recovers a durable acceptance committed before workflow unlock after reopening a new controller, without re-accepting or double dispatching", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-r04-unlock-"));
    const file = path.join(dir, "ledger.sqlite");
    let ledger = new ForgeLedger(file);
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const g1 = ledger.acquireControl("r", "owner1"), api = { on: vi.fn() } as any;
    const workflows1 = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows1.attach(ledger, "r", g1, "s");
    const first = task("first", "reported"), next = task("next", "ready", ["first"]);
    first.claims = []; next.claims = []; first.acceptance = ["proof"];
    first.attempts = [{ number: 1, callId: "call-r04", childId: "child", agent: "Explore", status: "reported", report: "worker report" }];
    workflows1.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [first, next] } });
    authorizeFixture(workflows1, api, dir);
    const taskKey = JSON.stringify(["o", "first"]);
    ledger.reserve({ runId: "r", taskId: taskKey, attempt: 1, dispatchId: "call-r04", generation: g1 }, []);
    ledger.bind("call-r04", g1, "child"); ledger.start("call-r04", g1);
    ledger.recordResult("call-r04", g1, "child", "receipt-r04", JSON.stringify({ status: "completed", outcome: "executed", result: "worker report" }));
    ledger.confirmStopped("call-r04", "confirmed");
    // Crash boundary: durable acceptance exists, workflow state still says reported.
    ledger.accept("call-r04", g1, ["independent verification"], "r");
    const acceptedByBefore = ledger.getAttempt("call-r04").accepted_by_generation;
    ledger.releaseControl("r", "owner1", g1); ledger.close();

    ledger = new ForgeLedger(file);
    const g2 = ledger.acquireControl("r", "owner2");
    expect(g2).toBeGreaterThan(g1);
    const workflows2 = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows2.attach(ledger, "r", g2, "s");
    expect(workflows2.getState("s", "o").swarm!.tasks.map(t => t.state)).toEqual(["reported", "ready"]);
    const manager = new AgentManager(undefined, 10); manager.setPersistence(ledger, "r", g2);
    const bridge = new WorkflowReconciler(api, manager, workflows2, ledger, "r", g2, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      const recovered = workflows2.getState("s", "o").swarm!.tasks;
      expect(recovered.map(t => t.state)).toEqual(["accepted", "running"]);
      expect(recovered[0].attempts[0].evidence).toEqual(["independent verification"]);
      expect(recovered[1].attempts).toHaveLength(1);
      const row = ledger.getAttempt("call-r04");
      expect(row.accepted).toBe(1);
      expect(row.evidence).toBe(JSON.stringify(["independent verification"]));
      expect(row.accepted_by_generation).toBe(acceptedByBefore);
      // Replaying acceptance and reconciliation does not re-accept or dispatch twice.
      bridge.accept("o", "first", ["independent verification"]);
      bridge.reconcile();
      expect(workflows2.getState("s", "o").swarm!.tasks[1].attempts).toHaveLength(1);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("R04: after restart, an uncommitted acceptance is freshly verified once and unlocks the dependent exactly once", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-r04-commit-"));
    const file = path.join(dir, "ledger.sqlite");
    let ledger = new ForgeLedger(file);
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const g1 = ledger.acquireControl("r", "owner1"), api = { on: vi.fn() } as any;
    const workflows1 = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows1.attach(ledger, "r", g1, "s");
    const first = task("first", "reported"), next = task("next", "ready", ["first"]);
    first.claims = []; next.claims = []; first.acceptance = ["proof"];
    first.attempts = [{ number: 1, callId: "call-r04b", childId: "child", agent: "Explore", status: "reported", report: "worker report" }];
    workflows1.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [first, next] } });
    authorizeFixture(workflows1, api, dir);
    ledger.reserve({ runId: "r", taskId: JSON.stringify(["o", "first"]), attempt: 1, dispatchId: "call-r04b", generation: g1 }, []);
    ledger.bind("call-r04b", g1, "child"); ledger.start("call-r04b", g1);
    ledger.recordResult("call-r04b", g1, "child", "receipt-r04b", JSON.stringify({ status: "completed", outcome: "executed", result: "worker report" }));
    ledger.confirmStopped("call-r04b", "confirmed");
    // Crash before any acceptance was committed.
    expect(ledger.getAttempt("call-r04b").accepted).toBe(0);
    ledger.releaseControl("r", "owner1", g1); ledger.close();

    ledger = new ForgeLedger(file);
    const g2 = ledger.acquireControl("r", "owner2");
    const workflows2 = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows2.attach(ledger, "r", g2, "s");
    const manager = new AgentManager(undefined, 10); manager.setPersistence(ledger, "r", g2);
    const bridge = new WorkflowReconciler(api, manager, workflows2, ledger, "r", g2, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      expect(workflows2.getState("s", "o").swarm!.tasks.map(t => t.state)).toEqual(["reported", "ready"]);
      expect(ledger.getAttempt("call-r04b").accepted).toBe(0);
      bridge.accept("o", "first", ["fresh independent verification"]);
      const after = workflows2.getState("s", "o").swarm!.tasks;
      expect(after.map(t => t.state)).toEqual(["accepted", "running"]);
      expect(after[1].attempts).toHaveLength(1);
      const row = ledger.getAttempt("call-r04b");
      expect(row.accepted).toBe(1);
      expect(row.accepted_by_generation).toBe(g2);
      expect(row.evidence).toBe(JSON.stringify(["fresh independent verification"]));
      expect(() => bridge.accept("o", "first", ["different evidence"])).toThrow(/different evidence/);
      bridge.reconcile();
      expect(workflows2.getState("s", "o").swarm!.tasks[1].attempts).toHaveLength(1);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("records a dispatch failure without executing or retrying it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-bridge-fail-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner");
    const api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true, verifyDecision: decision => decision.id === "fixture-run" && decision.action === "run" });
    workflows.attach(ledger, "r", generation, "s");
    const invalid = task("invalid", "ready"); invalid.claims = [{ path: "missing-read.txt", mode: "read" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [invalid] } });
    authorizeFixture(workflows, api, dir);
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation);
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      await new Promise(r => setTimeout(r, 20));
      bridge.reconcile();
      const result = workflows.getState("s", "o").swarm!.tasks[0];
      expect(result.state).toBe("failed");
      expect(result.attempts).toHaveLength(1);
      expect(result.attempts[0].report).toMatch(/existing regular file/);
    } finally { manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
