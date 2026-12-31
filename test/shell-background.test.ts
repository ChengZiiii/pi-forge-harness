import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { acquireWindowsShellSerialSlot } from "../src/forge/shell/win-serial.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import {
  __resetBackgroundForTests,
  __setBackgroundApprovalTimeoutForTests,
  __setBackgroundShutdownGraceForTests,
  adoptBackground,
  backgroundCompletions,
  bindBackground,
  formatBackgroundTaskDetails,
  getBackgroundTask,
  listBackgroundTasks,
  recheckBackgroundAuthorizations,
  requestBackground,
  shutdownBackground,
  stopBackgroundTask,
  type BackgroundRequestContext,
  type BackgroundTaskView,
} from "../src/forge/shell/background.js";
import type {
  BackgroundAuthorizationInput,
  BackgroundAuthorizationResult,
  BackgroundCommandAdmission,
  BackgroundManagerPort,
  BackgroundPermissionOwner,
  BackgroundRequesterSnapshot,
} from "../src/forge/shell/background-contract.js";
import { __resetProgressForTests } from "../src/forge/shell/progress.js";
import { clearSessionPermissionState, invalidateInheritedPermissionEpochs, invalidateProjectPermissionEpochs, setSessionApprovalMemory, setSessionPermissionOverride } from "../src/forge/permission-mode.js";
import { clearTrustedProjectRoot } from "../src/project-trust.js";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";

class FakeManager implements BackgroundManagerPort {
  capacityMax = 3;
  seats = new Map<string, { requestId: string; worker?: string; cwd?: string }>();
  seq = 0;
  admitCalls = 0;
  validateCalls = 0;
  admitOverride?: (input: { ctx: any; worker?: string; cwd: string; requestId: string }) => BackgroundCommandAdmission | undefined;
  validateOverride?: (input: BackgroundAuthorizationInput) => BackgroundAuthorizationResult;
  requesterOverrides: Partial<BackgroundRequesterSnapshot> = {};
  ownerListeners = new Set<(ownerId: string, reason: string) => void>();
  probe?: (cwd: string) => boolean;
  permissionOwnerFor?: (input: { ctx: any; worker?: string }) => BackgroundPermissionOwner | undefined;

  setUnconfirmedShellProbe(probe: ((cwd: string) => boolean) | undefined): void {
    this.probe = probe;
  }

  getBackgroundCapacity() {
    return { active: this.seats.size, max: this.capacityMax, running: 0, starting: 0, commands: this.seats.size };
  }

  admitBackgroundCommand(input: { ctx: any; worker?: string; cwd: string; requestId: string }): BackgroundCommandAdmission {
    this.admitCalls++;
    const custom = this.admitOverride?.(input);
    if (custom) return custom;
    try {
      if (this.probe?.(input.cwd)) {
        return { ok: false, code: "unconfirmed", reason: "an unconfirmed foreground shell may still be writing in this workspace" };
      }
    } catch {
      return { ok: false, code: "unconfirmed", reason: "foreground shell state could not be verified" };
    }
    if (this.seats.size >= this.capacityMax) {
      return { ok: false, code: "capacity", reason: "capacity limit reached" };
    }
    const sessionId = input.ctx.sessionManager.getSessionId();
    const project = canonicalClaimPath(input.ctx.cwd);
    const requester: BackgroundRequesterSnapshot = {
      sessionId,
      project,
      ...(input.worker ? { worker: input.worker, workerType: "bg-worker" } : {}),
      ancestors: [],
      roleFingerprint: "rf",
      authDigest: "digest",
      ...this.requesterOverrides,
    };
    const seatId = `seat-${++this.seq}`;
    this.seats.set(seatId, {
      requestId: input.requestId,
      ...(input.worker ? { worker: input.worker } : {}),
      cwd: canonicalClaimPath(input.cwd),
    });
    let released = false;
    return {
      ok: true,
      seatId,
      requester,
      release: () => {
        if (released) return false;
        released = true;
        return this.seats.delete(seatId);
      },
    };
  }

  validateBackgroundAuthorization(input: BackgroundAuthorizationInput): BackgroundAuthorizationResult {
    this.validateCalls++;
    return this.validateOverride?.(input) ?? { ok: true };
  }

  resolveBackgroundPermissionOwner(input: { ctx: any; worker?: string }): BackgroundPermissionOwner | undefined {
    if (this.permissionOwnerFor) return this.permissionOwnerFor(input);
    return input.worker ? {
      sessionId: input.ctx.sessionManager.getSessionId(),
      project: input.ctx.cwd,
      projectTrusted: false,
      isProjectTrusted: () => false,
    } : undefined;
  }

  onOwnerStopped(listener: (ownerId: string, reason: string) => void): () => void {
    this.ownerListeners.add(listener);
    return () => this.ownerListeners.delete(listener);
  }

  notifyOwner(ownerId: string, reason = "stopped"): void {
    for (const listener of [...this.ownerListeners]) listener(ownerId, reason);
  }
}

function makeCtx(project: string, options: { sessionId?: string; hasUI?: boolean; confirm?: any } = {}) {
  let sessionId = options.sessionId ?? "session-a";
  const ui: any = {
    confirm: options.confirm ?? vi.fn(),
    notify: vi.fn(),
    editor: vi.fn(),
    select: vi.fn(),
    setWidget: vi.fn(),
  };
  const ctx: any = {
    hasUI: options.hasUI ?? true,
    cwd: project,
    mode: "tui",
    sessionManager: { getSessionId: () => sessionId },
    ui,
  };
  return { ctx, ui, setSessionId: (value: string) => { sessionId = value; } };
}

function makePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const on = vi.fn((event: string, handler: (...args: any[]) => any) => {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
    return () => {
      const current = handlers.get(event) ?? [];
      handlers.set(event, current.filter(item => item !== handler));
    };
  });
  const pi: any = { on };
  const emit = (event: string, ...args: any[]) => {
    for (const handler of [...(handlers.get(event) ?? [])]) handler(...args);
  };
  return { pi, emit, handlers };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeLaunch() {
  let count = 0;
  let stopSignal: AbortSignal | undefined;
  let outputFn: ((chunk: string) => void) | undefined;
  let resolveDone!: (value: any) => void;
  let rejectDone!: (error: unknown) => void;
  const launch = vi.fn(async (stop: AbortSignal, output: (chunk: string) => void) => {
    count++;
    stopSignal = stop;
    outputFn = output;
    const done = new Promise<any>((res, rej) => { resolveDone = res; rejectDone = rej; });
    return { done };
  });
  return {
    launch,
    get count() { return count; },
    get stopSignal() { return stopSignal; },
    output(text: string) { outputFn?.(text); },
    finish(outcome: any) { resolveDone(outcome); },
    fail(error: unknown) { rejectDone(error); },
  };
}

async function microtasks(times = 12): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

let dir = "";
let manager: FakeManager;
let pi: ReturnType<typeof makePi>;
let ctxA: ReturnType<typeof makeCtx>;

let agentDir = "";
let originalAgentDirEnv: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "forge-bg-"));
  agentDir = mkdtempSync(join(tmpdir(), "forge-bg-agent-"));
  originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  clearTrustedProjectRoot();
  clearSessionPermissionState("session-a");
  manager = new FakeManager();
  pi = makePi();
  ctxA = makeCtx(dir);
  bindBackground(pi.pi, manager as any);
  pi.emit("session_start", {}, ctxA.ctx);
});

afterEach(() => {
  __resetBackgroundForTests();
  __resetProgressForTests();
  vi.useRealTimers();
  clearTrustedProjectRoot();
  clearSessionPermissionState("session-a");
  if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

function request(overrides: Partial<BackgroundRequestContext> & { launch: BackgroundRequestContext["launch"] }, ctx = ctxA.ctx): Promise<string> {
  return requestBackground(ctx, {
    id: "call-1",
    command: "npm run build --token=SECRET",
    cwd: dir,
    seconds: 600,
    ...overrides,
  });
}

describe("background approval (5.1)", () => {
  it.each(["retarget", "replace", "unchanged"])("checks the isolated Worker cwd after serial wait: %s", async change => {
    const cwd = join(dir, "worktree");
    const target = mkdtempSync(join(dir, "approved-"));
    if (change === "retarget") symlinkSync(target, cwd, "junction");
    else mkdirSync(cwd);
    ctxA.ui.confirm.mockResolvedValue(true);
    const spawn = makeLaunch();
    const queued = deferred<void>();
    const deadline = performance.now() + 10_000;
    const blocker = await acquireWindowsShellSerialSlot("host", { deadline });
    const pending = request({ worker: "worker-1", cwd, launch: async (signal, output, beforeSpawn) => {
      const waiting = acquireWindowsShellSerialSlot("host", { signal, deadline });
      queued.resolve();
      const slot = await waiting;
      try {
        beforeSpawn!();
        return spawn.launch(signal, output);
      } finally { slot.release(); }
    } });
    try {
      await Promise.race([queued.promise, pending]);
      if (change === "retarget") {
        unlinkSync(cwd);
        symlinkSync(mkdtempSync(join(dir, "other-")), cwd, "junction");
      } else if (change === "replace") {
        renameSync(cwd, join(dir, "old"));
        mkdirSync(cwd);
      }
    } finally { blocker.release(); }
    if (change === "unchanged") {
      await expect(pending).resolves.toBeTruthy();
      expect(spawn.count).toBe(1);
      spawn.finish({ exitCode: 0 });
    } else {
      await expect(pending).rejects.toThrow(/directory changed before spawn/i);
      expect(spawn.count).toBe(0);
      expect(manager.seats.size).toBe(0);
    }
  });

  it("shows a private preview with exact command, directory, initiator and budget; rejection never launches", async () => {
    ctxA.ui.confirm.mockResolvedValue(false);
    const launch = makeLaunch();
    await expect(request({ launch: launch.launch })).rejects.toThrow(/not started|rejected/i);
    expect(ctxA.ui.confirm).toHaveBeenCalledTimes(1);
    const [title, message, options] = ctxA.ui.confirm.mock.calls[0];
    expect(title).toMatch(/background/i);
    expect(message).toContain("npm run build --token=SECRET");
    expect(message).toContain(dir);
    expect(message).toContain("Main session");
    expect(message).toContain("600s");
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(launch.count).toBe(0);
    expect(launch.launch).not.toHaveBeenCalled();
    expect(manager.seats.size).toBe(0);
    expect(listBackgroundTasks(ctxA.ctx, manager)).toEqual([]);
  });

  it("rejects without confirmation UI, with forged approval values, and with invalid budgets", async () => {
    const launch = makeLaunch();
    const noUi = makeCtx(dir, { hasUI: false });
    await expect(request({ launch: launch.launch }, noUi.ctx)).rejects.toThrow(/confirmation UI/i);
    expect(noUi.ui.confirm).not.toHaveBeenCalled();
    expect(launch.count).toBe(0);

    const noConfirm = makeCtx(dir);
    noConfirm.ctx.ui.confirm = undefined;
    await expect(request({ launch: launch.launch }, noConfirm.ctx)).rejects.toThrow(/confirmation UI/i);
    expect(launch.count).toBe(0);

    for (const forged of ["true", 1, {}, "yes"]) {
      const forgedCtx = makeCtx(dir, { confirm: vi.fn(async () => forged) });
      await expect(request({ id: `forged-${String(forged)}`, launch: launch.launch }, forgedCtx.ctx)).rejects.toThrow(/not started|rejected/i);
    }
    expect(launch.count).toBe(0);

    for (const seconds of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const c = makeCtx(dir, { confirm: vi.fn(async () => true) });
      await expect(request({ id: `bad-budget-${String(seconds)}`, seconds, launch: launch.launch }, c.ctx)).rejects.toThrow(/budget/i);
      expect(c.ui.confirm).not.toHaveBeenCalled();
    }
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it("expires approval and ignores late approval even when the UI ignores abort signals", async () => {
    vi.useFakeTimers();
    __setBackgroundApprovalTimeoutForTests(1000);
    const pendingConfirm = deferred<boolean>();
    const signals: AbortSignal[] = [];
    const confirm = vi.fn((_title: string, _message: string, options: { signal: AbortSignal }) => {
      signals.push(options.signal);
      return pendingConfirm.promise;
    });
    const c = makeCtx(dir, { confirm });
    const launch = makeLaunch();
    const pending = request({ id: "expire-1", launch: launch.launch }, c.ctx);
    await microtasks();
    expect(confirm).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    await expect(pending).rejects.toThrow(/expired/i);
    expect(signals[0].aborted).toBe(true);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
    // Late approval arrives after expiry: must start nothing and not throw unhandled.
    pendingConfirm.resolve(true);
    await microtasks();
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
    expect(listBackgroundTasks(c.ctx, manager)).toEqual([]);
  });

  it("cancels promptly while confirmation is pending and ignores late approval", async () => {
    __setBackgroundApprovalTimeoutForTests(120_000);
    const pendingConfirm = deferred<boolean>();
    let dialogSignal: AbortSignal | undefined;
    const confirm = vi.fn((_title: string, _message: string, options: { signal: AbortSignal }) => {
      dialogSignal = options.signal;
      return pendingConfirm.promise;
    });
    const c = makeCtx(dir, { confirm });
    const launch = makeLaunch();
    const call = new AbortController();
    const pending = request({ id: "cancel-1", signal: call.signal, launch: launch.launch }, c.ctx);
    await microtasks();
    expect(confirm).toHaveBeenCalledTimes(1);
    call.abort();
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(dialogSignal?.aborted).toBe(true);
    pendingConfirm.resolve(true);
    await microtasks();
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it("cancels promptly through ownerSignal and does not launch", async () => {
    const pendingConfirm = deferred<boolean>();
    const c = makeCtx(dir, { confirm: vi.fn(() => pendingConfirm.promise) });
    const launch = makeLaunch();
    const owner = new AbortController();
    const pending = request({ id: "cancel-owner", ownerSignal: owner.signal, launch: launch.launch }, c.ctx);
    await microtasks();
    owner.abort();
    await expect(pending).rejects.toThrow(/cancelled/i);
    pendingConfirm.resolve(true);
    await microtasks();
    expect(launch.count).toBe(0);
  });

  it("rejects environment, directory or session changes that happen during confirmation", async () => {
    const env: NodeJS.ProcessEnv = { PATH: "/bin", SECRET: "one" };
    let resolveConfirm!: (value: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { resolveConfirm = resolve; }));
    const c = makeCtx(dir, { confirm });
    const launch = makeLaunch();
    const pending = request({ id: "env-change", env, launch: launch.launch }, c.ctx);
    await microtasks();
    env.SECRET = "two";
    resolveConfirm(true);
    await expect(pending).rejects.toThrow(/environment changed/i);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);

    const req: any = {
      id: "cwd-change",
      command: "npm run build",
      cwd: dir,
      seconds: 600,
      launch: launch.launch,
    };
    const c2 = makeCtx(dir, { confirm: vi.fn(async () => { req.cwd = join(dir, "sub"); return true; }) });
    const fs = await import("node:fs");
    fs.mkdirSync(join(dir, "sub"), { recursive: true });
    await expect(requestBackground(c2.ctx, req)).rejects.toThrow(/changed after approval/i);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);

    const c3 = makeCtx(dir, { confirm: vi.fn(async () => { c3.ctx.cwd = join(dir, "sub"); return true; }) });
    await expect(request({ id: "project-change", launch: launch.launch }, c3.ctx)).rejects.toThrow(/changed/i);
    expect(launch.count).toBe(0);
  });

  it("rejects cross-session requests and cross-session replays with zero launches", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "cross-1", launch: launch.launch });
    expect(launch.count).toBe(1);
    expect(typeof receipt).toBe("string");

    const ctxB = makeCtx(dir, { sessionId: "session-b", confirm: vi.fn(async () => true) });
    // A new call id from another session is not bound to this runtime.
    await expect(request({ id: "cross-2", launch: launch.launch }, ctxB.ctx)).rejects.toThrow(/unavailable/i);
    // Replaying the same call id from another session is rejected as well.
    await expect(request({ id: "cross-1", launch: launch.launch }, ctxB.ctx)).rejects.toThrow(/unavailable|replay/i);
    expect(launch.count).toBe(1);
    // Session B cannot list, view or stop session A's task.
    expect(listBackgroundTasks(ctxB.ctx, manager)).toEqual([]);
    expect(getBackgroundTask(ctxB.ctx, manager, receipt)).toBeUndefined();
    expect(stopBackgroundTask(ctxB.ctx, manager, receipt)).toMatchObject({ ok: false });
    expect(launch.stopSignal?.aborted).toBe(false);
  });

  it("cancels a pending confirmation when the owner stops or authorization is revoked", async () => {
    const launch = makeLaunch();

    const pendingOwner = deferred<boolean>();
    let ownerDialogSignal: AbortSignal | undefined;
    const c1 = makeCtx(dir, {
      confirm: vi.fn((_title: string, _message: string, options: { signal: AbortSignal }) => {
        ownerDialogSignal = options.signal;
        return pendingOwner.promise;
      }),
    });
    const ownerPending = request({ id: "pending-owner", worker: "worker-1", launch: launch.launch }, c1.ctx);
    await microtasks();
    manager.notifyOwner("worker-1", "resumed");
    await expect(ownerPending).rejects.toThrow(/parent cancelled|not started/i);
    expect(ownerDialogSignal?.aborted).toBe(true);
    pendingOwner.resolve(true);
    await microtasks();
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);

    const pendingRevoke = deferred<boolean>();
    let revokeDialogSignal: AbortSignal | undefined;
    const c2 = makeCtx(dir, {
      confirm: vi.fn((_title: string, _message: string, options: { signal: AbortSignal }) => {
        revokeDialogSignal = options.signal;
        return pendingRevoke.promise;
      }),
    });
    const revokePending = request({ id: "pending-revoke", worker: "worker-1", launch: launch.launch }, c2.ctx);
    await microtasks();
    manager.validateOverride = () => ({ ok: false, code: "revoked", reason: "role disabled" });
    recheckBackgroundAuthorizations(manager as any);
    await expect(revokePending).rejects.toThrow(/authorization revoked|revoked/i);
    expect(revokeDialogSignal?.aborted).toBe(true);
    pendingRevoke.resolve(true);
    await microtasks();
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it("rejects cross-role and payload replays for the same call id", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    manager.requesterOverrides = { ancestors: ["parent-1"] };
    const receipt = await request({ id: "role-1", worker: "worker-1", launch: launch.launch });
    expect(launch.count).toBe(1);
    // Same id, different worker role: rejected before admission or launch.
    const admitBefore = manager.admitCalls;
    await expect(request({ id: "role-1", worker: "worker-2", launch: launch.launch })).rejects.toThrow(/replay|already used/i);
    expect(manager.admitCalls).toBe(admitBefore);
    // Same id, different command payload.
    await expect(request({ id: "role-1", worker: "worker-1", command: "npm test", launch: launch.launch })).rejects.toThrow(/replay|already used/i);
    expect(launch.count).toBe(1);
    expect(getBackgroundTask(ctxA.ctx, manager, receipt)?.status).toBe("running");
  });
});

describe("background admission and launch (5.2)", () => {
  it("revalidates authorization and capacity after approval before launching", async () => {
    const launch = makeLaunch();
    let resolveConfirm!: (value: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { resolveConfirm = resolve; }));
    const c = makeCtx(dir, { confirm });
    const pending = request({ id: "revoke-1", launch: launch.launch }, c.ctx);
    await microtasks();
    manager.validateOverride = () => ({ ok: false, code: "revoked", reason: "role disabled" });
    resolveConfirm(true);
    await expect(pending).rejects.toThrow(/no longer valid/i);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);

    manager.validateOverride = undefined;
    const c2 = makeCtx(dir, { confirm: vi.fn(async () => true) });
    const pendingCapacity = request({ id: "capacity-1", launch: launch.launch }, c2.ctx);
    manager.capacityMax = 0;
    await expect(pendingCapacity).rejects.toThrow(/capacity/i);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it("rejects conflicts and unconfirmed foreground shells before asking the user", async () => {
    const launch = makeLaunch();
    manager.admitOverride = () => ({ ok: false, code: "conflict", reason: "resource conflict with active attempt w" });
    await expect(request({ id: "conflict-1", launch: launch.launch })).rejects.toThrow(/conflict/i);
    expect(ctxA.ui.confirm).not.toHaveBeenCalled();
    expect(launch.count).toBe(0);

    manager.admitOverride = undefined;
    manager.probe = () => true;
    await expect(request({ id: "unconfirmed-1", launch: launch.launch })).rejects.toThrow(/unconfirmed/i);
    expect(ctxA.ui.confirm).not.toHaveBeenCalled();
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it("returns a real queryable task id while running, and same-id duplicates start at most once", async () => {
    let resolveConfirm!: (value: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { resolveConfirm = resolve; }));
    const c = makeCtx(dir, { confirm });
    const launch = makeLaunch();
    const first = request({ id: "dup-1", launch: launch.launch }, c.ctx);
    await microtasks();
    // Concurrent duplicate while confirmation is still pending: zero second launch.
    await expect(request({ id: "dup-1", launch: launch.launch }, c.ctx)).rejects.toThrow(/already used|starting/i);
    resolveConfirm(true);
    const receipt = await first;
    expect(launch.count).toBe(1);
    expect(manager.seats.size).toBe(1);

    // Live duplicate returns the original id and does not launch again.
    const duplicate = await request({ id: "dup-1", launch: launch.launch }, c.ctx);
    expect(duplicate).toBe(receipt);
    expect(launch.count).toBe(1);

    const view = getBackgroundTask(c.ctx, manager, receipt)!;
    expect(view.id).toBe(receipt);
    expect(view.status).toBe("running");
    expect(view.occupancyRetained).toBe(false);
    expect(listBackgroundTasks(c.ctx, manager).map(task => task.id)).toEqual([receipt]);

    // Terminal replay starts nothing.
    launch.finish({ exitCode: 0 });
    await Promise.all(backgroundCompletions(manager));
    await expect(request({ id: "dup-1", launch: launch.launch }, c.ctx)).rejects.toThrow(/already used/i);
    expect(launch.count).toBe(1);
    expect(getBackgroundTask(c.ctx, manager, receipt)?.status).toBe("completed");
  });

  it("does not return a live duplicate when the attempt/role binding is no longer valid", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "binding-1", worker: "worker-1", launch: launch.launch });
    expect(launch.count).toBe(1);
    manager.validateOverride = () => ({ ok: false, code: "revoked", reason: "worker attempt changed" });
    await expect(request({ id: "binding-1", worker: "worker-1", launch: launch.launch })).rejects.toThrow(/no longer valid|replay/i);
    expect(launch.count).toBe(1);
    expect(launch.stopSignal?.aborted).toBe(true);
    launch.finish({ exitCode: null, reason: "cancelled" });
    await Promise.all(backgroundCompletions(manager));
    expect(getBackgroundTask(ctxA.ctx, manager, receipt)?.status).toBe("stopped");
  });

  it("completes once, releases the seat, and keeps notifications free of raw command/output", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "complete-1", launch: launch.launch });
    expect(launch.count).toBe(1);
    expect(manager.seats.size).toBe(1);
    launch.output("building...\nsecret-token-123\n");
    launch.finish({ exitCode: 0 });
    await Promise.all(backgroundCompletions(manager));
    expect(manager.seats.size).toBe(0);
    const view = getBackgroundTask(ctxA.ctx, manager, receipt)!;
    expect(view.status).toBe("completed");
    expect(view.exitCode).toBe(0);
    expect(view.outputTail).toEqual(["building...", "secret-token-123"]);
    expect(view.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(ctxA.ui.notify).toHaveBeenCalledTimes(1);
    const [message] = ctxA.ui.notify.mock.calls[0];
    expect(message).toContain(receipt);
    expect(message).toContain("finished");
    expect(message).not.toContain("SECRET");
    expect(message).not.toContain("secret-token-123");
    expect(message).not.toContain("--token");
    // Repeated settle/notification attempts do not duplicate the notice.
    await Promise.all(backgroundCompletions(manager));
    expect(ctxA.ui.notify).toHaveBeenCalledTimes(1);
    // Custom sink receives one bounded view as well.
    __resetBackgroundForTests();
    const sink = vi.fn();
    const pi2 = makePi();
    const manager2 = new FakeManager();
    bindBackground(pi2.pi, manager2 as any, sink);
    const c2 = makeCtx(dir, { confirm: vi.fn(async () => true) });
    const l2 = makeLaunch();
    const r2 = await requestBackground(c2.ctx, { id: "sink-1", command: "npm test --secret=1", cwd: dir, seconds: 60, launch: l2.launch });
    l2.finish({ exitCode: 0 });
    await Promise.all(backgroundCompletions(manager2));
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink.mock.calls[0][0]).toBe(r2);
    expect(sink.mock.calls[0][1].commandSummary).toBe("npm test");
    expect(sink.mock.calls[0][1].commandSummary).not.toContain("secret");
  });

  it("does not treat a failed launch receipt as a started task", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = vi.fn(async () => { throw new Error("spawn failed"); });
    await expect(request({ id: "spawn-fail", launch })).rejects.toThrow(/spawn failed/);
    expect(manager.seats.size).toBe(0);
    expect(listBackgroundTasks(ctxA.ctx, manager)).toEqual([]);
    // No implicit foreground retry happened.
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("retains tail lines and marks a large output chunk truncated", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "large-output", launch: launch.launch });
    launch.output("x".repeat(70000) + "\nfirst\nlast\n");
    launch.finish({ exitCode: 0 });
    await Promise.all(backgroundCompletions(manager));
    const view = getBackgroundTask(ctxA.ctx, manager, receipt)!;
    expect(view.outputTail.slice(-2)).toEqual(["first", "last"]);
    expect(view.outputTruncated).toBe(true);
  });

  it("bounds and sanitizes output summaries", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "output-1", launch: launch.launch });
    const longLine = `\u001b[31m${"x".repeat(500)}\u001b[0m`;
    launch.output(`${longLine}\n` + Array.from({ length: 40 }, (_, i) => `line-${i}\n`).join("") + "tail-without-newline");
    launch.finish({ exitCode: 0 });
    await Promise.all(backgroundCompletions(manager));
    const view = getBackgroundTask(ctxA.ctx, manager, receipt)!;
    expect(view.outputTail.length).toBeLessThanOrEqual(20);
    expect(view.outputTail.every(line => line.length <= 201)).toBe(true);
    expect(view.outputTail.every(line => !line.includes("\u001b"))).toBe(true);
    expect(view.outputTruncated).toBe(true);
    expect(view.outputLineCount).toBeGreaterThan(20);
    expect(view.outputTail[view.outputTail.length - 1]).toBe("tail-without-newline");
    const details = formatBackgroundTaskDetails(view);
    expect(details).toContain(receipt);
    expect(details).toContain("npm run build");
    expect(details).not.toContain("--token=SECRET");
    expect(details).not.toContain("SECRET");
  });
});

describe("background termination, notifications and lifecycle (5.3)", () => {
  it("times out with a verified stop request and reports timeout", async () => {
    vi.useFakeTimers();
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const pending = request({ id: "timeout-1", seconds: 10, launch: launch.launch });
    await microtasks();
    const receipt = await pending;
    expect(launch.stopSignal?.aborted).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(launch.stopSignal?.aborted).toBe(true);
    expect(getBackgroundTask(ctxA.ctx, manager, receipt)?.status).toBe("stopping");
    launch.finish({ exitCode: null, reason: "cancelled" });
    await Promise.all(backgroundCompletions(manager));
    const view = getBackgroundTask(ctxA.ctx, manager, receipt)!;
    expect(view.status).toBe("error");
    expect(view.reason).toBe("timeout");
    expect(manager.seats.size).toBe(0);
    expect(ctxA.ui.notify).toHaveBeenCalledTimes(1);
  });

  it("user stop requests termination and releases occupancy only after confirmation", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "stop-1", launch: launch.launch });
    const result = stopBackgroundTask(ctxA.ctx, manager, receipt);
    expect(result).toMatchObject({ ok: true, status: "stopping" });
    expect(launch.stopSignal?.aborted).toBe(true);
    // Occupancy is still held while stopping is unverified.
    expect(manager.seats.size).toBe(1);
    launch.finish({ exitCode: null, reason: "cancelled" });
    await Promise.all(backgroundCompletions(manager));
    const view = getBackgroundTask(ctxA.ctx, manager, receipt)!;
    expect(view.status).toBe("stopped");
    expect(view.reason).toBe("stopped by user");
    expect(manager.seats.size).toBe(0);
    // Second stop on terminal task is a no-op.
    expect(stopBackgroundTask(ctxA.ctx, manager, receipt)).toMatchObject({ ok: false });
    expect(ctxA.ui.notify).toHaveBeenCalledTimes(1);
  });

  it("unknown stop releases occupancy, reports unobserved root exit, and never blind-kills or retries", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "unknown-1", launch: launch.launch });
    launch.finish({ exitCode: null, reason: "cancelled", unknown: true, rootExited: false, stopRequested: true });
    await Promise.all(backgroundCompletions(manager));
    const view = getBackgroundTask(ctxA.ctx, manager, receipt)!;
    expect(view.status).toBe("unknown");
    expect(view.reason).toMatch(/root exit not observed/i);
    expect(view.rootExitObserved).not.toBe(true);
    expect(view.occupancyRetained).toBe(false);
    expect(manager.seats.size).toBe(0);
    expect(ctxA.ui.notify).toHaveBeenCalledTimes(1);
    const stopped = stopBackgroundTask(ctxA.ctx, manager, receipt);
    expect(stopped.ok).toBe(false);
    expect(stopped.reason).toMatch(/unknown/i);
    expect(manager.seats.size).toBe(0);
    await shutdownBackground(manager as any, "test shutdown");
    expect(manager.seats.size).toBe(0);
    expect(ctxA.ui.notify).toHaveBeenCalledTimes(1);
    expect(listBackgroundTasks(ctxA.ctx, manager)).toEqual([]);
  });

  it("executor lost contact is visibly marked lost and releases occupancy", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "lost-1", launch: launch.launch });
    launch.fail(new Error("pipe lost"));
    await Promise.all(backgroundCompletions(manager));
    const view = getBackgroundTask(ctxA.ctx, manager, receipt)!;
    expect(view.status).toBe("lost");
    expect(view.reason).toMatch(/lost contact/i);
    expect(view.occupancyRetained).toBe(false);
    expect(manager.seats.size).toBe(0);
    expect(ctxA.ui.notify).toHaveBeenCalledTimes(1);
  });

  it("parent cancellation and owner signal abort stop the task; unrelated agent stops do not", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    manager.requesterOverrides = { ancestors: ["parent-1"] };
    const launch = makeLaunch();
    const receipt = await request({ id: "parent-1", worker: "worker-1", launch: launch.launch });
    manager.notifyOwner("unrelated-agent");
    expect(launch.stopSignal?.aborted).toBe(false);
    manager.notifyOwner("parent-1", "parent aborted");
    expect(launch.stopSignal?.aborted).toBe(true);
    launch.finish({ exitCode: null, reason: "cancelled" });
    await Promise.all(backgroundCompletions(manager));
    expect(getBackgroundTask(ctxA.ctx, manager, receipt)).toMatchObject({
      status: "stopped",
      reason: expect.stringContaining("parent cancelled"),
    });
    expect(manager.seats.size).toBe(0);

    // ownerSignal cancellation path
    manager.requesterOverrides = {};
    const owner = new AbortController();
    const l2 = makeLaunch();
    const r2 = await request({ id: "owner-signal-1", ownerSignal: owner.signal, launch: l2.launch });
    owner.abort();
    expect(l2.stopSignal?.aborted).toBe(true);
    l2.finish({ exitCode: null, reason: "cancelled" });
    await Promise.all(backgroundCompletions(manager));
    expect(getBackgroundTask(ctxA.ctx, manager, r2)).toMatchObject({
      status: "stopped",
      reason: expect.stringContaining("parent cancelled"),
    });
  });

  it("detects revoked authorization while running and stops with verification", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "revoked-1", worker: "worker-1", launch: launch.launch });
    manager.validateOverride = () => ({ ok: false, code: "revoked", reason: "role disabled" });
    recheckBackgroundAuthorizations(manager as any);
    expect(launch.stopSignal?.aborted).toBe(true);
    launch.finish({ exitCode: null, reason: "cancelled" });
    await Promise.all(backgroundCompletions(manager));
    const view = getBackgroundTask(ctxA.ctx, manager, receipt)!;
    expect(view.status).toBe("stopped");
    expect(view.reason).toMatch(/authorization revoked/i);
    expect(manager.seats.size).toBe(0);
  });

  it("shutdown stops live tasks, bounds waiting, marks hung tasks unknown, and releases the seat", async () => {
    vi.useFakeTimers();
    __setBackgroundShutdownGraceForTests(100);
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "shutdown-1", launch: launch.launch });
    expect(getBackgroundTask(ctxA.ctx, manager, receipt)?.status).toBe("running");
    const shutting = shutdownBackground(manager as any, "session shutdown");
    await microtasks();
    expect(launch.stopSignal?.aborted).toBe(true);
    vi.advanceTimersByTime(100);
    await shutting;
    expect(manager.seats.size).toBe(0);
    expect(ctxA.ui.notify).toHaveBeenCalledTimes(1);
    expect(listBackgroundTasks(ctxA.ctx, manager)).toEqual([]);
    // A late completion cannot emit a duplicate notice or reclaim a seat twice.
    launch.finish({ exitCode: 0 });
    await microtasks(20);
    expect(manager.seats.size).toBe(0);
    expect(ctxA.ui.notify).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["rg needle .", /Search|搜索/], ["npm test", /Build\/test|构建\/测试/], ["printf hello", /Command|命令/],
  ] as const)("shows the actual category of promoted %s", async (command, label) => {
    vi.useFakeTimers();
    ctxA.ctx.mode = "rpc";
    const done = deferred<any>();
    await adoptBackground(ctxA.ctx, {
      id: "category", command, cwd: dir, seconds: 120, env: {}, startedAt: Date.now(),
      handle: { done: done.promise, stop() {} }, attachOutput() {},
    });
    vi.advanceTimersByTime(1000);
    const lines = ctxA.ui.setWidget.mock.lastCall[1];
    expect(lines[0]).toMatch(label);
    expect(lines[1]).toMatch(/background|后台/);
    done.resolve({ exitCode: 0, rootExited: true });
    await Promise.all(backgroundCompletions(manager));
  });

  it("adopts a foreground deadline handle as an owned task without a new approval or launch", async () => {
    const done = deferred<any>();
    let stopCause: string | undefined;
    let outputSink: ((chunk: string) => void) | undefined;
    const settled: BackgroundTaskView[] = [];
    const promoted = {
      id: "promote-call",
      command: "npm test -- --watch",
      cwd: dir,
      seconds: 120,
      env: { PATH: "/bin" },
      startedAt: Date.now() - 500,
      handle: {
        done: done.promise,
        stop: (cause?: string) => { stopCause = cause; },
      },
      attachOutput: (sink: (chunk: string) => void) => { outputSink = sink; },
      onSettled: (view: BackgroundTaskView) => settled.push(view),
    };
    const taskId = await adoptBackground(ctxA.ctx as any, promoted);
    expect(taskId).toMatch(/^bg-/);
    expect(ctxA.ui.confirm).not.toHaveBeenCalled();
    expect(manager.seats.size).toBe(1);
    expect(getBackgroundTask(ctxA.ctx, manager as any, taskId)).toMatchObject({
      status: "running", requestId: "promote-call", initiator: "main", commandSummary: "npm test",
    });
    outputSink?.("promoted output\n");
    expect(getBackgroundTask(ctxA.ctx, manager as any, taskId)?.outputTail).toContain("promoted output");

    // Duplicate adoption of the same call identity must not create a second task or seat.
    await expect(adoptBackground(ctxA.ctx as any, promoted)).rejects.toThrow(/already used|duplicate/i);
    expect(manager.seats.size).toBe(1);
    expect(listBackgroundTasks(ctxA.ctx, manager).length).toBe(1);

    expect(stopBackgroundTask(ctxA.ctx, manager as any, taskId)).toMatchObject({ ok: true, status: "stopping" });
    expect(stopCause).toBe("stopped by user");
    done.resolve({
      exitCode: 0, reason: undefined, unknown: false, degraded: false,
      treeReclaimed: false, treeProof: "none", rootExited: true, stopRequested: true,
    });
    await Promise.all(backgroundCompletions(manager));
    const view = getBackgroundTask(ctxA.ctx, manager as any, taskId)!;
    expect(view).toMatchObject({
      status: "stopped", reason: "stopped by user", exitCode: 0, rootExitObserved: true,
      occupancyRetained: false,
    });
    expect(manager.seats.size).toBe(0);
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ id: taskId, status: "stopped", rootExitObserved: true });
  });

  it("marks an adopted task lost on lost handle contact without retaining occupancy", async () => {
    const done = deferred<any>();
    const settled: BackgroundTaskView[] = [];
    const taskId = await adoptBackground(ctxA.ctx as any, {
      id: "promote-lost",
      command: "npm test",
      cwd: dir,
      seconds: 30,
      handle: { done: done.promise },
      onSettled: view => settled.push(view),
    });
    done.reject(new Error("handle pipe lost"));
    await Promise.all(backgroundCompletions(manager));
    const view = getBackgroundTask(ctxA.ctx, manager as any, taskId)!;
    expect(view.status).toBe("lost");
    expect(view.reason).toMatch(/lost contact/i);
    expect(view.occupancyRetained).toBe(false);
    expect(manager.seats.size).toBe(0);
    expect(settled[0]).toMatchObject({ id: taskId, status: "lost" });
  });

  it("reconnect keeps the same task visible; session switch stops old tasks without cross-session control", async () => {
    ctxA.ui.confirm.mockResolvedValue(true);
    const launch = makeLaunch();
    const receipt = await request({ id: "reconnect-1", launch: launch.launch });
    // A proposed switch may be cancelled before session_start.
    pi.emit("session_before_switch", {}, ctxA.ctx);
    expect(launch.stopSignal?.aborted).toBe(false);
    expect(getBackgroundTask(ctxA.ctx, manager, receipt)?.status).toBe("running");
    // Reconnect/reload of the same session: no replay, task still queryable.
    pi.emit("session_start", {}, ctxA.ctx);
    expect(launch.count).toBe(1);
    expect(getBackgroundTask(ctxA.ctx, manager, receipt)?.status).toBe("running");
    expect(listBackgroundTasks(ctxA.ctx, manager)).toHaveLength(1);

    // Switch to another session: old task gets a stop request, new session
    // cannot see or operate it, and no replay starts another process.
    const ctxB = makeCtx(dir, { sessionId: "session-b" });
    pi.emit("session_start", {}, ctxB.ctx);
    expect(launch.stopSignal?.aborted).toBe(true);
    expect(listBackgroundTasks(ctxB.ctx, manager)).toEqual([]);
    expect(stopBackgroundTask(ctxB.ctx, manager, receipt)).toMatchObject({ ok: false });
    launch.finish({ exitCode: null, reason: "cancelled" });
    await Promise.all(backgroundCompletions(manager));
    expect(launch.count).toBe(1);
    // The old session's task is no longer notified into the new session.
    expect(ctxB.ui.notify).not.toHaveBeenCalled();
    expect(manager.seats.size).toBe(0);
  });
});

describe("redesign-permission-modes background gating", () => {
  const writeGlobal = (value: unknown) =>
    writeFileSync(join(agentDir, "forgeharness.json"), JSON.stringify(value));

  it("auto-approves under new-scope YOLO without confirmation UI and still launches once", async () => {
    writeGlobal({ permission: { version: 2, global: "yolo" } });
    const ctx = makeCtx(dir, { hasUI: false });
    const launch = makeLaunch();
    const id = await request({ id: "yolo-1", launch: launch.launch }, ctx.ctx);
    expect(id).toMatch(/^bg-/);
    expect(ctx.ui.confirm).not.toHaveBeenCalled();
    expect(launch.count).toBe(1);
    expect(launch.launch).toHaveBeenCalledTimes(1);
    expect(getBackgroundTask(ctx.ctx, manager as any, id)?.status).toBe("running");
  });

  it.each([
    ["legacy session", { permissionMode: "session" }],
    ["legacy readOnly", { permissionMode: "readOnly" }],
    ["legacy yolo", { permissionMode: "yolo" }],
    ["v2 standard", { permission: { version: 2, global: "standard" } }],
    ["v2 readOnly", { permission: { version: 2, global: "readOnly" } }],
  ])("still requires per-run confirmation under %s", async (label, config) => {
    writeGlobal(config);
    const launch = makeLaunch();
    const key = label.replace(/\s+/g, "-");
    await expect(
      request({ id: `non-yolo-${key}`, launch: launch.launch }, makeCtx(dir, { hasUI: false }).ctx),
    ).rejects.toThrow(/confirmation UI/i);
    const ctx = makeCtx(dir, { confirm: vi.fn(async () => false) });
    await expect(
      request({ id: `non-yolo-ui-${key}`, launch: launch.launch }, ctx.ctx),
    ).rejects.toThrow(/rejected/i);
    expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
    expect(launch.count).toBe(0);
  });

  it("session override YOLO auto-approves without changing global config", async () => {
    writeGlobal({ permission: { version: 2, global: "standard" } });
    setSessionPermissionOverride("session-a", "yolo");
    const ctx = makeCtx(dir, { hasUI: false });
    const launch = makeLaunch();
    await request({ id: "session-yolo", launch: launch.launch }, ctx.ctx);
    expect(ctx.ui.confirm).not.toHaveBeenCalled();
    expect(launch.count).toBe(1);
  });

  it("session approval memory never substitutes for non-YOLO background confirmation", async () => {
    writeGlobal({ permission: { version: 2, global: "standard" } });
    setSessionApprovalMemory("session-a", true);
    const ctx = makeCtx(dir, { confirm: vi.fn(async () => true) });
    const launch = makeLaunch();
    await request({ id: "memory-std", launch: launch.launch }, ctx.ctx);
    expect(ctx.ui.confirm).toHaveBeenCalledTimes(1);
    expect(launch.count).toBe(1);
  });

  it("trusted-project YOLO override auto-approves from live ctx trust while untrusted projects ignore it", async () => {
    const projectKey = canonicalClaimPath(dir);
    writeGlobal({
      permission: {
        version: 2,
        global: "standard",
        projects: { [projectKey]: { mode: "yolo" } },
      },
    });
    const untrusted = makeCtx(dir, { hasUI: false });
    untrusted.ctx.isProjectTrusted = () => false;
    await expect(
      request({ id: "proj-untrusted", launch: makeLaunch().launch }, untrusted.ctx),
    ).rejects.toThrow(/confirmation UI/i);
    expect(untrusted.ui.confirm).not.toHaveBeenCalled();

    const trusted = makeCtx(dir, { hasUI: false });
    trusted.ctx.isProjectTrusted = () => true;
    const launch = makeLaunch();
    await request({ id: "proj-trusted", launch: launch.launch }, trusted.ctx);
    expect(trusted.ui.confirm).not.toHaveBeenCalled();
    expect(launch.count).toBe(1);
  });

  it("re-reads live trust before pass-2 and fails closed when trust is revoked after auto-approval", async () => {
    const projectKey = canonicalClaimPath(dir);
    writeGlobal({
      permission: {
        version: 2,
        global: "standard",
        projects: { [projectKey]: { mode: "yolo" } },
      },
    });
    const c = makeCtx(dir, { hasUI: false });
    let trusted = true;
    c.ctx.isProjectTrusted = () => trusted;
    manager.admitOverride = input => {
      // Trust is revoked after the initial full-YOLO resolution but before
      // pass-2 launch revalidation.
      trusted = false;
      return undefined;
    };
    const launch = makeLaunch();
    await expect(
      request({ id: "trust-revoked-pass2", launch: launch.launch }, c.ctx),
    ).rejects.toThrow(/permission authorization changed after approval/i);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
    expect(listBackgroundTasks(c.ctx, manager)).toEqual([]);
  });

  it.each([true, false])("binds Worker epochs to live owner trust (%s), not a different execution root", async ownerTrusted => {
    const ownerRoot = mkdtempSync(join(dir, "owner-"));
    const projects = { [canonicalClaimPath(ownerRoot)]: { mode: "standard" } };
    const setGlobal = (mode: string) => {
      writeGlobal({ permission: { version: 2, global: mode, projects } });
      invalidateInheritedPermissionEpochs();
    };
    setGlobal("standard");
    manager.permissionOwnerFor = () => ({
      sessionId: "root-session", project: ownerRoot,
      projectTrusted: !ownerTrusted, isProjectTrusted: () => ownerTrusted,
    });
    let approve!: (value: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { approve = resolve; }));
    const c = makeCtx(dir, { confirm });
    c.ctx.isProjectTrusted = () => !ownerTrusted;
    const launch = makeLaunch();
    const pending = request({ id: "worker-scope", worker: "worker-1", launch: launch.launch }, c.ctx);
    await microtasks();
    expect(confirm).toHaveBeenCalledTimes(1);
    setGlobal("yolo");
    setGlobal("standard");
    approve(true);
    if (ownerTrusted) {
      await pending;
      expect(launch.count).toBe(1);
      launch.finish({ exitCode: 0, rootExited: true });
      await Promise.all(backgroundCompletions(manager));
    } else {
      await expect(pending).rejects.toThrow(/permission authorization changed after approval/i);
      expect(launch.count).toBe(0);
    }
    expect(manager.seats.size).toBe(0);
  });

  it("uses the AgentManager root-owner live trust for Worker background auto-approval and rechecks it", async () => {
    const projectKey = canonicalClaimPath(dir);
    writeGlobal({
      permission: {
        version: 2,
        global: "standard",
        projects: { [projectKey]: { mode: "yolo" } },
      },
    });
    let rootTrusted = true;
    manager.permissionOwnerFor = ({ worker }) => worker
      ? {
          sessionId: "root-session",
          project: dir,
          projectTrusted: true,
          isProjectTrusted: () => rootTrusted,
        }
      : undefined;
    // The main/execution ctx is NOT trusted; only the manager-owned root is.
    const c = makeCtx(dir, { hasUI: false });
    c.ctx.isProjectTrusted = () => false;
    const launch = makeLaunch();
    await request({ id: "worker-root-trusted", worker: "worker-1", launch: launch.launch }, c.ctx);
    expect(c.ui.confirm).not.toHaveBeenCalled();
    expect(launch.count).toBe(1);
    launch.finish({ exitCode: 0, rootExited: true });
    await Promise.all(backgroundCompletions(manager));
    expect(manager.seats.size).toBe(0);

    // Revoking the root owner's live trust after the initial resolution
    // rejects pass-2 instead of reusing full-YOLO auto-approval.
    manager.permissionOwnerFor = ({ worker }) => worker
      ? {
          sessionId: "root-session",
          project: dir,
          projectTrusted: rootTrusted,
          isProjectTrusted: () => rootTrusted,
        }
      : undefined;
    manager.admitOverride = () => { rootTrusted = false; return undefined; };
    const l2 = makeLaunch();
    await expect(
      request({ id: "worker-root-revoked", worker: "worker-1", launch: l2.launch }, c.ctx),
    ).rejects.toThrow(/permission authorization changed after approval/i);
    expect(l2.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it("fails closed when permission mode/trust changes while an interactive confirmation is open", async () => {
    const projectKey = canonicalClaimPath(dir);
    writeGlobal({
      permission: {
        version: 2,
        global: "standard",
        projects: { [projectKey]: { mode: "yolo" } },
      },
    });
    let trusted = false;
    let approve!: (value: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { approve = resolve; }));
    const c = makeCtx(dir, { confirm });
    c.ctx.isProjectTrusted = () => trusted;
    const launch = makeLaunch();
    const pending = request({ id: "trust-changed-while-asking", launch: launch.launch }, c.ctx);
    await microtasks();
    expect(confirm).toHaveBeenCalledTimes(1);
    // Granting trust while the dialog is open changes the resolved mode from
    // standard to the project YOLO override; the stale approval cannot launch.
    trusted = true;
    approve(true);
    await expect(pending).rejects.toThrow(/permission authorization changed after approval/i);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it("requires confirmation when persisted denial supersedes cached host trust", async () => {
    writeGlobal({ permission: { version: 2, global: "standard", projects: { [canonicalClaimPath(dir)]: { mode: "yolo" } } } });
    new ProjectTrustStore(agentDir).set(dir, false);
    const launch = makeLaunch();
    const c = makeCtx(dir, { hasUI: false, confirm: vi.fn(async () => false) });
    c.ctx.isProjectTrusted = () => true;
    await expect(request({ id: "denied-no-ui", launch: launch.launch }, c.ctx)).rejects.toThrow(/confirmation UI/i);
    c.ctx.hasUI = true;
    await expect(request({ id: "denied-ui", launch: launch.launch }, c.ctx)).rejects.toThrow(/rejected/i);
    expect(c.ui.confirm).toHaveBeenCalledTimes(1);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it.each([undefined, "worker-1"])("cancels pending %s approval on a monitor-observed host-only trust round trip", async worker => {
    let trusted = true;
    let approve!: (value: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { approve = resolve; }));
    const c = makeCtx(dir, { confirm });
    c.ctx.isProjectTrusted = () => worker ? true : trusted;
    manager.permissionOwnerFor = () => ({
      sessionId: "root-session", project: dir, projectTrusted: true, isProjectTrusted: () => trusted,
    });
    const launch = makeLaunch();
    const pending = request({ id: "trust-monitor", worker, launch: launch.launch }, c.ctx);
    await microtasks();
    expect(confirm).toHaveBeenCalledTimes(1);
    recheckBackgroundAuthorizations(manager); // A trust-store read alone must not invalidate approval.
    const checks = manager.validateCalls;
    trusted = false;
    recheckBackgroundAuthorizations(manager);
    trusted = true;
    recheckBackgroundAuthorizations(manager);
    expect(manager.validateCalls).toBe(checks + 1); // Only the denial tick still has a pending request.
    approve(true);
    await expect(pending).rejects.toThrow(/permission authorization changed during confirmation/i);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
    expect(manager.ownerListeners.size).toBe(0);
  });

  it("rejects approval after persisted owner trust is denied and restored during confirmation", async () => {
    const store = new ProjectTrustStore(agentDir);
    store.set(dir, true);
    setSessionPermissionOverride("session-a", "standard");
    let approve!: (value: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { approve = resolve; }));
    const c = makeCtx(dir, { confirm });
    c.ctx.isProjectTrusted = () => true;
    const launch = makeLaunch();
    const pending = request({ id: "trust-round-trip", launch: launch.launch }, c.ctx);
    await microtasks();
    expect(confirm).toHaveBeenCalledTimes(1);
    store.set(dir, false);
    store.set(dir, true);
    approve(true);
    await expect(pending).rejects.toThrow(/permission authorization changed after approval/i);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it("rejects approval after a permission round trip while confirmation is open", async () => {
    setSessionPermissionOverride("session-a", "standard");
    let approve!: (value: boolean) => void;
    const confirm = vi.fn(() => new Promise<boolean>(resolve => { approve = resolve; }));
    const c = makeCtx(dir, { confirm });
    const launch = makeLaunch();
    const pending = request({ id: "epoch-round-trip", launch: launch.launch }, c.ctx);
    await microtasks();
    expect(confirm).toHaveBeenCalledTimes(1);
    setSessionPermissionOverride("session-a", "yolo");
    setSessionPermissionOverride("session-a", "standard");
    approve(true);
    await expect(pending).rejects.toThrow(/permission authorization changed after approval/i);
    expect(launch.count).toBe(0);
    expect(manager.seats.size).toBe(0);
  });

  it("rechecks a restored trust decision immediately before spawn", async () => {
    const store = new ProjectTrustStore(agentDir);
    store.set(dir, true);
    setSessionPermissionOverride("session-a", "yolo");
    const c = makeCtx(dir, { hasUI: false });
    c.ctx.isProjectTrusted = () => true;
    await expect(request({ id: "trust-spawn", launch: async (_stop, _output, beforeSpawn) => {
      store.set(dir, false);
      store.set(dir, true);
      beforeSpawn!();
      throw new Error("unexpected spawn");
    } }, c.ctx)).rejects.toThrow(/permission authorization changed before spawn/i);
    expect(manager.seats.size).toBe(0);
  });

  it("rechecks the project epoch before spawning an auto-approved command", async () => {
    const setMode = (mode: string) => writeGlobal({ permission: { version: 2, projects: { [canonicalClaimPath(dir)]: { mode } } } });
    setMode("yolo");
    const c = makeCtx(dir, { hasUI: false });
    c.ctx.isProjectTrusted = () => true;
    await expect(request({ id: "epoch-spawn", launch: async (_stop, _output, beforeSpawn) => {
      setMode("standard");
      invalidateProjectPermissionEpochs(dir);
      setMode("yolo");
      invalidateProjectPermissionEpochs(dir);
      beforeSpawn!();
      throw new Error("unexpected spawn");
    } }, c.ctx)).rejects.toThrow(/permission authorization changed before spawn/i);
    expect(manager.seats.size).toBe(0);
  });

  it("YOLO keeps admission, authorization and validation invariants", async () => {
    writeGlobal({ permission: { version: 2, global: "yolo" } });
    manager.capacityMax = 0;
    await expect(
      request({ id: "yolo-cap", launch: makeLaunch().launch }, makeCtx(dir, { hasUI: false }).ctx),
    ).rejects.toThrow(/capacity/i);

    manager.capacityMax = 3;
    manager.validateOverride = () => ({ ok: false, code: "identity", reason: "token revoked" });
    const revokedLaunch = makeLaunch();
    await expect(
      request({ id: "yolo-revoked", launch: revokedLaunch.launch }, makeCtx(dir, { hasUI: false }).ctx),
    ).rejects.toThrow(/no longer valid|revoked/i);
    expect(revokedLaunch.count).toBe(0);

    manager.validateOverride = undefined;
    await expect(
      request({ id: "yolo-budget", seconds: 0, launch: revokedLaunch.launch }, makeCtx(dir, { hasUI: false }).ctx),
    ).rejects.toThrow(/budget/i);
    expect(revokedLaunch.count).toBe(0);
  });
});
