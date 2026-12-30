import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import {
  __resetBackgroundForTests,
  bindBackground,
  getBackgroundTask,
  listBackgroundTasks,
  requestBackground,
  stopBackgroundTask,
} from "../src/forge/shell/background.js";
import { showBackgroundCommandsMenu } from "../src/forge/shell/background-ui.js";
import type {
  BackgroundAuthorizationInput,
  BackgroundAuthorizationResult,
  BackgroundCommandAdmission,
  BackgroundManagerPort,
  BackgroundRequesterSnapshot,
} from "../src/forge/shell/background-contract.js";
import { __resetProgressForTests } from "../src/forge/shell/progress.js";
import { resetLanguage } from "../src/i18n.js";
import { overviewActions } from "../src/agents-overview.js";
import { showAgentsMenu, type AgentsMenuDeps } from "../src/output-handler.js";

class FakeManager implements BackgroundManagerPort {
  capacityMax = 3;
  seats = new Map<string, { requestId: string; worker?: string; cwd: string }>();
  seq = 0;
  ownerListeners = new Set<(ownerId: string, reason: string) => void>();

  setUnconfirmedShellProbe(_probe: ((cwd: string) => boolean) | undefined): void {}

  getBackgroundCapacity() {
    return { active: this.seats.size, max: this.capacityMax, running: 0, starting: 0, commands: this.seats.size };
  }

  admitBackgroundCommand(input: { ctx: any; worker?: string; cwd: string; requestId: string }): BackgroundCommandAdmission {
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

  validateBackgroundAuthorization(_input: BackgroundAuthorizationInput): BackgroundAuthorizationResult {
    return { ok: true };
  }

  onOwnerStopped(listener: (ownerId: string, reason: string) => void): () => void {
    this.ownerListeners.add(listener);
    return () => this.ownerListeners.delete(listener);
  }
}

function makeCtx(project: string, sessionId = "session-a") {
  const selectCalls: Array<{ title: string; options: string[] }> = [];
  const ui: any = {
    confirm: vi.fn(async () => true),
    notify: vi.fn(),
    editor: vi.fn(async () => undefined),
    select: vi.fn(async (title: string, options: string[]) => {
      selectCalls.push({ title, options });
      return undefined;
    }),
    setWidget: vi.fn(),
  };
  const ctx: any = {
    hasUI: true,
    cwd: project,
    mode: "tui",
    sessionManager: { getSessionId: () => sessionId, getBranch: () => [] },
    modelRegistry: {},
    ui,
  };
  return { ctx, ui, selectCalls };
}

function driveSelect(
  ui: any,
  selectCalls: Array<{ title: string; options: string[] }>,
  answers: Array<string | ((options: string[]) => string | undefined) | undefined>,
) {
  const queue = [...answers];
  ui.select.mockImplementation(async (title: string, options: string[]) => {
    selectCalls.push({ title, options });
    const next = queue.shift();
    return typeof next === "function" ? next(options) : next;
  });
}

function makePi() {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi: any = {
    on: vi.fn((event: string, handler: (...args: any[]) => any) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        handlers.set(event, current.filter(item => item !== handler));
      };
    }),
  };
  return { pi, handlers };
}

function makeLaunch() {
  let count = 0;
  let stopSignal: AbortSignal | undefined;
  let outputFn: ((chunk: string) => void) | undefined;
  let resolveDone!: (value: any) => void;
  const launch = vi.fn(async (stop: AbortSignal, output: (chunk: string) => void) => {
    count++;
    stopSignal = stop;
    outputFn = output;
    const done = new Promise<any>(resolve => { resolveDone = resolve; });
    return { done };
  });
  return {
    launch,
    get count() { return count; },
    get stopSignal() { return stopSignal; },
    output(text: string) { outputFn?.(text); },
    finish(outcome: any) { resolveDone(outcome); },
  };
}

async function microtasks(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

let dir = "";
let manager: FakeManager;

let agentDir = "";
let originalAgentDirEnv: string | undefined;

beforeEach(() => {
  resetLanguage();
  __resetBackgroundForTests();
  __resetProgressForTests();
  dir = mkdtempSync(join(tmpdir(), "forge-bg-ui-"));
  agentDir = mkdtempSync(join(tmpdir(), "forge-bg-ui-agent-"));
  originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  manager = new FakeManager();
});

afterEach(() => {
  __resetBackgroundForTests();
  __resetProgressForTests();
  if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

describe("background runtime management UI", () => {
  it("lists only owned tasks with bounded sanitized output and requests a verified stop", async () => {
    const { pi } = makePi();
    bindBackground(pi, manager);
    const a = makeCtx(dir, "session-a");
    const b = makeCtx(dir, "session-b");
    const launch = makeLaunch();
    const taskId = await requestBackground(a.ctx, {
      id: "call-ui-1",
      command: "npm test -- --token=TOP_SECRET_ARG",
      cwd: dir,
      seconds: 90,
      env: { SECRET_ENV: "ENV_SECRET" },
      launch: launch.launch,
    });
    await microtasks();
    expect(launch.count).toBe(1);
    for (let i = 1; i <= 24; i++) launch.output(`line ${i}\n`);
    launch.output("\u001b[31mline 25 red\u001b[0m\n");

    const owned = listBackgroundTasks(a.ctx, manager);
    expect(owned).toHaveLength(1);
    expect(owned[0]).toMatchObject({
      id: taskId,
      commandSummary: "npm test",
      status: "running",
      scope: ".",
      outputLineCount: 25,
      outputTruncated: true,
    });
    expect(owned[0].outputTail).toHaveLength(20);
    expect(owned[0].outputTail[19]).toBe("line 25 red");

    // Another session cannot list, fetch, stop or open the task.
    expect(listBackgroundTasks(b.ctx, manager)).toEqual([]);
    expect(getBackgroundTask(b.ctx, manager, taskId)).toBeUndefined();
    expect(stopBackgroundTask(b.ctx, manager, taskId)).toMatchObject({ ok: false, reason: /not found/i });
    expect(launch.stopSignal?.aborted).toBe(false);
    await showBackgroundCommandsMenu(b.ctx, manager);
    expect(b.ui.select).not.toHaveBeenCalled();
    expect(b.ui.notify).toHaveBeenCalledWith("No background commands for this session.", "info");

    driveSelect(a.ui, a.selectCalls, [
      options => options.find(option => option.startsWith(`#${taskId}`)),
      "View output & status",
      "Stop task",
      "Back",
      "Back",
    ]);
    await showBackgroundCommandsMenu(a.ctx, manager);

    expect(a.selectCalls).toHaveLength(5);
    expect(a.selectCalls[0].title).toContain("Background commands");
    expect(a.selectCalls[0].title).toContain("Agent and background command slots: 1/3 active");
    const row = a.selectCalls[0].options[0];
    expect(row).toContain(`#${taskId}`);
    expect(row).toContain("npm test");
    expect(row).toContain("running");
    expect(row).not.toContain("TOP_SECRET_ARG");
    expect(row).not.toMatch(/[\u001b\r\n]/);

    expect(a.ui.editor).toHaveBeenCalledTimes(1);
    const [editorTitle, editorText] = a.ui.editor.mock.calls[0];
    expect(editorTitle).toContain(`Background task #${taskId}`);
    expect(editorText).toContain("Output summary");
    expect(editorText).toContain("line 25 red");
    expect(editorText).toContain("earlier output omitted");
    expect(editorText).toContain("npm test");
    expect(editorText).not.toContain("TOP_SECRET_ARG");
    expect(editorText).not.toContain("ENV_SECRET");
    expect(editorText).not.toContain("\u001b");
    expect(editorText).not.toMatch(/\bline 5\b/);
    expect(editorText).not.toMatch(/\bline 1\b/);

    expect(launch.stopSignal?.aborted).toBe(true);
    expect(getBackgroundTask(a.ctx, manager, taskId)?.status).toBe("stopping");
    expect(a.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining(`Stop requested for background task #${taskId}`),
      "info",
    );

    launch.finish({ exitCode: null, reason: "stopped" });
    await microtasks(40);
    const final = getBackgroundTask(a.ctx, manager, taskId);
    expect(final?.status).toBe("stopped");
    expect(final?.occupancyRetained).toBe(false);
    expect(manager.seats.size).toBe(0);
  });

  it("is reachable from /agents → Runs → Background commands and scopes rows to the active session", async () => {
    const { pi } = makePi();
    bindBackground(pi, manager);
    const a = makeCtx(dir, "session-a");
    const launch = makeLaunch();
    const taskId = await requestBackground(a.ctx, {
      id: "call-menu-1",
      command: "pnpm build --secret=DO_NOT_SHOW",
      cwd: dir,
      seconds: 120,
      launch: launch.launch,
    });
    await microtasks();
    launch.output("build ok\n");

    const snapshot: any = {
      sessionId: "session-a",
      projectName: dir,
      fence: "f1",
      agents: { ok: true, value: [] },
      workflows: { ok: true, value: [] },
      schedule: { ok: true, value: { active: true, boundSessionId: "session-a", load: { readable: true }, jobs: [] } },
      schedulingEnabled: { ok: true, value: true },
      circuit: { ok: true, value: "closed" },
      readForgeStatus: () => ({ ledger: "ok" }),
    };
    const overview = {
      read: vi.fn(() => snapshot),
      isCurrent: (ctx: any) => ctx.sessionManager.getSessionId() === "session-a",
      readWorkflowStates: vi.fn(() => ({ ok: true as const, value: [] as any[] })),
    };
    const deps: AgentsMenuDeps = {
      pi,
      manager: manager as any,
      scheduler: {
        isActive: () => true,
        list: () => [],
        getStoreLoadStatus: () => ({ readable: true }),
      } as any,
      agentActivity: new Map(),
      swarmJoin: null,
      settingsGetters: {
        getDefaultMaxTurns: () => undefined,
        getGraceTurns: () => 5,
        getMaxEndHookRevisions: () => 0,
        getDefaultJoinMode: () => "smart",
        isSchedulingEnabled: () => true,
        isComputerUseEnabled: () => false,
      } as any,
      settingsSetters: {
        setDefaultMaxTurns: vi.fn(),
        setGraceTurns: vi.fn(),
        setMaxEndHookRevisions: vi.fn(),
        setDefaultJoinMode: vi.fn(),
        setSchedulingEnabled: vi.fn(),
        setComputerUseEnabled: vi.fn(),
      } as any,
      overview: overview as any,
    };

    const runsLabel = overviewActions().find(action => action.id === "runs")!.label;
    driveSelect(a.ui, a.selectCalls, [
      runsLabel,
      "Background commands",
      options => options.find(option => option.startsWith(`#${taskId}`)),
      "View output & status",
      "Back",
      "Back",
      "Back",
      "Back",
      undefined,
    ]);
    await showAgentsMenu(a.ctx, deps);

    const runsSelect = a.selectCalls.find(call => call.options.includes("Background commands"));
    expect(runsSelect).toBeTruthy();
    const backgroundSelect = a.selectCalls.find(call => call.title.includes("Background commands"));
    expect(backgroundSelect).toBeTruthy();
    expect(backgroundSelect!.options[0]).toContain(`#${taskId}`);
    expect(backgroundSelect!.options[0]).toContain("pnpm build");
    expect(backgroundSelect!.options[0]).not.toContain("DO_NOT_SHOW");
    expect(a.ui.editor).toHaveBeenCalled();
    const details = a.ui.editor.mock.calls[0][1] as string;
    expect(details).toContain("build ok");
    expect(details).not.toContain("DO_NOT_SHOW");
    expect(overview.read).toHaveBeenCalled();

    launch.finish({ exitCode: 0 });
    await microtasks(40);
  });
});
