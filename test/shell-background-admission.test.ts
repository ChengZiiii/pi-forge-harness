import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentManager } from "../src/agent-manager.js";
import { ForgeLedger, canonicalClaimPath } from "../src/forge/ledger.js";
import { registerAgents } from "../src/agent-types.js";
import {
  __resetBackgroundForTests,
  backgroundCompletions,
  bindBackground,
  listBackgroundTasks,
  recheckBackgroundAuthorizations,
  requestBackground,
} from "../src/forge/shell/background.js";
import { __resetProgressForTests } from "../src/forge/shell/progress.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(message: string, public readonly code: string, public readonly context?: Record<string, unknown>) {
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

import { runAgent, resumeAgent } from "../src/agent-runner.js";

interface RunHandle {
  id: string;
  options: any;
  session: any;
  resolve: (overrides?: Record<string, unknown>) => void;
  reject: (error: unknown) => void;
}

function installRunAgentMock(): RunHandle[] {
  const runs: RunHandle[] = [];
  vi.mocked(runAgent).mockImplementation((async (_ctx: any, _type: any, _prompt: any, options: any) => {
    const session = { sessionId: `child-${options.agentId}`, dispose: vi.fn() };
    await options.onBeforePrompt?.(session);
    return await new Promise((resolve, reject) => {
      runs.push({
        id: options.agentId,
        options,
        session,
        resolve: (overrides = {}) => resolve({ responseText: "done", session, aborted: false, steered: false, ...overrides }),
        reject,
      });
    });
  }) as any);
  return runs;
}

async function waitFor(condition: () => boolean, label = "condition"): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (condition()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function makeCtx(cwd: string, sessionId = "session-a") {
  const ui = {
    confirm: vi.fn(async () => true),
    notify: vi.fn(),
    editor: vi.fn(),
    select: vi.fn(),
    setWidget: vi.fn(),
  };
  const ctx: any = {
    hasUI: true,
    cwd,
    mode: "tui",
    sessionManager: { getSessionId: () => sessionId },
    ui,
  };
  return { ctx, ui };
}

function makeLaunch() {
  let resolveDone!: (value: any) => void;
  let count = 0;
  let stopSignal: AbortSignal | undefined;
  const launch = vi.fn(async (stop: AbortSignal) => {
    count++;
    stopSignal = stop;
    return {
      done: new Promise<any>(resolve => { resolveDone = resolve; }),
    };
  });
  return {
    launch,
    get count() { return count; },
    get stopSignal() { return stopSignal; },
    finish: (outcome: any) => resolveDone(outcome),
  };
}

function authFromRequester(ctx: any, requester: any): any {
  return {
    ctx,
    sessionId: requester.sessionId,
    project: requester.project,
    ...(requester.worker ? { worker: requester.worker } : {}),
    ...(requester.workerType ? { workerType: requester.workerType } : {}),
    ...(requester.workerAttempt ? { workerAttempt: requester.workerAttempt } : {}),
    ...(requester.ancestorAttempts ? { ancestorAttempts: requester.ancestorAttempts } : {}),
    ...(requester.roleEpoch !== undefined ? { roleEpoch: requester.roleEpoch } : {}),
    ancestors: requester.ancestors,
    ...(requester.roleFingerprint ? { roleFingerprint: requester.roleFingerprint } : {}),
    authDigest: requester.authDigest,
  };
}

let dir = "";
let ledger: ForgeLedger;
let manager: AgentManager;
let runs: RunHandle[];
let generation = 0;

let agentDir = "";
let originalAgentDirEnv: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "forge-bg-admit-"));
  agentDir = mkdtempSync(join(tmpdir(), "forge-bg-admit-agent-"));
  originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  mkdirSync(join(dir, "src", "a", "sub"), { recursive: true });
  mkdirSync(join(dir, "src", "ab"), { recursive: true });
  ledger = new ForgeLedger(join(dir, "ledger.sqlite"));
  ledger.createRun({ runId: "run-1", project: dir, parentSession: "p" });
  generation = ledger.acquireControl("run-1", "owner");
  manager = new AgentManager(undefined, 3);
  manager.setPersistence(ledger, "run-1", generation);
  registerAgents(new Map([
    ["bg-worker", { name: "bg-worker", builtinToolNames: ["read", "bash", "write"], extensions: false, skills: false } as any],
    ["bg-reader", { name: "bg-reader", builtinToolNames: ["read", "grep"], extensions: false, skills: false } as any],
  ]));
  runs = installRunAgentMock();
});

afterEach(() => {
  __resetBackgroundForTests();
  __resetProgressForTests();
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  registerAgents(new Map());
  manager.dispose();
  ledger.close();
  if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

describe("AgentManager background admission", () => {
  it("shares real capacity between running agents and background command seats and drains the queue on release", async () => {
    manager.dispose();
    manager = new AgentManager(undefined, 1);
    ledger.releaseControl("run-1", "owner", generation);
    generation = ledger.acquireControl("run-1", "owner");
    manager.setPersistence(ledger, "run-1", generation);
    const { ctx } = makeCtx(dir);
    const agentId = manager.spawn({} as any, ctx, "bg-worker" as any, "work", { description: "bg", isBackground: true });
    await waitFor(() => runs.length === 1, "first background agent to run");
    expect(manager.getRecord(agentId)?.status).toBe("running");
    expect(manager.getBackgroundCapacity()).toMatchObject({ active: 1, running: 1, commands: 0, max: 1 });

    // A background command must see the agent's real occupied seat.
    const denied = manager.admitBackgroundCommand({ ctx, cwd: dir, requestId: "cap-1" });
    expect(denied).toMatchObject({ ok: false, code: "capacity" });

    // Finishing the agent frees capacity.
    runs[0].resolve();
    await manager.getRecord(agentId)!.promise;
    await waitFor(() => manager.getBackgroundCapacity().active === 0, "agent capacity release");
    const available = vi.fn();
    manager.setBackgroundSeatListener(available);
    const seat = manager.admitBackgroundCommand({ ctx, cwd: dir, requestId: "cap-2" });
    expect(seat.ok).toBe(true);
    if (!seat.ok) return;
    expect(manager.getBackgroundCapacity()).toMatchObject({ active: 1, commands: 1 });

    // A background agent spawned while the command seat is held must queue,
    // not exceed the shared limit.
    const queuedId = manager.spawn({} as any, ctx, "bg-worker" as any, "second", { description: "queued", isBackground: true });
    expect(manager.getRecord(queuedId)?.status).toBe("queued");
    expect(runs.length).toBe(1);
    expect(seat.release()).toBe(true);
    await waitFor(() => runs.length === 2, "queued agent to start after seat release");
    expect(manager.getRecord(queuedId)?.status).toBe("running");
    runs[1].resolve();
    await manager.getRecord(queuedId)!.promise;
    await waitFor(() => manager.getBackgroundCapacity().active === 0, "all capacity release");
    expect(available).not.toHaveBeenCalled();
    const command = manager.admitBackgroundCommand({ ctx, cwd: dir, requestId: "cap-3" });
    if (!command.ok) throw Error(command.reason);
    command.release(); command.release();
    expect(available).toHaveBeenCalledTimes(1);
  });

  it("blocks background commands that overlap another attempt's protected claims, with path-prefix boundaries", async () => {
    const { ctx } = makeCtx(dir);
    const claim = join(dir, "src", "a", "sub", "file");
    const workerId = manager.spawn({} as any, ctx, "bg-worker" as any, "work", {
      description: "protected",
      claims: [{ path: claim, mode: "write" }],
    });
    await waitFor(() => runs.length === 1, "protected worker to run");
    expect(manager.getRecord(workerId)?.status).toBe("running");

    // Parent/child overlap counts (cwd is an ancestor of the protected claim).
    const conflict = manager.admitBackgroundCommand({ ctx, cwd: join(dir, "src", "a"), requestId: "conflict-1" });
    expect(conflict).toMatchObject({ ok: false, code: "conflict" });

    // Sibling prefix "src/ab" is not "src/a": allowed.
    const sibling = manager.admitBackgroundCommand({ ctx, cwd: join(dir, "src", "ab"), requestId: "sibling-1" });
    expect(sibling.ok).toBe(true);
    if (sibling.ok) sibling.release();

    // The requesting attempt may build inside the scope it already owns.
    const own = manager.admitBackgroundCommand({ ctx, worker: workerId, cwd: join(dir, "src", "a"), requestId: "own-1" });
    expect(own.ok).toBe(true);
    if (own.ok) own.release();

    runs[0].resolve();
    await manager.getRecord(workerId)!.promise;
  });

  it("reverse admission: later protected and automatic unknown-write tasks see active background seats", async () => {
    const { ctx } = makeCtx(dir);
    const seat = manager.admitBackgroundCommand({ ctx, cwd: join(dir, "src", "a"), requestId: "seat-1" });
    expect(seat.ok).toBe(true);
    if (!seat.ok) return;

    // Protected strict write claim under the background cwd must be refused.
    const blockedId = manager.spawn({} as any, ctx, "bg-worker" as any, "blocked", {
      description: "blocked protected",
      claims: [{ path: join(dir, "src", "a", "sub", "file"), mode: "write" }],
    });
    await expect(manager.getRecord(blockedId)!.promise).rejects.toThrow(/resource conflict with background command/i);
    expect(runs.length).toBe(0);

    // Automatic unknown-write task in a child directory overlaps the seat.
    const subCtx = makeCtx(join(dir, "src", "a", "sub")).ctx;
    const autoId = manager.spawn({} as any, subCtx, "bg-worker" as any, "auto", {
      description: "auto unknown",
      taskId: "task-auto-1",
    });
    await expect(manager.getRecord(autoId)!.promise).rejects.toThrow(/resource conflict with background command/i);
    expect(runs.length).toBe(0);

    // Ordinary no-claim user task is not given a synthetic project lock.
    const ordinaryId = manager.spawn({} as any, subCtx, "bg-worker" as any, "ordinary", { description: "ordinary" });
    await waitFor(() => runs.length === 1, "ordinary agent to start");
    expect(manager.getRecord(ordinaryId)?.status).toBe("running");
    runs[0].resolve();
    await manager.getRecord(ordinaryId)!.promise;

    // After the background seat is released, the protected task can start.
    expect(seat.release()).toBe(true);
    const allowedId = manager.spawn({} as any, ctx, "bg-worker" as any, "allowed", {
      description: "allowed protected",
      claims: [{ path: join(dir, "src", "a", "sub", "file"), mode: "write" }],
    });
    await waitFor(() => runs.length === 2, "protected task after release");
    expect(manager.getRecord(allowedId)?.status).toBe("running");
    runs[1].resolve();
    await manager.getRecord(allowedId)!.promise;
  });

  it("checks worker role, Bash permission, ownership and revocation", async () => {
    const { ctx, ui } = makeCtx(dir);
    const readerId = manager.spawn({} as any, ctx, "bg-reader" as any, "read", { description: "reader" });
    await waitFor(() => runs.length === 1, "reader to run");
    const noBash = manager.admitBackgroundCommand({ ctx, worker: readerId, cwd: dir, requestId: "reader-1" });
    expect(noBash).toMatchObject({ ok: false, code: "permission" });

    const workerId = manager.spawn({} as any, ctx, "bg-worker" as any, "work", { description: "worker" });
    await waitFor(() => runs.length === 2, "worker to run");
    const admission = manager.admitBackgroundCommand({ ctx, worker: workerId, cwd: dir, requestId: "worker-1" });
    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    const requester = admission.requester;
    admission.release();
    expect(requester.workerType).toBe("bg-worker");
    expect(requester.roleFingerprint).toBeTruthy();
    // A cwd outside the owning project (including a parent directory) is refused.
    expect(manager.admitBackgroundCommand({ ctx, cwd: dirname(dir), requestId: "outside-parent" })).toMatchObject({ ok: false, code: "identity" });

    // Another session cannot inspect or validate this worker attempt.
    const other = makeCtx(dir, "session-b").ctx;
    expect(manager.inspectBackgroundRequester(other, workerId)).toMatchObject({ ok: false, code: "identity" });
    const authInput = {
      ctx,
      sessionId: requester.sessionId,
      project: requester.project,
      worker: workerId,
      workerType: requester.workerType,
      ancestors: requester.ancestors,
      roleFingerprint: requester.roleFingerprint,
    };
    expect(manager.validateBackgroundAuthorization(authInput)).toEqual({ ok: true });

    // Role loses Bash permission / is disabled after approval: revoked.
    registerAgents(new Map([
      ["bg-worker", { name: "bg-worker", builtinToolNames: ["read", "write"], extensions: false, skills: false } as any],
      ["bg-reader", { name: "bg-reader", builtinToolNames: ["read", "grep"], extensions: false, skills: false } as any],
    ]));
    expect(manager.validateBackgroundAuthorization(authInput)).toMatchObject({ ok: false, code: "revoked" });
    registerAgents(new Map([
      ["bg-worker", { name: "bg-worker", enabled: false, builtinToolNames: ["read", "bash", "write"], extensions: false, skills: false } as any],
      ["bg-reader", { name: "bg-reader", builtinToolNames: ["read", "grep"], extensions: false, skills: false } as any],
    ]));
    expect(manager.validateBackgroundAuthorization(authInput)).toMatchObject({ ok: false, code: "revoked" });

    // Restoring the identical role configuration does NOT revive the old
    // approval: the observed revocation advanced the authorization generation.
    registerAgents(new Map([
      ["bg-worker", { name: "bg-worker", builtinToolNames: ["read", "bash", "write"], extensions: false, skills: false } as any],
      ["bg-reader", { name: "bg-reader", builtinToolNames: ["read", "grep"], extensions: false, skills: false } as any],
    ]));
    expect(manager.validateBackgroundAuthorization(authInput)).toMatchObject({ ok: false, code: "revoked" });

    // A fresh admission after restoration captures the new generation and is valid.
    const fresh = manager.admitBackgroundCommand({ ctx, worker: workerId, cwd: dir, requestId: "worker-2" });
    expect(fresh.ok).toBe(true);
    if (fresh.ok) {
      expect(fresh.requester.workerAttempt).toBeTruthy();
      expect(fresh.requester.roleEpoch).toBeGreaterThan(0);
      expect(fresh.requester.authDigest).not.toBe(requester.authDigest);
      expect(manager.validateBackgroundAuthorization({ ...authFromRequester(ctx, fresh.requester), requireActive: true })).toEqual({ ok: true });
      fresh.release();
    }
    // The old approval remains invalid even alongside a fresh valid admission.
    expect(manager.validateBackgroundAuthorization(authInput)).toMatchObject({ ok: false, code: "revoked" });

    // Stopping the owning worker also revokes authorization.
    manager.abort(workerId);
    expect(manager.validateBackgroundAuthorization(authInput)).toMatchObject({ ok: false, code: "revoked" });
    // Finish mocked runs so dispose is clean.
    runs[0].resolve({ aborted: true });
    runs[1].resolve({ aborted: true });
    await Promise.allSettled([manager.getRecord(readerId)?.promise, manager.getRecord(workerId)?.promise]);
    void ui;
  });

  it("removes the sticky foreground-shell probe and releases workspace claims on trusted root-exit settlement", async () => {
    const { ctx } = makeCtx(dir);
    // Compatibility setter no longer blocks admission or settlement forever.
    manager.setUnconfirmedShellProbe(() => true);
    const probeSeat = manager.admitBackgroundCommand({ ctx, cwd: dir, requestId: "probe-noop" });
    expect(probeSeat.ok).toBe(true);
    if (probeSeat.ok) probeSeat.release();

    const workerId = manager.spawn({} as any, ctx, "bg-worker" as any, "auto-work", {
      description: "auto shell settlement",
      taskId: "task-shell-1",
    });
    await waitFor(() => runs.length === 1, "auto worker to run");
    const trustedBash = runs[0].options.trustedBash;
    runs[0].options.onToolActivity?.({ type: "start", toolName: "bash", toolCallId: "call-bash" });
    trustedBash.onSettlement({
      attemptId: trustedBash.attemptId,
      toolCallId: "call-bash",
      owner: "forge",
      foreground: true,
      bounded: true,
      terminal: "settled",
      unknown: false,
      degraded: false,
      treeReclaimed: false,
      treeProof: "none",
      rootExitObserved: true,
      exitCode: 0,
      toolError: false,
    });
    runs[0].options.onToolActivity?.({ type: "end", toolName: "bash", toolCallId: "call-bash" });
    runs[0].resolve();
    await manager.getRecord(workerId)!.promise;
    const attempt = ledger.getAttempt(workerId);
    expect(attempt.stopped).toBe(1);
    expect(attempt.observation_reason ?? "").not.toMatch(/foreground shell/i);
    expect(attempt.stop_evidence).toContain("observed");
    const later = manager.admitBackgroundCommand({ ctx, cwd: dir, requestId: "after-settlement" });
    expect(later.ok).toBe(true);
    if (later.ok) later.release();
  });

  it("tracks background Bash task identity and reconciles a late exact settlement after the Worker resolves", async () => {
    const { ctx } = makeCtx(dir);
    const workerId = manager.spawn({} as any, ctx, "bg-worker" as any, "bg-life", { description: "bg lifecycle" });
    await waitFor(() => runs.length === 1, "worker to run");
    const binding = runs[0].options.trustedBash;
    runs[0].options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "call-bg" });
    binding.onBackgroundTask({ phase: "started", toolCallId: "call-bg", taskId: "bg-1", status: "running" });
    runs[0].options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "call-bg" });
    runs[0].resolve();
    await manager.getRecord(workerId)!.promise;
    let attempt = ledger.getAttempt(workerId);
    expect(attempt.stopped).toBe(0);
    expect(String(attempt.observation_reason)).toMatch(/Background Bash task\(s\) still running: bg-1/);

    // Late exact terminal lifecycle reconciles the already-resolved attempt.
    binding.onBackgroundTask({
      phase: "settled", toolCallId: "call-bg", taskId: "bg-1", status: "completed",
      exitCode: 0, rootExitObserved: true,
    });
    await waitFor(() => ledger.getAttempt(workerId).stopped === 1, "late background reconciliation");
    attempt = ledger.getAttempt(workerId);
    expect(attempt.stop_evidence).toContain("Background Bash task lifecycle settled");
  });

  it("keeps a lost background Bash task visible and releases its workspace claims", async () => {
    const { ctx } = makeCtx(dir);
    const claim = join(dir, "src", "a", "sub", "file");
    const workerId = manager.spawn({} as any, ctx, "bg-worker" as any, "bg-lost", {
      description: "lost background",
      claims: [{ path: claim, mode: "write" }],
    });
    await waitFor(() => runs.length === 1, "worker to run");
    const binding = runs[0].options.trustedBash;
    runs[0].options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "call-bg" });
    binding.onBackgroundTask({ phase: "started", toolCallId: "call-bg", taskId: "bg-lost", status: "running" });
    runs[0].options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "call-bg" });
    binding.onBackgroundTask({
      phase: "settled", toolCallId: "call-bg", taskId: "bg-lost", status: "lost",
      reason: "executor lost contact: pipe lost", rootExitObserved: false,
    });
    runs[0].resolve();
    await manager.getRecord(workerId)!.promise;
    const attempt = ledger.getAttempt(workerId);
    expect(attempt.stopped).toBe(0);
    expect(attempt.claims_released).toBe(1);
    expect(attempt.observation_state).toBe("unknown");
    expect(attempt.stop_evidence).toBeNull();
    expect(String(attempt.observation_reason)).toMatch(/bg-lost lost: executor lost contact/i);
    expect(String(attempt.observation_reason)).toMatch(/not reported completed/i);
    expect(String(attempt.observation_reason)).toMatch(/recovery:/i);

    // Lost is reported but must not leave this Worker's claims blocking later work.
    const nextId = manager.spawn({} as any, ctx, "bg-worker" as any, "next", {
      description: "next protected",
      claims: [{ path: claim, mode: "write" }],
    });
    await waitFor(() => runs.length === 2, "next worker after lost claims released");
    expect(manager.getRecord(nextId)?.status).toBe("running");
    runs[1].resolve();
    await manager.getRecord(nextId)!.promise;
  });

  it("does not mis-account mismatched or duplicate background Bash lifecycle events", async () => {
    const { ctx } = makeCtx(dir);
    const mismatchId = manager.spawn({} as any, ctx, "bg-worker" as any, "bg-mismatch", { description: "mismatch" });
    await waitFor(() => runs.length === 1, "mismatch worker to run");
    const mismatch = runs[0].options.trustedBash;
    runs[0].options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "call-m1" });
    mismatch.onBackgroundTask({ phase: "started", toolCallId: "call-m1", taskId: "bg-m1", status: "running" });
    mismatch.onBackgroundTask({ phase: "settled", toolCallId: "call-m1", taskId: "bg-other", status: "completed" });
    runs[0].options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "call-m1" });
    runs[0].resolve();
    await manager.getRecord(mismatchId)!.promise;
    expect(ledger.getAttempt(mismatchId).stopped).toBe(0);
    expect(String(ledger.getAttempt(mismatchId).observation_reason)).toMatch(/did not match a tracked task/i);

    const duplicateId = manager.spawn({} as any, ctx, "bg-worker" as any, "bg-duplicate", { description: "duplicate" });
    await waitFor(() => runs.length === 2, "duplicate worker to run");
    const duplicate = runs[1].options.trustedBash;
    runs[1].options.onToolActivity({ type: "start", toolName: "bash", toolCallId: "call-d1" });
    duplicate.onBackgroundTask({ phase: "started", toolCallId: "call-d1", taskId: "bg-d1", status: "running" });
    duplicate.onBackgroundTask({ phase: "started", toolCallId: "call-d1", taskId: "bg-d2", status: "running" });
    runs[1].options.onToolActivity({ type: "end", toolName: "bash", toolCallId: "call-d1" });
    runs[1].resolve();
    await manager.getRecord(duplicateId)!.promise;
    expect(ledger.getAttempt(duplicateId).stopped).toBe(0);
    expect(String(ledger.getAttempt(duplicateId).observation_reason)).toMatch(/Duplicate trusted background Bash task identity/i);
  });

  it("passes the abort signal to searchApproval's confirmation dialog", async () => {
    const { ctx, ui } = makeCtx(dir);
    const workerId = manager.spawn({} as any, ctx, "bg-worker" as any, "search", { description: "search" });
    await waitFor(() => runs.length === 1, "search worker to run");
    const searchApproval = runs[0].options.searchApproval;
    expect(typeof searchApproval).toBe("function");
    const controller = new AbortController();
    ui.confirm.mockResolvedValueOnce(true);
    await expect(searchApproval(["C:/external"], controller.signal)).resolves.toBe(true);
    expect(ui.confirm).toHaveBeenCalledWith(
      "Allow external search?",
      "Read external target: C:/external",
      { signal: controller.signal },
    );
    // Already-aborted signal never shows a dialog.
    ui.confirm.mockClear();
    const aborted = AbortSignal.abort();
    await expect(searchApproval(["C:/external"], aborted)).resolves.toBe(false);
    expect(ui.confirm).not.toHaveBeenCalled();
    runs[0].resolve();
    await manager.getRecord(workerId)!.promise;
  });

  it("works end-to-end with bindBackground and requestBackground against the real manager", async () => {
    const { ctx, ui } = makeCtx(dir);
    const pi: any = { on: vi.fn(() => () => {}) };
    bindBackground(pi, manager as any);
    pi.on.mock.calls.forEach(() => {});
    const launch = makeLaunch();
    const receipt = await requestBackground(ctx, {
      id: "real-1",
      command: "npm run build --token=SECRET",
      cwd: dir,
      seconds: 120,
      launch: launch.launch as any,
    });
    expect(launch.launch).toHaveBeenCalledTimes(1);
    expect(manager.getBackgroundCapacity()).toMatchObject({ active: 1, commands: 1 });
    expect(listBackgroundTasks(ctx, manager).map(view => view.id)).toEqual([receipt]);
    launch.finish({ exitCode: 0 });
    await Promise.all(backgroundCompletions(manager));
    expect(manager.getBackgroundCapacity()).toMatchObject({ active: 0, commands: 0 });
    expect(ui.notify).toHaveBeenCalledTimes(1);
    expect(canonicalClaimPath(dir)).toBeTruthy();
  });

  it("invalidates old approval and stops the old task when the same worker ID resumes", async () => {
    const local = new AgentManager(undefined, 3);
    try {
      const { ctx, ui } = makeCtx(dir);
      const pi: any = { on: vi.fn(() => () => {}) };
      bindBackground(pi, local as any);
      const launch = makeLaunch();
      const workerId = local.spawn({} as any, ctx, "bg-worker" as any, "work", { description: "worker" });
      await waitFor(() => runs.length === 1, "worker to run");
      const admission = local.admitBackgroundCommand({ ctx, worker: workerId, cwd: dir, requestId: "resume-old" });
      expect(admission.ok).toBe(true);
      if (!admission.ok) return;
      const oldRequester = admission.requester;
      admission.release();
      const oldAuth = authFromRequester(ctx, oldRequester);
      expect(local.validateBackgroundAuthorization({ ...oldAuth, requireActive: true })).toEqual({ ok: true });

      ui.confirm.mockResolvedValueOnce(true);
      await requestBackground(ctx, {
        id: "resume-old-task",
        worker: workerId,
        command: "npm run build",
        cwd: dir,
        seconds: 60,
        launch: launch.launch as any,
      });
      expect(launch.launch).toHaveBeenCalledTimes(1);

      runs[0].resolve();
      await local.getRecord(workerId)!.promise;
      expect(local.getRecord(workerId)?.status).toBe("completed");

      // Same-record resume is a new attempt: old approval and old task die.
      let resolveResume!: (value: string) => void;
      vi.mocked(resumeAgent).mockImplementationOnce(() => new Promise<string>(resolve => { resolveResume = resolve; }));
      const resuming = local.resume(workerId, "again");
      await waitFor(() => local.getRecord(workerId)?.status === "running", "resumed worker running");
      expect(launch.stopSignal?.aborted).toBe(true);
      expect(local.validateBackgroundAuthorization({ ...oldAuth, requireActive: true })).toMatchObject({ ok: false, code: "revoked" });
      expect(local.validateBackgroundAuthorization(oldAuth)).toMatchObject({ ok: false, code: "revoked" });

      // Legacy approvals lacking an attempt token are rejected after reuse too.
      const legacy: any = { ...oldAuth };
      delete legacy.workerAttempt;
      delete legacy.roleEpoch;
      delete legacy.authDigest;
      expect(local.validateBackgroundAuthorization(legacy)).toMatchObject({ ok: false, code: "revoked" });

      // A fresh admission captures the new attempt and remains valid.
      const fresh = local.admitBackgroundCommand({ ctx, worker: workerId, cwd: dir, requestId: "resume-new" });
      expect(fresh.ok).toBe(true);
      if (!fresh.ok) return;
      const freshRequester = fresh.requester;
      fresh.release();
      expect(freshRequester.workerAttempt).not.toBe(oldRequester.workerAttempt);
      expect(local.validateBackgroundAuthorization({ ...authFromRequester(ctx, freshRequester), requireActive: true })).toEqual({ ok: true });
      expect(local.validateBackgroundAuthorization(oldAuth)).toMatchObject({ ok: false, code: "revoked" });

      launch.finish({ exitCode: null, reason: "cancelled" });
      await Promise.all(backgroundCompletions(local as any));
      resolveResume("resumed");
      await resuming;
    } finally {
      local.dispose();
    }
  });

  it("rejects old approvals when a new attempt reuses the same worker ID after cleanup", async () => {
    const local = new AgentManager(undefined, 3);
    try {
      const { ctx } = makeCtx(dir);
      const workerId = local.spawn({} as any, ctx, "bg-worker" as any, "first", { description: "first" });
      await waitFor(() => runs.length === 1, "first worker run");
      const admission = local.admitBackgroundCommand({ ctx, worker: workerId, cwd: dir, requestId: "reuse-old" });
      expect(admission.ok).toBe(true);
      if (!admission.ok) return;
      const oldRequester = admission.requester;
      admission.release();
      const oldAuth = authFromRequester(ctx, oldRequester);
      expect(local.validateBackgroundAuthorization({ ...oldAuth, requireActive: true })).toEqual({ ok: true });

      runs[0].resolve();
      await local.getRecord(workerId)!.promise;
      local.clearCompleted();
      expect(local.getRecord(workerId)).toBeUndefined();

      const reusedId = local.spawn({} as any, ctx, "bg-worker" as any, "second", {
        description: "second",
        dispatchId: workerId,
      } as any);
      expect(reusedId).toBe(workerId);
      await waitFor(() => runs.length === 2, "reused worker run");
      expect(local.validateBackgroundAuthorization({ ...oldAuth, requireActive: true })).toMatchObject({ ok: false, code: "revoked" });

      const legacy: any = { ...oldAuth };
      delete legacy.workerAttempt;
      delete legacy.roleEpoch;
      delete legacy.authDigest;
      expect(local.validateBackgroundAuthorization(legacy)).toMatchObject({ ok: false, code: "revoked" });

      const fresh = local.admitBackgroundCommand({ ctx, worker: workerId, cwd: dir, requestId: "reuse-new" });
      expect(fresh.ok).toBe(true);
      if (fresh.ok) {
        expect(fresh.requester.workerAttempt).not.toBe(oldRequester.workerAttempt);
        expect(local.validateBackgroundAuthorization({ ...authFromRequester(ctx, fresh.requester), requireActive: true })).toEqual({ ok: true });
        fresh.release();
      }
      runs[1].resolve();
      await local.getRecord(workerId)!.promise;
    } finally {
      local.dispose();
    }
  });

  it("supersedes the old worker attempt approval and task on durable resume", async () => {
    const { ctx } = makeCtx(dir);
    const pi: any = { on: vi.fn(() => () => {}) };
    bindBackground(pi, manager as any);
    const workerId = manager.spawn({} as any, ctx, "bg-worker" as any, "first", { description: "first" });
    await waitFor(() => runs.length === 1, "durable worker to run");
    const admission = manager.admitBackgroundCommand({ ctx, worker: workerId, cwd: dir, requestId: "durable-old" });
    expect(admission.ok).toBe(true);
    if (!admission.ok) return;
    const oldAuth = authFromRequester(ctx, admission.requester);
    admission.release();

    const launch = makeLaunch();
    await requestBackground(ctx, {
      id: "durable-task",
      worker: workerId,
      command: "npm run build",
      cwd: dir,
      seconds: 60,
      launch: launch.launch as any,
    });
    expect(launch.launch).toHaveBeenCalledTimes(1);

    runs[0].resolve();
    await manager.getRecord(workerId)!.promise;
    expect(ledger.getAttempt(workerId).stopped).toBe(1);
    const transcript = join(dir, "child-session.jsonl");
    writeFileSync(transcript, '{"type":"session"}\n');
    (manager.getRecord(workerId)!.session as any).sessionFile = transcript;

    const resuming = manager.resume(workerId, "next");
    await waitFor(() => runs.length === 2, "resumed attempt to start");
    expect(launch.stopSignal?.aborted).toBe(true);
    expect(manager.validateBackgroundAuthorization({ ...oldAuth, requireActive: false })).toMatchObject({ ok: false, code: "revoked" });
    runs[1].resolve();
    const fresh = await resuming;
    expect(fresh?.id).not.toBe(workerId);
    expect(manager.validateBackgroundAuthorization({ ...oldAuth, requireActive: false })).toMatchObject({ ok: false, code: "revoked" });

    launch.finish({ exitCode: null, reason: "cancelled" });
    await Promise.all(backgroundCompletions(manager));
  });

  it("never revives pending or running approvals after revocation and restoration", async () => {
    const workerConfig = { name: "bg-worker", builtinToolNames: ["read", "bash", "write"], extensions: false, skills: false } as any;
    const readerConfig = { name: "bg-reader", builtinToolNames: ["read", "grep"], extensions: false, skills: false } as any;
    registerAgents(new Map([["bg-worker", workerConfig], ["bg-reader", readerConfig]]));
    const { ctx, ui } = makeCtx(dir);
    const pi: any = { on: vi.fn(() => () => {}) };
    bindBackground(pi, manager as any);
    const workerId = manager.spawn({} as any, ctx, "bg-worker" as any, "work", { description: "worker" });
    await waitFor(() => runs.length === 1, "worker to run");

    // Phase 1: revoke then restore with a new role config while confirmation is open.
    let resolveConfirm!: (value: boolean) => void;
    ui.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveConfirm = resolve; }));
    const launch1 = makeLaunch();
    const pending1 = requestBackground(ctx, {
      id: "revive-pending-1",
      worker: workerId,
      command: "npm run build",
      cwd: dir,
      seconds: 60,
      launch: launch1.launch as any,
    });
    await waitFor(() => ui.confirm.mock.calls.length === 1, "first confirmation shown");
    registerAgents(new Map([
      ["bg-worker", { ...workerConfig, builtinToolNames: ["read", "write"] }],
      ["bg-reader", readerConfig],
    ]));
    registerAgents(new Map([
      ["bg-worker", { ...workerConfig, builtinToolNames: ["read", "bash", "write"] }],
      ["bg-reader", readerConfig],
    ]));
    resolveConfirm(true);
    await expect(pending1).rejects.toThrow(/no longer valid|revoked|changed/i);
    expect(launch1.launch).not.toHaveBeenCalled();

    // Phase 2: revocation observed while confirmation is pending cancels it;
    // a late approval still starts nothing.
    let resolveConfirm2!: (value: boolean) => void;
    ui.confirm.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveConfirm2 = resolve; }));
    const launch2 = makeLaunch();
    const pending2 = requestBackground(ctx, {
      id: "revive-pending-2",
      worker: workerId,
      command: "npm run build",
      cwd: dir,
      seconds: 60,
      launch: launch2.launch as any,
    });
    await waitFor(() => ui.confirm.mock.calls.length === 2, "second confirmation shown");
    registerAgents(new Map([
      ["bg-worker", { ...workerConfig, enabled: false }],
      ["bg-reader", readerConfig],
    ]));
    recheckBackgroundAuthorizations(manager);
    await expect(pending2).rejects.toThrow(/revoked|disabled/i);
    expect(launch2.launch).not.toHaveBeenCalled();
    resolveConfirm2(true);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(launch2.launch).not.toHaveBeenCalled();

    // Restoring the role allows a brand-new approval (and only a new one).
    registerAgents(new Map([
      ["bg-worker", { ...workerConfig }],
      ["bg-reader", readerConfig],
    ]));
    ui.confirm.mockResolvedValueOnce(true);
    const launch3 = makeLaunch();
    const receipt = await requestBackground(ctx, {
      id: "revive-fresh",
      worker: workerId,
      command: "npm run build",
      cwd: dir,
      seconds: 60,
      launch: launch3.launch as any,
    });
    expect(launch3.launch).toHaveBeenCalledTimes(1);
    expect(listBackgroundTasks(ctx, manager).map(task => task.id)).toEqual([receipt]);

    // Phase 3: a running task stopped by revocation stays dead after restoration.
    registerAgents(new Map([
      ["bg-worker", { ...workerConfig, builtinToolNames: ["read", "write"] }],
      ["bg-reader", readerConfig],
    ]));
    recheckBackgroundAuthorizations(manager);
    expect(launch3.stopSignal?.aborted).toBe(true);
    registerAgents(new Map([
      ["bg-worker", { ...workerConfig }],
      ["bg-reader", readerConfig],
    ]));
    recheckBackgroundAuthorizations(manager);
    expect(launch3.stopSignal?.aborted).toBe(true);
    launch3.finish({ exitCode: null, reason: "cancelled" });
    await Promise.all(backgroundCompletions(manager));
    expect(listBackgroundTasks(ctx, manager)[0]?.status).toBe("stopped");

    runs[0].resolve({ aborted: true });
    await Promise.allSettled([manager.getRecord(workerId)?.promise]);
  });
});
