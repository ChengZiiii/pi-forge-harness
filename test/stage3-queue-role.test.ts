import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentManager } from "../src/agent-manager.js";
import { ForgeLedger } from "../src/forge/ledger.js";
import { registerAgents } from "../src/agent-types.js";
import { registerRpcHandlers } from "../src/cross-extension-rpc.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(message: string, public readonly code: string, public readonly context?: Record<string, unknown>) {
      super(message); this.name = "AgentRunnerError";
    }
  },
}));
vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
}));
import { runAgent } from "../src/agent-runner.js";

const directories: string[] = [];
afterEach(() => {
  vi.mocked(runAgent).mockReset();
  registerAgents(new Map());
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function deferredRun() {
  const pending: Array<() => void> = [];
  const starts: Promise<void>[] = [];
  vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, _prompt: any, options: any) => {
    const session = { sessionId: options.agentId, dispose: vi.fn() } as any;
    const started = Promise.resolve<void>(options.onBeforePrompt?.(session));
    starts.push(started);
    const finish = new Promise<void>(resolve => { pending.push(resolve); });
    return Promise.all([started, finish]).then(() => {
      options.onToolActivity?.({ type: "start", toolName: "read", toolCallId: "c1" });
      options.onToolActivity?.({ type: "end", toolName: "read", toolCallId: "c1" });
      return { responseText: "done", session, aborted: false, steered: false };
    });
  });
  return { ready: () => Promise.all(starts), finishNext: () => pending.shift()?.(), size: () => pending.length };
}

function setup(roleConfig: any = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "forge-stage3-queue-"));
  directories.push(dir);
  const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
  ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
  const generation = ledger.acquireControl("r", "owner");
  const manager = new AgentManager();
  manager.setPersistence(ledger, "r", generation);
  manager.setMaxConcurrent(3);
  registerAgents(new Map([
    ["custom-worker", { name: "custom-worker", builtinToolNames: ["read", "write"], extensions: false, skills: false, systemPrompt: "v1 prompt", ...roleConfig } as any],
  ]));
  const pi = {} as any;
  const ctx = { cwd: dir } as any;
  return { dir, ledger, manager, pi, ctx };
}

describe("stage3 capacity, queue and role snapshots", () => {
  it("admits at most three background seats, keeps the fourth queued without an attempt, and honors pause/cancel", async () => {
    const { ledger, manager, pi, ctx } = setup();
    const run = deferredRun();
    try {
      const ids = [1, 2, 3, 4].map(n => manager.spawn(pi, ctx, "custom-worker", `task ${n}`, { description: `t${n}`, isBackground: true }));
      expect(run.size()).toBe(3);
      const queued = manager.getRecord(ids[3])!;
      expect(queued.status).toBe("queued");
      expect(queued.waitReason).toMatch(/capacity limit reached \(3\/3/);
      expect(ledger.attemptsForRun("r").find(a => a.dispatch_id === ids[3])).toBeUndefined();
      expect(ledger.attemptsForRun("r").map(a => a.dispatch_id)).not.toContain(ids[3]);
      const request = ledger.getRequest("r", ids[3]) as any;
      expect(request.state).toBe("queued");
      expect(request.reason).toMatch(/capacity/);

      await run.ready();
      // Pause: completing a running seat must not start the waiting request.
      manager.stopDispatch();
      run.finishNext();
      await manager.getRecord(ids[0])!.promise;
      await new Promise(r => setTimeout(r, 20));
      expect(manager.getRecord(ids[3])!.status).toBe("queued");
      expect(run.size()).toBe(2);
      manager.enableDispatch();
      await new Promise(r => setTimeout(r, 20));
      expect(manager.getRecord(ids[3])!.status).toBe("running");
      expect(run.size()).toBe(3);
      expect(ledger.attemptsForRun("r").find(a => a.dispatch_id === ids[3])).toBeDefined();

      // Cancel another queued request: it must never start and records cancellation.
      const fifth = manager.spawn(pi, ctx, "custom-worker", "task 5", { description: "t5", isBackground: true });
      expect(manager.getRecord(fifth)!.status).toBe("queued");
      expect(manager.abort(fifth)).toBe(true);
      expect(manager.getRecord(fifth)!.status).toBe("stopped");
      expect(manager.getRecord(fifth)!.waitReason).toBeUndefined();
      const cancelled = ledger.getRequest("r", fifth) as any;
      expect(cancelled.state).toBe("cancelled");
      expect(ledger.attemptsForRun("r").find(a => a.dispatch_id === fifth)).toBeUndefined();
      expect(run.size()).toBe(3);

      while (run.size()) { run.finishNext(); await new Promise(r => setTimeout(r, 5)); }
      await manager.waitForAll();
    } finally {
      manager.dispose(); ledger.close();
    }
  });

  it("captures a trusted role snapshot and rejects a queued request whose role changed instead of silently swapping", async () => {
    const { ledger, manager, pi, ctx } = setup({ model: "fixture/model", thinking: "off", builtinToolNames: ["read", "write"] });
    const run = deferredRun();
    try {
      const ids = [1, 2, 3, 4].map(n => manager.spawn(pi, ctx, "custom-worker", `task ${n}`, { description: `t${n}`, isBackground: true }));
      const queued = manager.getRecord(ids[3])!;
      expect(queued.roleSnapshot?.roleName).toBe("custom-worker");
      expect(queued.roleSnapshot?.model).toBe("fixture/model");
      expect(queued.roleSnapshot?.reasoning).toBe("off");
      expect(queued.roleSnapshot?.tools).toEqual(["read", "write"]);
      expect(queued.roleSnapshot?.extensions).toBe(false);
      expect(queued.roleSnapshot?.skills).toBe(false);
      expect(queued.roleSnapshot?.digest).toMatch(/^[a-f0-9]{64}$/);

      registerAgents(new Map([
        ["custom-worker", { name: "custom-worker", builtinToolNames: ["read", "write"], extensions: false, skills: false, systemPrompt: "v2 prompt", model: "fixture/model", thinking: "off" } as any],
      ]));
      run.finishNext();
      await expect(manager.getRecord(ids[3])!.promise).rejects.toThrow(/changed after queueing/);
      expect(manager.getRecord(ids[3])!.status).toBe("error");
      expect(manager.getRecord(ids[3])!.error).toMatch(/changed after queueing/);
      expect(ledger.attemptsForRun("r").find(a => a.dispatch_id === ids[3])).toBeUndefined();
      const request = ledger.getRequest("r", ids[3]) as any;
      expect(request.state).toBe("rejected");
      expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
    } finally {
      manager.dispose(); ledger.close();
    }
  });

  it("records the approved role snapshot in durable task metadata", async () => {
    const { ledger, manager, pi, ctx } = setup({ model: "fixture/model", thinking: "off" });
    const run = deferredRun();
    try {
      const id = manager.spawn(pi, ctx, "custom-worker", "single", { description: "single", isBackground: true });
      run.finishNext();
      await manager.getRecord(id)!.promise;
      const task = ledger.getTask("r", id);
      expect(task).toBeTruthy();
      const parsed = JSON.parse(task!);
      expect(parsed.role.roleName).toBe("custom-worker");
      expect(parsed.role.source).toBe("builtin");
      expect(parsed.role.model).toBe("fixture/model");
      expect(parsed.role.reasoning).toBe("off");
      expect(parsed.role.tools).toEqual(["read", "write"]);
      expect(parsed.role.skills).toBe(false);
      expect(parsed.role.extensions).toBe(false);
      expect(parsed.role.digest).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      manager.dispose(); ledger.close();
    }
  });

  it("enforces session ownership for RPC stop without affecting same-session cancellation", async () => {
    const { ledger, manager, pi, ctx } = setup();
    deferredRun();
    try {
      const id = manager.spawn(pi, ctx, "custom-worker", "work", { description: "work", isBackground: true });
      expect(manager.ownsAgent(id, ctx)).toBe(true);
      expect(manager.ownsAgent(id, { cwd: "/other" } as any)).toBe(false);
      const handlers = new Map<string, (data: any) => void>();
      const events = {
        on: (event: string, handler: (data: any) => void) => { handlers.set(event, handler); return () => handlers.delete(event); },
        emit: (event: string, data: any) => { handlers.get(event)?.(data); },
      };
      let currentCtx: any = { cwd: "/other" };
      const rpc = registerRpcHandlers({
        events, pi, getCtx: () => currentCtx, manager: manager as any,
        authProvider: () => ({ extensionId: "test-ext" }),
        rateLimit: { windowMs: 60000, maxPerWindow: 100 },
      } as any);
      const replies: any[] = [];
      events.on("subagents:rpc:stop:reply:r1", (reply: any) => replies.push(reply));
      events.emit("subagents:rpc:stop", { requestId: "r1", agentId: id, authContext: { extensionId: "test-ext" } });
      await new Promise(r => setTimeout(r, 10));
      expect(replies[0]?.success).toBe(false);
      expect(replies[0]?.error).toMatch(/different session/);
      expect(manager.getRecord(id)!.status).toBe("running");
      currentCtx = ctx;
      events.on("subagents:rpc:stop:reply:r2", (reply: any) => replies.push(reply));
      events.emit("subagents:rpc:stop", { requestId: "r2", agentId: id, authContext: { extensionId: "test-ext" } });
      await new Promise(r => setTimeout(r, 10));
      expect(replies[1]?.success).toBe(true);
      Object.values(rpc).forEach(unsub => unsub());
    } finally {
      manager.dispose(); ledger.close();
    }
  });

  it("runs a per-spawn preStartCheck at dequeue and rejects drift without starting", async () => {
    const { ledger, manager, pi, ctx } = setup();
    const run = deferredRun();
    try {
      let blocked: string | void;
      const ids = [1, 2, 3].map(n => manager.spawn(pi, ctx, "custom-worker", `task ${n}`, { description: `t${n}`, isBackground: true }));
      const fourth = manager.spawn(pi, ctx, "custom-worker", "task 4", {
        description: "t4",
        isBackground: true,
        preStartCheck: () => blocked,
      });
      expect(manager.getRecord(fourth)!.status).toBe("queued");
      blocked = "role content changed before dispatch";
      run.finishNext();
      await expect(manager.getRecord(fourth)!.promise).rejects.toThrow(/role content changed before dispatch/);
      expect(manager.getRecord(fourth)!.status).toBe("error");
      expect(manager.getRecord(fourth)!.error).toMatch(/role content changed before dispatch/);
      expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(3);
      expect(ledger.attemptsForRun("r").find(a => a.dispatch_id === fourth)).toBeUndefined();
      expect((ledger.getRequest("r", fourth) as any).state).toBe("rejected");
      // Remaining running seats still drain normally.
      while (run.size()) { run.finishNext(); await new Promise(r => setTimeout(r, 5)); }
      await Promise.all(ids.map(id => manager.getRecord(id)!.promise));
    } finally {
      manager.dispose(); ledger.close();
    }
  });
});
