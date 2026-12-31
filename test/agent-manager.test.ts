import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { saveGlobalPermissionMode, saveProjectPermissionMode } from "../src/forge/permission-settings.js";
import { clearTrustedProjectRoot, setTrustedProjectRoot } from "../src/project-trust.js";
import { AgentManager } from "../src/agent-manager.js";
import { createAgentTool } from "../src/tools/agent.js";
import { resolveOwnerPermission } from "../src/forge/permission-gate.js";
import type { AgentRecord } from "../src/types.js";
import { ForgeLedger, canonicalClaimPath } from "../src/forge/ledger.js";
import { clearSessionPermissionState, setSessionApprovalMemory, setSessionPermissionOverride } from "../src/forge/permission-mode.js";
import { registerAgents } from "../src/agent-types.js";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { boundedBash } from "../src/forge/shell/tool.js";

vi.mock("../src/agent-runner.js", () => ({
  getDefaultMaxTurns: () => 10,
  normalizeMaxTurns: (value: number) => value,
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(
      message: string,
      public readonly code: string,
      public readonly context?: Record<string, unknown>,
    ) {
      super(message);
      this.name = "AgentRunnerError";
    }
  },
}));

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";

const mockPi = {} as any;
const mockCtx = { cwd: "/tmp" } as any;

const mockSession = () => ({ dispose: vi.fn() } as any);

const resolvedRun = () =>
  vi.mocked(runAgent).mockResolvedValue({
    responseText: "done",
    session: mockSession(),
    aborted: false,
    steered: false,
  });

describe("dispatch fencing", () => {
  it("rejects new dispatch after shutdown fencing", () => {
    const manager = new AgentManager();
    try {
      manager.stopDispatch();
      expect(() => manager.spawn(mockPi, mockCtx, "Explore", "test", { description: "test" })).toThrow("Dispatch is disabled");
      expect(runAgent).not.toHaveBeenCalled();
    } finally { manager.dispose(); }
  });
});

describe("durable manager dispatch", () => {
  it.each(["idle", "busy", "retrying", "unknown", "unfinished", "aborted"])("keeps provider failure separate from stop evidence: %s", async kind => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-provider-stop-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    const manager = new AgentManager();
    try {
      ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
      manager.setPersistence(ledger, "r", ledger.acquireControl("r", "owner"));
      registerAgents(new Map([["test-writer", { name: "test-writer", builtinToolNames: ["read", "write"], extensions: false, skills: false } as any]]));
      vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, options: any) => {
        const session = { sessionId: options.agentId, dispose: vi.fn(),
          isIdle: kind === "unknown" ? undefined : kind !== "busy", isRetrying: kind === "retrying" } as any;
        options.onBeforePrompt(session);
        if (kind === "unfinished") options.onToolActivity({ type: "start", toolName: "write", toolCallId: "call" });
        return { session, responseText: "provider failed", error: "400 fixture", aborted: kind === "aborted", steered: false } as any;
      });
      const id = manager.spawn(mockPi, { cwd: dir } as any, "test-writer", "test", { description: "test", claims: [{ path: path.join(dir, "one"), mode: "write" }] });
      await manager.getRecord(id)!.promise;
      expect(manager.getRecord(id)?.status).toBe("error");
      const row = ledger.getAttempt(id);
      expect(row).toMatchObject({ state: "reported", accepted: 0, stopped: kind === "idle" ? 1 : 0 });
      if (kind === "idle") expect(row.stop_evidence).toContain("Pi idle and not retrying");
      else expect(row.observation_reason).toBeTruthy();
    } finally { registerAgents(new Map()); manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it.each(["write", "bash", "unfinished", "abort"])("tracks %s before releasing writable claims", async (kind) => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-manager-writes-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "owner");
    const manager = new AgentManager();
    manager.setPersistence(ledger, "r", generation);
    registerAgents(new Map([["test-writer", { name: "test-writer", builtinToolNames: ["read", "write", "bash"], extensions: false, skills: false } as any]]));
    try {
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
        const session = { sessionId: options.agentId, dispose: vi.fn() } as any;
        options.onBeforePrompt(session);
        const toolName = kind === "bash" ? "bash" : "write";
        options.onToolActivity({ type: "start", toolName, toolCallId: "call" });
        if (kind !== "unfinished") options.onToolActivity({ type: "end", toolName, toolCallId: "call" });
        return { responseText: "done", session, aborted: kind === "abort", steered: false } as any;
      });
      const id = manager.spawn(mockPi, { cwd: dir } as any, "test-writer", "test", { description: "test", claims: [{path: path.join(dir, "one"), mode: "write"}] });
      await manager.getRecord(id)!.promise;
      const attempt = ledger.getAttempt(id);
      if (kind === "write") {
        expect(attempt.stopped).toBe(1);
        expect(attempt.stop_evidence).toContain("observed");
        const next = manager.spawn(mockPi, { cwd: dir } as any, "test-writer", "next", { description: "next" });
        await manager.getRecord(next)!.promise;
      } else {
        expect(attempt.stopped).toBe(0);
        expect(attempt.observation_reason).toBeTruthy();
        const nextId = manager.spawn(mockPi, { cwd: dir } as any, "test-writer", "next", { description: "next", claims: [{path: path.join(dir, "other"), mode: "write"}] });
        await expect(manager.getRecord(nextId)!.promise).rejects.toThrow(/conflict/);
        const since = attempt.unknown_since as number;
        expect(ledger.observation(id, since + 59_999).state).toBe("unknown");
        expect(ledger.observation(id, since + 60_000)).toMatchObject({ state: "blocked", recovery: expect.stringContaining("confirmStopped") });
        expect(ledger.getAttempt(id).stopped).toBe(0);
      }
    } finally { registerAgents(new Map()); manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("reserves before runner and persists receipt before notification", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-manager-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "test-owner");
    let manager!: AgentManager;
    try {
      manager = new AgentManager(record => {
        expect(ledger.pending("r").map(r => r.receipt_id)).toContain(record.id);
      });
      manager.setPersistence(ledger, "r", generation);
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
        expect(ledger.getAttempt(options.agentId).state).toBe("reserved");
        const session = { sessionId: "child", dispose: vi.fn() } as any;
        options.onBeforePrompt(session);
        expect(ledger.getAttempt(options.agentId).state).toBe("running");
        return { responseText: "done", session, aborted: false, steered: false } as any;
      });
      const id = manager.spawn(mockPi, { cwd: dir } as any, "Explore", "test", { description: "test", isBackground: true });
      await manager.getRecord(id)!.promise;
      expect(ledger.pending("r")).toHaveLength(1);
      const details = manager.delivery("call", "Agent", id)!;
      expect(ledger.pending("r")).toHaveLength(1);
      const result = { role: "toolResult", toolCallId: "call", toolName: "Agent", details };
      manager.observeDelivery({ ...result, toolCallId: "other" });
      manager.observeDelivery({ ...result, toolName: "get_subagent_result" });
      manager.observeDelivery({ ...result, details: { forgeReceipt: { token: "forged" } } });
      manager.observeDelivery({ ...result, isError: true });
      expect(ledger.pending("r")).toHaveLength(1);
      ledger.createRun({ runId: "other", project: dir, parentSession: "other" });
      manager.setPersistence(ledger, "other", 0);
      manager.observeDelivery(result);
      expect(ledger.pending("r")).toHaveLength(1);
      manager.clearPersistence();
      manager.setPersistence(ledger, "r", generation);
      expect(manager.recoveredResult(id)).toContain('"result":"done"');
      manager.observeDelivery(result);
      expect(ledger.pending("r")).toHaveLength(1);
      const recoveredDetails = manager.delivery("recovery-call", "get_subagent_result", id)!;
      manager.observeDelivery({ role: "toolResult", toolCallId: "recovery-call", toolName: "get_subagent_result", details: recoveredDetails });
      manager.observeDelivery(result);
      expect(ledger.pending("r")).toHaveLength(0);
      expect(ledger.getAttempt(id).stopped).toBe(1);
    } finally { manager?.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("AgentManager queued permission revalidation", () => {
  let dir: string;
  let agentDir: string;
  let manager: AgentManager | undefined;
  let originalAgentDirEnv: string | undefined;
  const sessionId = "queue-session";

  const runningResult = () => ({
    responseText: "done", session: mockSession(), aborted: false, steered: false,
  });

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "forge-queue-perm-"));
    agentDir = mkdtempSync(path.join(tmpdir(), "forge-queue-perm-agent-"));
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    clearSessionPermissionState(sessionId);
    vi.mocked(runAgent).mockReset();
  });

  afterEach(() => {
    vi.mocked(runAgent).mockReset();
    clearSessionPermissionState(sessionId);
    manager?.dispose();
    manager = undefined;
    if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  });

  function queueWithPendingFirst() {
    let resolveFirst!: (value: any) => void;
    let calls = 0;
    vi.mocked(runAgent).mockImplementation((() => {
      calls++;
      if (calls > 1) return Promise.resolve(runningResult());
      return new Promise(resolve => { resolveFirst = resolve; });
    }) as any);
    manager = new AgentManager();
    manager.setMaxConcurrent(1);
    return {
      get calls() { return calls; },
      cancelFirst() {
        resolveFirst(runningResult());
      },
    };
  }

  it.each(["host denial", "persisted denial", "project mode round trip"])("rejects a queued request after %s", async change => {
    const projectKey = canonicalClaimPath(dir);
    writeFileSync(path.join(agentDir, "forgeharness.json"), JSON.stringify({
      permission: {
        version: 2,
        global: "standard",
        projects: { [projectKey]: { mode: "yolo" } },
      },
    }));
    let trusted = true;
    const ctx = {
      cwd: dir,
      sessionManager: { getSessionId: () => sessionId },
      isProjectTrusted: () => trusted,
    } as any;
    const run = queueWithPendingFirst();
    const first = manager!.spawn(mockPi, ctx, "general-purpose", "run", { description: "run", isBackground: true });
    const queued = manager!.spawn(mockPi, ctx, "general-purpose", "queued", { description: "queued", isBackground: true });
    const queuedPromise = manager!.getRecord(queued)!.promise!;
    expect(manager!.getRecord(queued)!.status).toBe("queued");
    if (change === "host denial") trusted = false;
    else if (change === "persisted denial") new ProjectTrustStore(agentDir).set(dir, false);
    else {
      expect(saveProjectPermissionMode(dir, "standard", ctx)).toBe(true);
      expect(saveProjectPermissionMode(dir, "yolo", ctx)).toBe(true);
    }
    run.cancelFirst();
    await manager!.getRecord(first)!.promise;
    const rejection = await queuedPromise.then(() => undefined, (error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect(String((rejection as Error).message)).toMatch(change === "project mode round trip" ? /authorization epoch changed/ : /project trust changed/);
    expect(manager!.getRecord(queued)!.status).toBe("error");
    expect(run.calls).toBe(1);
  });

  it("rechecks owner trust for a running interactive Worker dispatched during persisted denial", async () => {
    let hostTrust = true;
    const model = { provider: "test", id: "offline", name: "Offline", reasoning: true };
    const ctx = {
      cwd: dir, mode: "tui", hasUI: true, isProjectTrusted: () => hostTrust,
      sessionManager: { getSessionId: () => sessionId }, model, modelRegistry: { getAvailable: () => [model] },
    } as any;
    expect(saveGlobalPermissionMode("yolo")).toBe(true);
    expect(saveProjectPermissionMode(dir, "readOnly", ctx)).toBe(true);
    const store = new ProjectTrustStore(agentDir);
    store.set(dir, false);
    const run = queueWithPendingFirst();
    const tool = createAgentTool({ pi: mockPi, manager, liveWidgets: {}, agentActivity: new Map() } as any);
    const pending = tool.execute("call", {
      subagent_type: "general-purpose", prompt: "run", description: "run", run_in_background: false,
    }, undefined, undefined, ctx);
    try {
      await vi.waitFor(() => expect(run.calls).toBe(1));
      const owner = vi.mocked(runAgent).mock.calls[0][3]!.permissionOwner!;
      expect(owner).toMatchObject({ sessionId, project: dir, projectTrusted: false });
      expect(resolveOwnerPermission(owner).mode).toBe("yolo");
      store.set(dir, true);
      expect(resolveOwnerPermission(owner).mode).toBe("readOnly");
      hostTrust = false;
      expect(resolveOwnerPermission(owner).mode).toBe("yolo");
      store.set(dir, null);
      hostTrust = true;
      expect(resolveOwnerPermission(owner).mode).toBe("readOnly");
      store.set(dir, false);
      expect(resolveOwnerPermission(owner).mode).toBe("yolo");
    } finally {
      if (run.calls) run.cancelFirst();
      await pending;
      registerAgents(new Map());
    }
  });

  it("keeps queued project YOLO when only the global default changes", async () => {
    const ctx = { cwd: dir, sessionManager: { getSessionId: () => sessionId }, isProjectTrusted: () => true } as any;
    setTrustedProjectRoot(dir);
    try {
      expect(saveProjectPermissionMode(dir, "yolo")).toBe(true);
      const run = queueWithPendingFirst();
      const first = manager!.spawn(mockPi, ctx, "general-purpose", "run", { description: "run", isBackground: true });
      const queued = manager!.spawn(mockPi, ctx, "general-purpose", "queued", { description: "queued", isBackground: true });
      const record = manager!.getRecord(queued)!;
      expect(record.status).toBe("queued");
      expect(saveGlobalPermissionMode("readOnly")).toBe(true);
      run.cancelFirst();
      await manager!.getRecord(first)!.promise;
      await record.promise;
      expect(record.status).toBe("completed");
      expect(run.calls).toBe(2);
    } finally {
      clearTrustedProjectRoot();
    }
  });

  it("rejects a queued request when its permission epoch/mode changes while it waits", async () => {
    const ctx = {
      cwd: dir,
      sessionManager: { getSessionId: () => sessionId },
    } as any;
    setSessionPermissionOverride(sessionId, "yolo");
    const run = queueWithPendingFirst();
    const first = manager!.spawn(mockPi, ctx, "general-purpose", "run", { description: "run", isBackground: true });
    const queued = manager!.spawn(mockPi, ctx, "general-purpose", "queued", { description: "queued", isBackground: true });
    const queuedPromise = manager!.getRecord(queued)!.promise!;
    expect(manager!.getRecord(queued)!.status).toBe("queued");
    setSessionPermissionOverride(sessionId, "readOnly");
    run.cancelFirst();
    await manager!.getRecord(first)!.promise;
    const rejection = await queuedPromise.then(() => undefined, (error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect(String((rejection as Error).message)).toMatch(/permission authorization epoch changed|permission mode changed after queueing/i);
    expect(manager!.getRecord(queued)!.status).toBe("error");
    expect(run.calls).toBe(1);
  });

  it("does not treat a session approval-memory toggle as a permission mode change", async () => {
    const ctx = {
      cwd: dir,
      sessionManager: { getSessionId: () => sessionId },
    } as any;
    setSessionApprovalMemory(sessionId, false);
    let resolveFirst!: (value: any) => void;
    let calls = 0;
    vi.mocked(runAgent).mockImplementation((() => {
      calls++;
      if (calls === 1) return new Promise(resolve => { resolveFirst = resolve; });
      return Promise.resolve(runningResult());
    }) as any);
    manager = new AgentManager();
    manager.setMaxConcurrent(1);
    const first = manager.spawn(mockPi, ctx, "general-purpose", "run", { description: "run", isBackground: true });
    const queued = manager.spawn(mockPi, ctx, "general-purpose", "queued", { description: "queued", isBackground: true });
    const queuedPromise = manager.getRecord(queued)!.promise!;
    expect(manager.getRecord(queued)!.status).toBe("queued");
    // Approval memory is not part of the mode/source/legacy/epoch guard.
    setSessionApprovalMemory(sessionId, true);
    resolveFirst(runningResult());
    await manager.getRecord(first)!.promise;
    await queuedPromise;
    expect(manager.getRecord(queued)!.status).toBe("completed");
    expect(calls).toBe(2);
  });
});

// Synthetic evidence pins the dormant manager validation gate. Current Bash
// execution never emits this token: Windows Job emptiness only proves Job
// membership, not that arbitrary command text did not delegate a writer.
describe("durable manager trusted foreground Bash settlement", () => {
  const bashEvidence = (attemptId: string, toolCallId = "bash-1", overrides: Record<string, unknown> = {}) => ({
    attemptId, toolCallId, owner: "forge", foreground: true, bounded: true, terminal: "settled",
    unknown: false, degraded: false, treeReclaimed: false, treeProof: "none",
    rootExitObserved: true,
    exitCode: 0, toolError: false,
    ...overrides,
  } as any);

  async function runCase(
    script: (options: any, helpers: { evidence: (toolCallId?: string, overrides?: Record<string, unknown>) => any; cwd: string }) => void | Promise<void>,
  ) {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-manager-bash-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "owner");
    const manager = new AgentManager();
    manager.setPersistence(ledger, "r", generation);
    registerAgents(new Map([["bash-worker", { name: "bash-worker", builtinToolNames: ["read", "write", "bash"], extensions: false, skills: false } as any]]));
    try {
      vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
        const session = { sessionId: options.agentId, dispose: vi.fn() } as any;
        options.onBeforePrompt(session);
        const binding = options.trustedBash;
        await script(options, {
          cwd: dir,
          evidence: (toolCallId = "bash-1", overrides = {}) =>
            bashEvidence(binding?.attemptId ?? "", toolCallId, overrides),
        });
        return { responseText: "done", session, aborted: false, steered: false } as any;
      });
      const id = manager.spawn(mockPi, { cwd: dir } as any, "bash-worker", "work", { description: "work" });
      await manager.getRecord(id)!.promise;
      return ledger.getAttempt(id);
    } finally {
      vi.mocked(runAgent).mockReset();
      registerAgents(new Map());
      manager.dispose();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("clears this attempt's Bash protection on exact trusted Forge foreground root-exit settlement with truthful treeProof none", async () => {
    const attempt = await runCase((options, { evidence }) => {
      options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      options.trustedBash.onSettlement(evidence("bash-1"));
      options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    });
    expect(attempt.stopped).toBe(1);
    expect(attempt.stop_evidence).toContain("observed");
  });

  it("accepts a degraded but root-exit-observed settlement without claiming whole-tree proof", async () => {
    const attempt = await runCase((options, { evidence }) => {
      options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      options.trustedBash.onSettlement(evidence("bash-1", { degraded: true }));
      options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    });
    expect(attempt.stopped).toBe(1);
    expect(attempt.stop_evidence).toContain("observed");
  });

  it("accepts a bounded stop settlement when root exit was observed and records stopRequested", async () => {
    const attempt = await runCase((options, { evidence }) => {
      options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      options.trustedBash.onSettlement(evidence("bash-1", { exitCode: 1, toolError: true, stopRequested: true }));
      options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    });
    expect(attempt.stopped).toBe(1);
    expect(attempt.stop_evidence).toContain("observed");
  });

  it("accepts a non-zero exit as terminal stop evidence without claiming command success", async () => {
    const attempt = await runCase((options, { evidence }) => {
      options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      options.trustedBash.onSettlement(evidence("bash-1", { exitCode: 7, toolError: true }));
      options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    });
    expect(attempt.stopped).toBe(1);
    expect(attempt.stop_evidence).toContain("observed");
  });

  it("accepts a post-processing tool error as terminal root-exit settlement with no whole-tree claim", async () => {
    const attempt = await runCase((options, { evidence }) => {
      options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      options.trustedBash.onSettlement(evidence("bash-1", { exitCode: 0, toolError: true }));
      options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    });
    expect(attempt.stopped).toBe(1);
    expect(attempt.stop_evidence).toContain("observed");
  });

  it.each([
    ["missing evidence / third-party same-name Bash", (o: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Unbounded or external tool observed: bash/],
    ["attempt mismatch", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { attemptId: "other-attempt" }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /does not match the current attempt/],
    ["tool call mismatch", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-other"));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /did not match an active Bash call/],
    ["background receipt rather than foreground settlement", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { foreground: false }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["unknown supervision outcome", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { unknown: true }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["root exit not observed", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { rootExitObserved: false }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["missing root exit observation", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { rootExitObserved: undefined }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["cancelled outcome without confirmed root exit", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { unknown: true, rootExitObserved: false }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["process tree not confirmed reclaimed", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { treeReclaimed: false, treeProof: "enforced-boundary" }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["treeReclaimed true without enforced-boundary proof", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { treeReclaimed: true, treeProof: "none" }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["unknown platform tree proof", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { treeProof: "posix-group" }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["legacy windows-job token is not accepted as proof", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { treeProof: "windows-job" }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["missing platform tree proof", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { treeProof: undefined }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["command-success terminal label instead of settlement", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { terminal: "completed" }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["missing terminal status", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { terminal: undefined }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["missing exit code", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { exitCode: null }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["non-integer exit code", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { exitCode: 7.5 }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["missing tool error flag", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { toolError: undefined }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["non-boolean tool error flag", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1", { toolError: "true" }));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Untrusted foreground Bash settlement evidence/],
    ["duplicate trusted settlement", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1"));
      o.trustedBash.onSettlement(h.evidence("bash-1"));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Duplicate trusted foreground Bash settlement/],
    ["tool call not ended", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1"));
    }, /Tool calls still active/],
    ["another active tool remains", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.onToolActivity({ type: "start", toolName: "read", toolCallId: "read-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1"));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Tool calls still active/],
    ["sequential tool call identity reuse", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1"));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1"));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Duplicate tool call identity in attempt: bash-1/],
    ["late replayed settlement after end", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1"));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1"));
    }, /did not match an active Bash call/],
    ["earlier ended external tool's sticky uncertainty", (o: any, h: any) => {
      o.onToolActivity({ type: "start", toolName: "webfetch", toolCallId: "web-1" });
      o.onToolActivity({ type: "end", toolName: "webfetch", toolCallId: "web-1" });
      o.onToolActivity({ type: "start", toolName: "bash", toolCallId: "bash-1" });
      o.trustedBash.onSettlement(h.evidence("bash-1"));
      o.onToolActivity({ type: "end", toolName: "bash", toolCallId: "bash-1" });
    }, /Unbounded or external tool observed: webfetch/],
  ])("keeps protection for %s", async (_label, script, expected) => {
    const attempt = await runCase(script as any);
    expect(attempt.stopped).toBe(0);
    expect(String(attempt.observation_reason)).toMatch(expected);
  });

  it.skipIf(process.platform !== "win32")("settles observed root exit for a real boundedBash on a native Windows shell without claiming whole-tree proof", async () => {
    const attempt = await runCase(async (options, { cwd }) => {
      const toolCtx = {
        cwd, hasUI: false, tools: [{ name: "bash" }],
        sessionManager: { getSessionId: () => "worker-sdk-order", getSessionFile: () => undefined },
      } as any;
      const tool = boundedBash(cwd, { parent: toolCtx, worker: "worker", trustedBash: options.trustedBash });
      options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "call-real" });
      const result = await tool.execute("call-real", { command: "printf real-sdk-order" }, undefined, undefined, toolCtx);
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ treeProof: "none", treeReclaimed: false, rootExitObserved: true });
      options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "call-real" });
    });
    // Root exit settles the foreground call; arbitrary Bash still makes no
    // whole-tree writer-quiescence claim.
    expect(attempt.stopped).toBe(1);
    expect(attempt.stop_evidence).toContain("observed");
  });

  it.skipIf(process.platform === "win32")("settles root exit when a detached POSIX descendant escapes, without claiming whole-tree proof", async () => {
    const attempt = await runCase(async (options, { cwd }) => {
      const childCode = [
        'const fs=require("node:fs");',
        'fs.appendFileSync("marker","x");',
        'let n=0;',
        'const t=setInterval(()=>{fs.appendFileSync("marker","x");if(++n>=200){clearInterval(t);process.exit(0);}},20);',
      ].join("");
      const parentScript = [
        'const { spawn } = require("node:child_process");',
        'const { writeFileSync } = require("node:fs");',
        `const child = spawn(process.execPath, ["-e", ${JSON.stringify(childCode)}], { detached: true, stdio: "ignore" });`,
        'writeFileSync("descendant.pid", String(child.pid));',
        "child.unref();",
      ].join("\n");
      writeFileSync(path.join(cwd, "detached.js"), parentScript);
      const toolCtx = {
        cwd, hasUI: false,
        sessionManager: { getSessionId: () => "worker-posix-detached", getSessionFile: () => undefined },
      } as any;
      const pidFile = path.join(cwd, "descendant.pid");
      let childPid: number | undefined;
      const readChildPid = () => {
        try {
          const pid = Number(readFileSync(pidFile, "utf8"));
          return Number.isInteger(pid) && pid > 0 ? pid : undefined;
        } catch { return undefined; }
      };
      const cleanup = () => {
        childPid ??= readChildPid();
        if (childPid !== undefined) {
          try { process.kill(childPid, "SIGKILL"); } catch { /* already exited */ }
        }
      };
      try {
        options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "call-detached" });
        const tool = boundedBash(cwd, { parent: toolCtx, worker: "worker", trustedBash: options.trustedBash });
        const result = await tool.execute(
          "call-detached", { command: "node detached.js", timeout: 5 }, undefined, undefined, toolCtx,
        );
        // Capture the escaped descendant PID before any fallible assertion so
        // cleanup in finally can always kill it; the wait is bounded.
        for (let i = 0; i < 50 && !existsSync(pidFile); i++) await delay(20);
        childPid = readChildPid();
        options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "call-detached" });
        expect(result.structuredContent).toMatchObject({ status: "completed", exit_code: 0 });
        const marker = path.join(cwd, "marker");
        for (let i = 0; i < 100 && !(existsSync(marker) && readFileSync(marker).length > 0); i++) await delay(20);
        expect(childPid).toBeDefined();
        const before = readFileSync(marker).length;
        expect(before).toBeGreaterThan(0);
        await delay(250);
        expect(readFileSync(marker).length).toBeGreaterThan(before);
      } finally {
        cleanup();
      }
    });
    expect(attempt.stopped).toBe(1);
    expect(attempt.stop_evidence).toContain("observed");
    expect(String(attempt.stop_evidence)).not.toMatch(/whole-tree.*(?:proven|enforced)/i);
  }, 8000);
});

describe("AgentManager — Bug 1 race condition (resultConsumed vs onComplete)", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("reproduces bug: onComplete fires with resultConsumed=false when set after await", async () => {
    let seenConsumed: boolean | undefined;
    manager = new AgentManager((r) => {
      seenConsumed = r.resultConsumed;
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;

    // Simulate the buggy get_subagent_result: await THEN mark consumed
    await record.promise;
    record.resultConsumed = true; // too late — onComplete already fired

    // onComplete saw resultConsumed as falsy (undefined) — would queue a notification (the bug)
    expect(seenConsumed).toBeFalsy();
  });

  it("fix: onComplete sees resultConsumed=true when pre-marked before await", async () => {
    let seenConsumed: boolean | undefined;
    manager = new AgentManager((r) => {
      seenConsumed = r.resultConsumed;
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;

    // The fix: pre-mark BEFORE awaiting
    record.resultConsumed = true;
    await record.promise;

    expect(seenConsumed).toBe(true);
  });

  it("normal case: onComplete fires with resultConsumed falsy when no explicit polling", async () => {
    let completedRecord: AgentRecord | undefined;
    manager = new AgentManager((r) => {
      completedRecord = r;
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(completedRecord).toBeDefined();
    expect(completedRecord!.resultConsumed).toBeFalsy();
  });

  it("onComplete is not called for foreground agents", async () => {
    let onCompleteCalled = false;
    manager = new AgentManager(() => {
      onCompleteCalled = true;
    });
    resolvedRun();

    await manager.spawnAndWait(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });

    expect(onCompleteCalled).toBe(false);
  });

  it("onComplete fires when a queued background agent is aborted", async () => {
    const completed: string[] = [];
    manager = new AgentManager((r) => {
      completed.push(r.id);
    });
    manager.setMaxConcurrent(1);
    // Never resolve the first runner so the second stays queued.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const runningId = manager.spawn(mockPi, mockCtx, "general-purpose", "run", {
      description: "running",
      isBackground: true,
    });
    const queuedId = manager.spawn(mockPi, mockCtx, "general-purpose", "queued", {
      description: "queued",
      isBackground: true,
    });
    expect(manager.getRecord(queuedId)!.status).toBe("queued");

    expect(manager.abort(queuedId)).toBe(true);
    expect(manager.getRecord(queuedId)!.status).toBe("stopped");
    expect(completed).toEqual([queuedId]);

    manager.abort(runningId);
  });
});

describe("AgentManager — completion callbacks", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("does not let onComplete errors turn a completed agent into a failed run", async () => {
    manager = new AgentManager(() => {
      throw new Error("stale extension context");
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await expect(manager.getRecord(id)!.promise).resolves.toBe("done");

    expect(manager.getRecord(id)!.status).toBe("completed");
  });
});

describe("AgentManager — cleanup timer", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("does not keep the process alive on its own", () => {
    manager = new AgentManager();

    expect((manager as any).cleanupInterval.hasRef()).toBe(false);
  });
});

describe("AgentManager — session limits and usage accounting", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
    vi.clearAllMocks();
  });

  it("setSessionLimits normalizes invalid values and getSessionUsage returns snapshots", async () => {
    manager = new AgentManager();
    manager.setSessionLimits({
      maxAgentsPerSession: 2,
      maxTotalTurnsPerSession: 2.5,
    });

    expect(manager.getSessionLimits()).toEqual({
      maxAgentsPerSession: 2,
      maxTotalTurnsPerSession: undefined,
    });

    const limitsSnapshot = manager.getSessionLimits();
    limitsSnapshot.maxAgentsPerSession = 999;
    expect(manager.getSessionLimits()).toEqual({
      maxAgentsPerSession: 2,
      maxTotalTurnsPerSession: undefined,
    });

    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      opts.onTurnEnd?.(1);
      opts.onTurnEnd?.(3);
      return { responseText: "done", session: mockSession(), aborted: false, steered: false };
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(manager.getSessionUsage()).toEqual({ spawnedAgents: 1, totalTurns: 3 });

    const usageSnapshot = manager.getSessionUsage();
    usageSnapshot.spawnedAgents = 999;
    usageSnapshot.totalTurns = 999;
    expect(manager.getSessionUsage()).toEqual({ spawnedAgents: 1, totalTurns: 3 });
  });

  it("enforces maxAgentsPerSession and resetSessionUsage re-allows spawns", async () => {
    manager = new AgentManager();
    manager.setSessionLimits({ maxAgentsPerSession: 1 });
    resolvedRun();

    const firstId = manager.spawn(mockPi, mockCtx, "general-purpose", "first", {
      description: "first",
      isBackground: true,
    });
    await manager.getRecord(firstId)!.promise;

    expect(() =>
      manager.spawn(mockPi, mockCtx, "general-purpose", "second", {
        description: "second",
        isBackground: true,
      }),
    ).toThrow("Session agent limit reached (1/1)");

    expect(manager.getSessionUsage()).toEqual({ spawnedAgents: 1, totalTurns: 0 });

    manager.resetSessionUsage();
    expect(manager.getSessionUsage()).toEqual({ spawnedAgents: 0, totalTurns: 0 });

    resolvedRun();
    const nextId = manager.spawn(mockPi, mockCtx, "general-purpose", "after reset", {
      description: "after reset",
      isBackground: true,
    });
    await manager.getRecord(nextId)!.promise;
    expect(manager.getSessionUsage()).toEqual({ spawnedAgents: 1, totalTurns: 0 });
  });

  it("rejects an exhausted budget before a new model request", async () => {
    manager = new AgentManager();
    manager.setSessionLimits({ maxTotalTurnsPerSession: 1 });
    (manager as any).sessionUsage.totalTurns = 1;
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "task", { description: "task", isBackground: true })).toThrow(/Session turn limit reached/);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("settles queued requests at the turn limit even while the previous attempt blocks dispatch", async () => {
    manager = new AgentManager(undefined, 1);
    manager.setSessionLimits({ maxTotalTurnsPerSession: 1 });
    let finish!: () => void;
    vi.mocked(runAgent).mockImplementationOnce(async (_ctx, _type, _prompt, opts: any) => {
      await new Promise<void>(resolve => { finish = resolve; });
      opts.onTurnEnd(1);
      return { responseText: "done", session: mockSession(), aborted: true, steered: false };
    });
    const options = { description: "budget", isBackground: true };
    const first = manager.spawn(mockPi, mockCtx, "general-purpose", "a", options);
    const second = manager.spawn(mockPi, mockCtx, "general-purpose", "b", options);
    expect(manager.getRecord(second)?.status).toBe("queued");
    manager.setDispatchGuard(() => false);
    const settled = expect(manager.getRecord(second)!.promise).rejects.toThrow(/Session turn limit reached/);
    finish();
    await manager.getRecord(first)!.promise;
    await settled;
    expect(manager.getRecord(second)?.status).toBe("error");
    expect(runAgent).toHaveBeenCalledTimes(1);
  });

  it("aborts the run when maxTotalTurnsPerSession is reached and tracks totalTurns", async () => {
    manager = new AgentManager();
    manager.setSessionLimits({ maxTotalTurnsPerSession: 2 });

    let seenSignal: AbortSignal | undefined;
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      seenSignal = opts.signal;
      opts.onTurnEnd?.(1);
      opts.onTurnEnd?.(2);
      return { responseText: "done", session: mockSession(), aborted: false, steered: false };
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "limit test", {
      description: "limit test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(seenSignal?.aborted).toBe(true);
    expect(manager.getSessionUsage()).toEqual({ spawnedAgents: 1, totalTurns: 2 });
    expect(manager.getRecord(id)!.error).toBe("Session turn limit reached (2/2)");
  });
});

describe("AgentManager — Bug 3 clearCompleted", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("clearCompleted removes completed records", async () => {
    manager = new AgentManager();
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(manager.listAgents()).toHaveLength(1);
    manager.clearCompleted();
    expect(manager.listAgents()).toHaveLength(0);
  });

  it("clearCompleted does not remove running or queued agents", async () => {
    // Use maxConcurrent=0 to keep agents queued, then spawn one running via foreground
    manager = new AgentManager(undefined, 1);

    // Mock runAgent to never resolve (keeps agent "running")
    vi.mocked(runAgent).mockImplementation(
      () => new Promise(() => {}), // hangs forever
    );

    const id1 = manager.spawn(mockPi, mockCtx, "general-purpose", "test1", {
      description: "running agent",
      isBackground: true,
    });
    // Second agent should be queued (limit=1)
    const id2 = manager.spawn(mockPi, mockCtx, "general-purpose", "test2", {
      description: "queued agent",
      isBackground: true,
    });

    expect(manager.getRecord(id1)!.status).toBe("running");
    expect(manager.getRecord(id2)!.status).toBe("queued");

    manager.clearCompleted();

    // Both should still be present
    expect(manager.getRecord(id1)).toBeDefined();
    expect(manager.getRecord(id2)).toBeDefined();

    // Abort to allow cleanup
    manager.abort(id1);
    manager.abort(id2);
  });

  it("clearCompleted calls dispose on sessions of removed records", async () => {
    manager = new AgentManager();
    const disposeSpy = vi.fn();
    const sess = { dispose: disposeSpy };
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: sess as any,
      aborted: false,
      steered: false,
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    manager.clearCompleted();

    expect(disposeSpy).toHaveBeenCalledOnce();
  });

  it("clearCompleted removes error and stopped records", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;
    expect(manager.getRecord(id)!.status).toBe("error");

    manager.clearCompleted();
    expect(manager.getRecord(id)).toBeUndefined();
  });
});

// Eager init removes the optional/required asymmetry that previously required
// `??=` defaults at the callback sites and `?? 0` / `?? 1` at the read sites.
describe("AgentManager — lifetime usage + compaction count are eagerly initialized", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("spawn initializes lifetimeUsage to zeros and compactionCount to 0", () => {
    manager = new AgentManager();
    // Don't resolve the run — we just want to inspect the record at spawn time.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;

    expect(record.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
    expect(record.compactionCount).toBe(0);

    manager.abort(id);
  });

  it("onAssistantUsage from runAgent accumulates into record.lifetimeUsage", async () => {
    manager = new AgentManager();

    // Capture the options passed to runAgent so we can drive callbacks
    let captured: any;
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      captured = opts;
      // Two assistant messages with usage
      opts.onAssistantUsage?.({ input: 100, output: 50, cacheWrite: 10 });
      opts.onAssistantUsage?.({ input: 200, output: 80, cacheWrite: 20 });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false };
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(captured).toBeDefined();
    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({
      input: 300, output: 130, cacheWrite: 30,
    });
  });

  it("onCompaction from runAgent increments record.compactionCount and stores lastCompaction", async () => {
    manager = new AgentManager();
    const compactSeen: Array<{ count: number; reason: string }> = [];

    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts) => {
      // Compaction fires while the agent is still running — the record passed to
      // onCompact should reflect the just-incremented count.
      opts?.onCompaction?.({
        reason: "threshold",
        tokensBefore: 12345,
        tokensAfter: 4000,
        usage: { input: 11, output: 7, cacheWrite: 2 },
        aborted: false,
      });
      opts?.onCompaction?.({ reason: "manual", tokensBefore: 22222, aborted: true, willRetry: true });
      opts?.onCompaction?.({ reason: "manual", tokensBefore: 22222, aborted: false });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false };
    });

    manager = new AgentManager(undefined, undefined, undefined, (record, info) => {
      compactSeen.push({ count: record.compactionCount, reason: info.reason });
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    // Successful, aborted (no count bump), then successful again.
    expect(compactSeen).toEqual([
      { count: 1, reason: "threshold" },
      { count: 1, reason: "manual" },
      { count: 2, reason: "manual" },
    ]);
    const record = manager.getRecord(id)!;
    expect(record.compactionCount).toBe(2);
    expect(record.lastCompaction).toMatchObject({ reason: "manual", tokensBefore: 22222, aborted: false });
    // Summarization usage from the first successful compaction is folded in.
    expect(record.lifetimeUsage).toEqual({ input: 11, output: 7, cacheWrite: 2 });
  });

  it("resume() also accumulates usage and increments compactions on the same record", async () => {
    manager = new AgentManager();

    // First, spawn with a session that resume can latch onto
    const session = { ...mockSession() };
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "first",
      session: session as any,
      aborted: false,
      steered: false,
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    // Pre-resume: lifetimeUsage from spawn was zero (mock didn't call onAssistantUsage)
    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0 });
    expect(manager.getRecord(id)!.compactionCount).toBe(0);

    // Now resume — drive callbacks via the mocked resumeAgent
    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    vi.mocked(resumeMock).mockImplementation(async (_session, _prompt, opts: any) => {
      opts.onAssistantUsage?.({ input: 70, output: 30, cacheWrite: 5 });
      opts.onCompaction?.({ reason: "overflow", tokensBefore: 999 });
      return "second";
    });

    await manager.resume(id, "more");

    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({ input: 70, output: 30, cacheWrite: 5 });
    expect(manager.getRecord(id)!.compactionCount).toBe(1);
  });
});

// Regression: `isolation: "worktree"` MUST fail loud when the cwd can't host
// a worktree. The previous behavior silently fell back to the main tree and
// injected a warning into the LLM's prompt — invisible to the caller.
describe("AgentManager — isolation: worktree fails loud, no silent fallback", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("spawn() handles async worktree failure and cleans up record", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    vi.mocked(createWorktree).mockResolvedValueOnce(undefined);
    vi.mocked(runAgent).mockClear();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "worktree",
    });
    const promise = manager.getRecord(id)!.promise!;

    await expect(promise).rejects.toThrow(/isolation: "worktree"/);

    // Cleaned up — no orphan in listAgents()
    expect(manager.listAgents()).toEqual([]);
    // runAgent never invoked — strict, no silent fallback
    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe("AgentManager — stable spawn-time completion promises (#327)", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("reports an occupied seat after abort until the worker actually settles", async () => {
    manager = new AgentManager();
    let finish!: (value: any) => void;
    vi.mocked(runAgent).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "run", {
      description: "running", isBackground: true, cooperation: { sessionId: "s", workId: "w", method: "crew" },
    });
    const promise = manager.getRecord(id)!.promise!;
    expect(manager.workerSeatHeld(id, "crew")).toBe(true);
    expect(manager.abort(id)).toBe(true);
    expect(manager.getRecord(id)?.status).toBe("stopped");
    expect(manager.workerSeatHeld(id, "crew")).toBe(true);
    finish({ responseText: "", session: mockSession(), aborted: true, steered: false });
    await promise;
    expect(manager.workerSeatHeld(id, "crew")).toBe(false);
  });

  it("exposes a completion promise immediately for queued background agents", async () => {
    manager = new AgentManager();
    manager.setMaxConcurrent(1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const runningId = manager.spawn(mockPi, mockCtx, "general-purpose", "run", {
      description: "running",
      isBackground: true,
    });
    const queuedId = manager.spawn(mockPi, mockCtx, "general-purpose", "queued", {
      description: "queued",
      isBackground: true,
    });

    const queued = manager.getRecord(queuedId)!;
    expect(queued.status).toBe("queued");
    expect(queued.promise).toBeInstanceOf(Promise);

    let settled = false;
    void queued.promise!.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    expect(manager.abort(queuedId)).toBe(true);
    await expect(queued.promise).resolves.toBe("");
    expect(settled).toBe(true);

    manager.abort(runningId);
  });

  it("settles the spawn-time promise exactly once when a queued agent is aborted", async () => {
    manager = new AgentManager();
    manager.setMaxConcurrent(1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const runningId = manager.spawn(mockPi, mockCtx, "general-purpose", "run", {
      description: "running",
      isBackground: true,
    });
    const queuedId = manager.spawn(mockPi, mockCtx, "general-purpose", "queued", {
      description: "queued",
      isBackground: true,
    });
    const promise = manager.getRecord(queuedId)!.promise!;

    manager.abort(queuedId);
    manager.abort(queuedId); // second abort is a no-op
    await expect(promise).resolves.toBe("");

    manager.abort(runningId);
  });

  it("abandons worktree startup when the parent signal aborts during setup", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    let resolveWorktree!: (value: { path: string; branch: string }) => void;
    vi.mocked(createWorktree).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWorktree = resolve;
        }),
    );
    vi.mocked(runAgent).mockClear();

    manager = new AgentManager();
    const controller = new AbortController();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "worktree",
      signal: controller.signal,
    });
    const record = manager.getRecord(id)!;
    const promise = record.promise!;

    controller.abort();
    resolveWorktree({ path: "/tmp/wt", branch: "agent-test" });

    await expect(promise).resolves.toBe("");
    expect(record.status).toBe("stopped");
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("dispose settles queued completion gates so waitForAll does not hang", async () => {
    manager = new AgentManager();
    manager.setMaxConcurrent(1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const _runningId = manager.spawn(mockPi, mockCtx, "general-purpose", "run", {
      description: "running",
      isBackground: true,
    });
    const queuedId = manager.spawn(mockPi, mockCtx, "general-purpose", "queued", {
      description: "queued",
      isBackground: true,
    });
    const queuedPromise = manager.getRecord(queuedId)!.promise!;

    const waitForAll = manager.waitForAll();
    manager.dispose();

    await expect(queuedPromise).resolves.toBe("");
    await expect(waitForAll).resolves.toBeUndefined();
    expect((manager as any).completionGates.size).toBe(0);
  });

  it("abortAll settles dequeued-but-not-running agents stuck in startAgent setup", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    let resolveWorktree!: (value: { path: string; branch: string }) => void;
    vi.mocked(createWorktree).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWorktree = resolve;
        }),
    );
    vi.mocked(runAgent).mockClear();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "mid-setup",
      isolation: "worktree",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;
    const promise = record.promise!;

    // Dequeued into startAgent, still status "queued", no longer in this.queue.
    expect(record.status).toBe("queued");
    expect((manager as any).queue).toEqual([]);

    expect(manager.abortAll()).toBe(1);
    expect(record.status).toBe("stopped");
    await expect(promise).resolves.toBe("");

    resolveWorktree({ path: "/tmp/wt", branch: "agent-test" });
    await Promise.resolve();
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("dispose settles dequeued-but-not-running agents stuck in startAgent setup", async () => {
    const { createWorktree } = await import("../src/worktree.js");
    let resolveWorktree!: (value: { path: string; branch: string }) => void;
    vi.mocked(createWorktree).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveWorktree = resolve;
        }),
    );
    vi.mocked(runAgent).mockClear();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "mid-setup",
      isolation: "worktree",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;
    const promise = record.promise!;

    expect(record.status).toBe("queued");
    expect((manager as any).queue).toEqual([]);

    manager.dispose();
    await expect(promise).resolves.toBe("");

    resolveWorktree({ path: "/tmp/wt", branch: "agent-test" });
    await Promise.resolve();
    expect(runAgent).not.toHaveBeenCalled();
  });
});

describe("AgentManager permission ownership", () => {
  it("maps each Worker gate to the owning main session/project, walking nested parents to the root", async () => {
    const mainCtx = {
      cwd: "/main/project",
      sessionManager: { getSessionId: () => "main-session" },
      isProjectTrusted: () => true,
    } as any;
    const workerCtx = {
      cwd: "/worker/project",
      sessionManager: { getSessionId: () => "worker-session" },
      isProjectTrusted: () => true,
    } as any;
    const nestedCtx = {
      cwd: "/nested/project",
      sessionManager: { getSessionId: () => "nested-session" },
      isProjectTrusted: () => true,
    } as any;

    registerAgents(new Map([
      ["perm-parent", { name: "perm-parent", description: "parent", builtinToolNames: ["read"], extensions: false, skills: false } as any],
      ["perm-child", { name: "perm-child", description: "child", builtinToolNames: ["read"], extensions: false, skills: false } as any],
    ]));
    const manager = new AgentManager();
    try {
      const seen: Array<{ type: string; owner: unknown }> = [];
      let childId: string | undefined;
      let nestedId: string | undefined;
      let childRecord: AgentRecord | undefined;
      let nestedRecord: AgentRecord | undefined;
      let spawnedNested = false;

      vi.mocked(runAgent).mockImplementation(async (_ctx, type, _prompt, options: any) => {
        seen.push({ type, owner: options.permissionOwner });
        if (type === "perm-parent") {
          childId = manager.spawn(mockPi, workerCtx, "perm-child", "child", { description: "child", isBackground: true });
          childRecord = manager.getRecord(childId)!;
        } else if (type === "perm-child" && !spawnedNested) {
          // Guard before spawn(): startAgent can invoke the nested mock
          // synchronously before spawn() returns its id.
          spawnedNested = true;
          nestedId = manager.spawn(mockPi, nestedCtx, "perm-child", "nested", { description: "nested", isBackground: true });
          nestedRecord = manager.getRecord(nestedId)!;
        }
        const session = { sessionId: options.agentId, dispose: vi.fn() } as any;
        options.onBeforePrompt?.(session);
        return { responseText: "done", session, aborted: false, steered: false } as any;
      });

      const parentId = manager.spawn(mockPi, mainCtx, "perm-parent", "parent", { description: "parent", isBackground: true });
      await manager.getRecord(parentId)!.promise;
      expect(childId).toBeDefined();
      await childRecord!.promise;
      expect(nestedId).toBeDefined();
      await nestedRecord!.promise;

      expect(seen.map(item => item.type).sort()).toEqual(["perm-child", "perm-child", "perm-parent"]);
      for (const item of seen) {
        const owner = item.owner as any;
        expect(owner, item.type).toMatchObject({
          sessionId: "main-session",
          project: "/main/project",
          projectTrusted: true,
        });
        expect(owner.isProjectTrusted(), item.type).toBe(true);
      }
    } finally {
      vi.mocked(runAgent).mockReset();
      registerAgents(new Map());
      manager.dispose();
    }
  });

  it("returns an empty owner instead of adopting Worker identity when a parent context is missing", () => {
    let mainTrusted = true;
    const mainCtx = {
      cwd: "/main/project",
      sessionManager: { getSessionId: () => "main-session" },
      isProjectTrusted: () => mainTrusted,
    } as any;
    const workerCtx = {
      cwd: "/worker/project",
      sessionManager: { getSessionId: () => "worker-session" },
      isProjectTrusted: () => true,
    } as any;
    const manager = new AgentManager();
    try {
      const permissionOwnerFor = (manager as any).permissionOwnerFor.bind(manager) as
        (record: Partial<AgentRecord>, fallback: any) => { sessionId?: string; project?: string; projectTrusted?: boolean; isProjectTrusted?: () => boolean };
      // No parent: use the explicit spawn/root fallback context with live trust.
      const rootOwner = permissionOwnerFor({ id: "root" }, mainCtx);
      expect(rootOwner).toMatchObject({
        sessionId: "main-session",
        project: "/main/project",
        projectTrusted: true,
      });
      expect(rootOwner.isProjectTrusted?.()).toBe(true);
      mainTrusted = false;
      expect(rootOwner.isProjectTrusted?.()).toBe(false);
      // Incomplete parent chain must not fall back to the Worker's own ctx.
      expect(permissionOwnerFor({ id: "orphan", parentId: "missing-parent" }, workerCtx)).toEqual({});
      (manager as any).agents.set("parent", { id: "parent", parentId: "missing-root" });
      expect(permissionOwnerFor({ id: "child", parentId: "parent" }, workerCtx)).toEqual({});
    } finally {
      manager.dispose();
    }
  });
});
