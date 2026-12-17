import { describe, expect, it, vi } from "vitest";
vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(() => new Promise(() => {})),
  resumeAgent: vi.fn(),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(message: string, public readonly code: string, public readonly context?: Record<string, unknown>) {
      super(message); this.name = "AgentRunnerError";
    }
  },
}));
import { reconcileSwarm, WorkflowReconciler } from "../src/forge/reconcile.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { ForgeLedger } from "../src/forge/ledger.js";
import { AgentManager } from "../src/agent-manager.js";
import { registerAgents } from "../src/agent-types.js";
import { linkSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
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

describe("durable workflow manager bridge", () => {
  it("dispatches via the real manager and unlocks only after independent acceptance", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-bridge-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner");
    const api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true });
    workflows.attach(ledger, "r", generation, "s");
    const first = task("first", "ready"), next = task("next", "ready", ["first"]);
    mkdirSync(path.join(dir, "ActualCase")); writeFileSync(path.join(dir, "ActualCase", "File.ts"), "fixture");
    first.claims = [{ path: "ActualCase/File.ts", mode: "read" }];
    next.claims = [{ path: "ActualCase/File.ts", mode: "read" }];
    first.acceptance = ["verified"];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 2, state: "active", ownedChildren: [], tasks: [first, next] } });
    registerAgents(new Map());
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
      ledger.recordResult(id, generation, "child", id, JSON.stringify({ status: "completed", result: "worker report", background: true }));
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
    const workflows = registerWorkflows(api, { verifySnapshot: () => true });
    workflows.attach(ledger, "r", generation, "s");
    const first = task("first", "ready"), next = task("next", "ready", ["first"]);
    writeFileSync(path.join(dir, "result.txt"), "not yet");
    first.claims = [{ path: "result.txt", mode: "write" }];
    next.claims = [{ path: "result.txt", mode: "read" }];
    first.acceptance = ["result has expected content"];
    first.checks = [{ kind: "contains", file: "result.txt", text: "verified" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 2, state: "active", ownedChildren: [], tasks: [first, next] } });
    registerAgents(new Map());
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation); 
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      bridge.reconcile();
      const id = workflows.getState("s", "o").swarm!.tasks[0].attempts[0].callId;
      expect(ledger.getAttempt(id).state).toBe("reserved");
      ledger.bind(id, generation, "child"); ledger.start(id, generation);
      ledger.recordResult(id, generation, "child", id, JSON.stringify({ status: "completed", result: "untrusted report" }));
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
      writeFileSync(path.join(dir, "result.txt"), "verified");
      bridge.reconcile();
      const tasks = workflows.getState("s", "o").swarm!.tasks;
      expect(tasks.map(t => t.state)).toEqual(["accepted", "running"]);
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
    const workflows = registerWorkflows(api, { verifySnapshot: () => true });
    workflows.attach(ledger, "r", generation, "s");
    const first = task("first", "ready"); first.claims = [{ path: "proof.txt", mode: "read" }];
    first.acceptance = ["proof"]; first.checks = [{ kind: "contains", file: "proof.txt", text: "good" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [first] } });
    registerAgents(new Map());
    const manager = new AgentManager(); manager.setPersistence(ledger, "r", generation); 
    const bridge = new WorkflowReconciler(api, manager, workflows, ledger, "r", generation, "s", { cwd: dir } as any);
    try {
      writeFileSync(path.join(dir, "proof.txt"), "bad"); bridge.reconcile();
      const id = workflows.getState("s", "o").swarm!.tasks[0].attempts[0].callId;
      ledger.bind(id, generation, "child1"); ledger.start(id, generation);
      ledger.recordResult(id, generation, "child1", id, JSON.stringify({ status: "completed", result: "report 1" }));
      bridge.reconcile();
      expect(workflows.getState("s", "o").swarm!.tasks[0].attempts).toHaveLength(1);
      ledger.confirmStopped(id, "confirmed"); bridge.reconcile();
      let result = workflows.getState("s", "o").swarm!.tasks[0];
      expect(result.attempts).toHaveLength(2); expect(result.attempts[0].report).toBe("report 1");
      expect(result.attempts[0].checkFailure).toContain("Contains check failed");
      const second = result.attempts[1].callId;
      ledger.bind(second, generation, "child2"); ledger.start(second, generation);
      ledger.recordResult(second, generation, "child2", second, JSON.stringify({ status: "completed", result: "report 2" }));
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
    const workflows = registerWorkflows(api, { verifySnapshot: () => true });
    workflows.attach(ledger, "r", generation, "s");
    mkdirSync(path.join(dir, "dir-claim"));
    const missing = task("missing", "ready"); missing.claims = [{ path: "dir-claim", mode: "write" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [missing] } });
    registerAgents(new Map());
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

  it("records a dispatch failure without executing or retrying it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-bridge-fail-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner");
    const api = { on: vi.fn() } as any;
    const workflows = registerWorkflows(api, { verifySnapshot: () => true });
    workflows.attach(ledger, "r", generation, "s");
    const invalid = task("invalid", "ready"); invalid.claims = [{ path: "missing-read.txt", mode: "read" }];
    workflows.bind({ session: "s", object: "o", generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [], swarm: { version: 1, runId: "r", owner: "s", objective: "x", revision: 0, seats: 1, state: "active", ownedChildren: [], tasks: [invalid] } });
    registerAgents(new Map());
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
