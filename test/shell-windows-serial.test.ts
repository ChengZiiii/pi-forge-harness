import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import {
  __resetWindowsShellSerialForTests,
  parseWindowsBashSerialMode,
  resolveWindowsBashSerialMode,
  WINDOWS_BASH_SERIAL_ENV,
  type WindowsBashSerialMode,
} from "../src/forge/shell/win-serial.js";
import { hasUnconfirmedShell, launchShell } from "../src/forge/shell/execution.js";

const { spawnShell } = vi.hoisted(() => ({ spawnShell: vi.fn() }));
vi.mock("../src/forge/shell/process.js", () => ({
  spawnShell,
  shellExitCode: (code: number | null) => code,
}));

import { boundedBash } from "../src/forge/shell/tool.js";
import {
  __resetBackgroundForTests,
  backgroundCompletions,
  bindBackground,
  type BackgroundManagerPort,
} from "../src/forge/shell/background.js";
import { __resetProgressForTests } from "../src/forge/shell/progress.js";

interface TreeOptions {
  started?: "resolved" | "rejected" | "pending";
  error?: Error;
  empty?: boolean;
  degraded?: boolean;
}

function makeTree(options: TreeOptions = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    connected: false,
    disconnect: vi.fn(),
    unref: vi.fn(),
  });
  let resolveStarted!: () => void;
  let rejectStarted!: (error: Error) => void;
  const started = new Promise<void>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });
  if (options.started === "resolved") resolveStarted();
  if (options.started === "rejected") rejectStarted(options.error ?? new Error("startup failed"));
  let isEmpty = options.empty ?? true;
  const empty = vi.fn(() => isEmpty);
  const terminate = vi.fn();
  const dispose = vi.fn();
  const tree = {
    child,
    started,
    degraded: options.degraded ?? false,
    terminate,
    empty,
    dispose,
  };
  return {
    tree,
    terminate,
    dispose,
    setEmpty: (value: boolean) => { isEmpty = value; },
    resolveStarted: () => resolveStarted(),
    rejectStarted: (error: Error) => rejectStarted(error),
    finish: (code: number | null = 0) => { child.emit("close", code, null); },
  };
}

async function flush(times = 4): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function runShell(options: {
  env?: NodeJS.ProcessEnv;
  deadline?: number;
  signal?: AbortSignal;
  requireTree?: boolean;
  command?: string;
  cwd?: string;
} = {}) {
  const cwd = options.cwd ?? join(tmpdir(), `forge-serial-test-${randomUUID()}`);
  return launchShell({
    command: options.command ?? "printf test",
    cwd,
    env: options.env ?? {},
    deadline: options.deadline ?? performance.now() + 10_000,
    signal: options.signal,
    requireTree: options.requireTree ?? true,
    onData() {},
  });
}

describe("Windows Bash serial option", () => {
  it("parses modes with a default-off, non-Windows-off contract", () => {
    const env = (value: string | undefined) => value === undefined ? {} : { [WINDOWS_BASH_SERIAL_ENV]: value };
    expect(parseWindowsBashSerialMode(undefined)).toBe<WindowsBashSerialMode>("off");
    expect(parseWindowsBashSerialMode("")).toBe("off");
    expect(parseWindowsBashSerialMode("OFF")).toBe("off");
    expect(parseWindowsBashSerialMode("0")).toBe("off");
    expect(parseWindowsBashSerialMode("false")).toBe("off");
    expect(parseWindowsBashSerialMode("unknown")).toBe("off");
    expect(parseWindowsBashSerialMode("startup")).toBe("startup");
    expect(parseWindowsBashSerialMode(" STARTUP ")).toBe("startup");
    expect(parseWindowsBashSerialMode("host")).toBe("host");
    expect(parseWindowsBashSerialMode("full")).toBe("off");
    expect(parseWindowsBashSerialMode("all")).toBe("off");
    expect(resolveWindowsBashSerialMode(env("host"), "win32")).toBe("host");
    expect(resolveWindowsBashSerialMode(env("startup"), "win32")).toBe("startup");
    expect(resolveWindowsBashSerialMode(env("host"), "linux")).toBe("off");
    expect(resolveWindowsBashSerialMode(env("host"), "darwin")).toBe("off");
    expect(resolveWindowsBashSerialMode(env(undefined), "win32")).toBe("off");
  });
});

describe.skipIf(process.platform !== "win32")("Windows Bash serial compatibility", () => {
  beforeEach(() => {
    __resetWindowsShellSerialForTests();
    __resetBackgroundForTests();
    __resetProgressForTests();
    spawnShell.mockReset();
    delete process.env[WINDOWS_BASH_SERIAL_ENV];
  });

  afterEach(() => {
    __resetWindowsShellSerialForTests();
    __resetBackgroundForTests();
    __resetProgressForTests();
    delete process.env[WINDOWS_BASH_SERIAL_ENV];
    vi.useRealTimers();
  });

  it("keeps normal concurrency by default (off)", async () => {
    const trees: ReturnType<typeof makeTree>[] = [];
    spawnShell.mockImplementation(() => {
      const tree = makeTree({ started: "resolved" });
      trees.push(tree);
      return tree.tree;
    });
    const [h1, h2] = await Promise.all([runShell({ env: {} }), runShell({ env: {} })]);
    expect(spawnShell).toHaveBeenCalledTimes(2);
    expect(trees).toHaveLength(2);
    trees.forEach(tree => tree.finish(0));
    const [o1, o2] = await Promise.all([h1.done, h2.done]);
    expect(o1).toMatchObject({ exitCode: 0, reason: undefined });
    expect(o2.exitCode).toBe(0);
    expect(o1.serial).toBeUndefined();
    expect(o2.serial).toBeUndefined();
  });

  it("startup mode serializes only startup: command lifetimes may overlap", async () => {
    const env = { [WINDOWS_BASH_SERIAL_ENV]: "startup" };
    const trees: ReturnType<typeof makeTree>[] = [];
    spawnShell.mockImplementation(() => {
      const tree = makeTree({ started: "pending" });
      trees.push(tree);
      return tree.tree;
    });
    const first = runShell({ env });
    await flush();
    expect(spawnShell).toHaveBeenCalledTimes(1);
    const second = runShell({ env });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(spawnShell).toHaveBeenCalledTimes(1); // queued behind first startup
    trees[0].resolveStarted();
    const h1 = await first;
    await flush();
    expect(spawnShell).toHaveBeenCalledTimes(2); // second may start while first runs
    expect(spawnShell.mock.calls[0][4]).toBe(true);
    trees[1].resolveStarted();
    const h2 = await second;
    trees[0].finish(0);
    trees[1].finish(0);
    const [o1, o2] = await Promise.all([h1.done, h2.done]);
    expect(o1).toMatchObject({ exitCode: 0, serial: { mode: "startup" } });
    expect(o2).toMatchObject({ exitCode: 0, serial: { mode: "startup" } });
    expect(o2.serial!.queueWaitMs).toBeGreaterThan(0);
  });

  it("host mode serializes full lifetimes across foreground/background-style launches", async () => {
    const env = { [WINDOWS_BASH_SERIAL_ENV]: "host" };
    const trees: ReturnType<typeof makeTree>[] = [];
    spawnShell.mockImplementation(() => {
      const tree = makeTree({ started: "resolved" });
      trees.push(tree);
      return tree.tree;
    });
    const foreground = runShell({ env, requireTree: false });
    const h1 = await foreground;
    expect(spawnShell).toHaveBeenCalledTimes(1);
    expect(spawnShell.mock.calls[0][4]).toBe(true); // host mode requires verifiable supervision
    const backgroundLike = runShell({ env, requireTree: true });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(spawnShell).toHaveBeenCalledTimes(1); // second waits for first lifetime
    trees[0].finish(0);
    await expect(h1.done).resolves.toMatchObject({ exitCode: 0, serial: { mode: "host" } });
    const h2 = await backgroundLike;
    expect(spawnShell).toHaveBeenCalledTimes(2);
    expect(spawnShell.mock.calls[1][4]).toBe(true); // requireTree/Job Object path preserved
    trees[1].finish(0);
    const o2 = await h2.done;
    expect(o2).toMatchObject({ exitCode: 0, serial: { mode: "host" } });
    expect(o2.serial!.queueWaitMs).toBeGreaterThan(0);
  });

  it("host mode refuses before start when supervision cannot be verified and releases the gate", async () => {
    const env = { [WINDOWS_BASH_SERIAL_ENV]: "host" };
    const unsupervisable = new Error("Cannot supervise Windows Bash: install the optional koffi dependency.");
    const healthy = makeTree({ started: "resolved" });
    spawnShell.mockImplementationOnce(() => { throw unsupervisable; }).mockImplementationOnce(() => healthy.tree);

    const failed = await runShell({ env, requireTree: false }).then(
      () => null,
      (error: unknown) => error as Error & { outcome?: Record<string, unknown> },
    );
    expect(failed).toBeTruthy();
    expect(failed!.message).toMatch(/verified Windows process supervision/i);
    expect(failed!.message).toMatch(/launch refused before starting/i);
    expect(failed!.outcome).toMatchObject({
      exitCode: null,
      reason: "failed",
      launchFailure: { phase: "spawn", message: expect.stringMatching(/verified Windows process supervision/i) },
    });
    expect(spawnShell).toHaveBeenCalledTimes(1); // refused before spawning a shell
    expect(spawnShell.mock.calls[0][4]).toBe(true);

    const next = await runShell({ env, requireTree: false });
    expect(spawnShell).toHaveBeenCalledTimes(2);
    healthy.finish(0);
    await expect(next.done).resolves.toMatchObject({ exitCode: 0, serial: { mode: "host" } });
  });

  it("counts queue wait against the absolute deadline and spawns nothing on expiry", async () => {
    vi.useFakeTimers();
    const env = { [WINDOWS_BASH_SERIAL_ENV]: "host" };
    const tree = makeTree({ started: "resolved" });
    spawnShell.mockImplementation(() => tree.tree);
    const h1 = await runShell({ env, deadline: performance.now() + 10_000 });
    const queued = runShell({ env, deadline: performance.now() + 50 }).then(
      () => null,
      (error: unknown) => error as Error & { outcome?: Record<string, unknown> },
    );
    await flush();
    expect(spawnShell).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60);
    const error = await queued;
    expect(error).toBeTruthy();
    expect(error!.message).toMatch(/budget|serial/i);
    expect(error!.outcome).toMatchObject({
      exitCode: null,
      reason: "timeout",
      serial: { mode: "host", queueWaitMs: expect.any(Number) },
    });
    expect(spawnShell).toHaveBeenCalledTimes(1);
    tree.finish(0);
    await h1.done;
    await vi.advanceTimersByTimeAsync(2000);
    expect(spawnShell).toHaveBeenCalledTimes(1);
  });

  it("pre-cancelled and queued-cancelled requests spawn zero processes and leave the gate usable", async () => {
    const env = { [WINDOWS_BASH_SERIAL_ENV]: "host" };
    const trees: ReturnType<typeof makeTree>[] = [];
    spawnShell.mockImplementation(() => {
      const tree = makeTree({ started: "resolved" });
      trees.push(tree);
      return tree.tree;
    });
    await expect(runShell({ env, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(spawnShell).not.toHaveBeenCalled();

    const h1 = await runShell({ env });
    expect(spawnShell).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const queued = runShell({ env, signal: controller.signal });
    await flush();
    controller.abort();
    await expect(queued).rejects.toThrow();
    expect(spawnShell).toHaveBeenCalledTimes(1);

    trees[0].finish(0);
    await h1.done;
    const next = await runShell({ env });
    expect(spawnShell).toHaveBeenCalledTimes(2);
    trees[1].finish(0);
    await next.done;
  });

  it("reports injected startup failure with code/syscall/errno and never replays", async () => {
    vi.useFakeTimers();
    const env = { [WINDOWS_BASH_SERIAL_ENV]: "startup" };
    const injected = Object.assign(new Error("add_item errno 1"), { code: "EPERM", syscall: "spawn", errno: 1 });
    const failed = makeTree({ started: "rejected", error: injected });
    const healthy = makeTree({ started: "resolved" });
    spawnShell.mockImplementationOnce(() => failed.tree).mockImplementationOnce(() => healthy.tree);

    const pending = runShell({ env }).then(
      () => null,
      (error: unknown) => error as Error & { outcome?: Record<string, unknown> },
    );
    await flush();
    await vi.advanceTimersByTimeAsync(1700);
    const error = await pending;
    expect(error).toBeTruthy();
    expect(error!.message).toMatch(/add_item errno 1/);
    expect(error!.outcome).toMatchObject({
      exitCode: null,
      reason: "failed",
      launchFailure: {
        phase: "spawn",
        code: "EPERM",
        syscall: "spawn",
        errno: 1,
        message: expect.stringContaining("add_item errno 1"),
      },
      serial: { mode: "startup", queueWaitMs: expect.any(Number) },
    });
    expect(spawnShell).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(spawnShell).toHaveBeenCalledTimes(1); // no automatic retry

    // A distinct later request still gets the slot (the failure released it).
    const next = await runShell({ env });
    expect(spawnShell).toHaveBeenCalledTimes(2);
    healthy.finish(0);
    await expect(next.done).resolves.toMatchObject({ exitCode: 0, serial: { mode: "startup" } });
  });

  it("host mode keeps an unconfirmed stop slot until tree emptiness verifies", async () => {
    vi.useFakeTimers();
    const env = { [WINDOWS_BASH_SERIAL_ENV]: "host" };
    const cwd = join(tmpdir(), `forge-serial-unknown-${randomUUID()}`);
    const firstTree = makeTree({ started: "resolved", empty: false });
    const secondTree = makeTree({ started: "resolved", empty: true });
    spawnShell.mockImplementationOnce(() => firstTree.tree).mockImplementationOnce(() => secondTree.tree);

    const cancel = new AbortController();
    const first = await runShell({ env, cwd, signal: cancel.signal, deadline: performance.now() + 60_000 });
    cancel.abort();
    await vi.advanceTimersByTimeAsync(1600);
    const firstOutcome = await first.done;
    expect(firstOutcome).toMatchObject({ reason: "cancelled", unknown: true, serial: { mode: "host" } });
    expect(hasUnconfirmedShell(cwd)).toBe(true);
    expect(firstTree.terminate).toHaveBeenCalledOnce();

    const second = runShell({ env, cwd, deadline: performance.now() + 100_000 });
    await vi.advanceTimersByTimeAsync(600);
    expect(spawnShell).toHaveBeenCalledTimes(1); // unconfirmed: slot not released
    firstTree.setEmpty(true);
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(spawnShell).toHaveBeenCalledTimes(2);
    expect(hasUnconfirmedShell(cwd)).toBe(false);
    const h2 = await second;
    secondTree.finish(0);
    await expect(h2.done).resolves.toMatchObject({ exitCode: 0, serial: { mode: "host" } });
  });

  it("surfaces launch diagnostics in the bounded Bash summary/structured content", async () => {
    vi.useFakeTimers();
    const cwd = join(tmpdir(), `forge-serial-tool-${randomUUID()}`);
    const injected = Object.assign(new Error("add_item errno 1"), { code: "EPERM", syscall: "spawn", errno: 1 });
    spawnShell.mockImplementationOnce(() => makeTree({ started: "rejected", error: injected }).tree);
    const tool = boundedBash(cwd);
    const ctx = {
      cwd, hasUI: false,
      sessionManager: { getSessionId: () => "serial-tool-session", getSessionFile: () => undefined },
    };
    const pending = tool.execute("diag", { command: "printf should-not-run" }, undefined, undefined, ctx);
    await flush();
    await vi.advanceTimersByTimeAsync(1700);
    const result = await pending;
    const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
    expect(result.isError).toBe(true);
    expect(text).toContain("Windows Bash launch failed");
    expect(text).toContain("add_item errno 1");
    expect(text).toContain("EPERM");
    expect(text).toContain("No automatic retry");
    expect(text).toContain(WINDOWS_BASH_SERIAL_ENV);
    expect(result.structuredContent).toMatchObject({
      status: "failed",
      reason: "failed",
      exit_code: null,
      launchFailure: {
        phase: "spawn",
        code: "EPERM",
        syscall: "spawn",
        errno: 1,
        message: expect.stringContaining("add_item errno 1"),
      },
    });
    expect(spawnShell).toHaveBeenCalledTimes(1);
  });

  it("keeps POSIX synchronous launch errors unchanged and ignores the Windows serial option", async () => {
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      const failure = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT", syscall: "spawn", errno: -2 });
      spawnShell.mockImplementationOnce(() => { throw failure; });
      const rejected = await runShell({ env: { [WINDOWS_BASH_SERIAL_ENV]: "host" }, requireTree: false }).then(
        () => null,
        (error: unknown) => error as Error & { outcome?: unknown },
      );
      expect(rejected).toBe(failure);
      expect(rejected!.outcome).toBeUndefined();
      expect(spawnShell).toHaveBeenCalledTimes(1);
      expect(spawnShell.mock.calls[0][4]).toBe(false); // Windows serial option ignored on POSIX
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });

  it("keeps POSIX failure diagnostics free of Windows-only text and fields", async () => {
    vi.useFakeTimers();
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      delete process.env[WINDOWS_BASH_SERIAL_ENV];
      const cwd = join(tmpdir(), `forge-serial-posix-${randomUUID()}`);
      const injected = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT", syscall: "spawn", errno: -2 });
      spawnShell.mockImplementationOnce(() => makeTree({ started: "rejected", error: injected }).tree);
      const tool = boundedBash(cwd);
      const ctx = {
        cwd, hasUI: false,
        sessionManager: { getSessionId: () => "posix-session", getSessionFile: () => undefined },
      };
      const pending = tool.execute("posix", { command: "printf test" }, undefined, undefined, ctx);
      await flush();
      await vi.advanceTimersByTimeAsync(1700);
      const result = await pending;
      const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
      expect(text).not.toContain("Windows Bash launch failed");
      expect(text).not.toContain(WINDOWS_BASH_SERIAL_ENV);
      expect(result.structuredContent).not.toHaveProperty("launchFailure");
      expect(result.structuredContent).not.toHaveProperty("serial");
      expect(spawnShell).toHaveBeenCalledTimes(1);
      expect(spawnShell.mock.calls[0][4]).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });

  it("does not treat stderr keywords as permission to replay a command", async () => {
    const cwd = join(tmpdir(), `forge-serial-stderr-${randomUUID()}`);
    const tree = makeTree({ started: "resolved" });
    spawnShell.mockImplementationOnce(() => tree.tree);
    const tool = boundedBash(cwd);
    const ctx = {
      cwd, hasUI: false,
      sessionManager: { getSessionId: () => "stderr-session", getSessionFile: () => undefined },
    };
    const pending = tool.execute("stderr", { command: "printf fail" }, undefined, undefined, ctx);
    await flush();
    tree.tree.child.stderr.write(Buffer.from("add_item errno 1 retry EPERM\n"));
    tree.finish(7);
    const result = await pending;
    const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
    expect(text).toContain("add_item errno 1 retry");
    expect(result.structuredContent).toMatchObject({ exit_code: 7, status: "failed", reason: "failed" });
    expect(spawnShell).toHaveBeenCalledTimes(1);
    await flush(10);
    expect(spawnShell).toHaveBeenCalledTimes(1);
  });

  it("shares the host serial slot between an approved background task and a foreground launch", async () => {
    const cwd = join(tmpdir(), `forge-serial-bg-share-${randomUUID()}`);
    let seats = 0;
    const manager: BackgroundManagerPort = {
      setUnconfirmedShellProbe() {},
      admitBackgroundCommand() {
        seats++;
        const project = canonicalClaimPath(cwd);
        return {
          ok: true,
          seatId: `seat-${seats}`,
          requester: { sessionId: "bg-share-session", project, ancestors: [], authDigest: "digest" },
          release: () => true,
        };
      },
      validateBackgroundAuthorization() { return { ok: true }; },
      onOwnerStopped() { return () => {}; },
      getBackgroundCapacity() { return { active: 0, max: 3, running: 0, starting: 0, commands: 0 }; },
    };
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const pi = {
      on(event: string, handler: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
    };
    const confirmBackground = vi.fn().mockResolvedValue(true);
    const ctx = {
      cwd, hasUI: true, mode: "tui",
      sessionManager: { getSessionId: () => "bg-share-session", getSessionFile: () => undefined },
      ui: { confirm: confirmBackground, notify: vi.fn(), editor: vi.fn(), select: vi.fn(), setWidget: vi.fn() },
    };
    bindBackground(pi as any, manager);
    for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
    process.env[WINDOWS_BASH_SERIAL_ENV] = "host";
    const bgTree = makeTree({ started: "resolved" });
    const fgTree = makeTree({ started: "resolved" });
    spawnShell.mockImplementationOnce(() => bgTree.tree).mockImplementationOnce(() => fgTree.tree);
    const tool = boundedBash(cwd);

    const bgResult = await tool.execute("bg-share", { command: "npm run build", run_in_background: true }, undefined, undefined, ctx);
    expect(bgResult.structuredContent).toMatchObject({ status: "started" });
    expect(confirmBackground).toHaveBeenCalledOnce();
    expect(spawnShell).toHaveBeenCalledTimes(1);
    const completions = backgroundCompletions(manager);

    const fgPending = tool.execute("fg-share", { command: "printf fg" }, undefined, undefined, ctx);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(spawnShell).toHaveBeenCalledTimes(1); // foreground waits for the live background host slot

    bgTree.finish(0);
    for (let i = 0; i < 40 && spawnShell.mock.calls.length < 2; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(spawnShell).toHaveBeenCalledTimes(2);
    expect(spawnShell.mock.calls[1][4]).toBe(true); // host mode requires verifiable supervision for foreground too
    fgTree.finish(0);
    const fgResult = await fgPending;
    expect(fgResult.structuredContent).toMatchObject({ exit_code: 0 });
    await flush(10);
    await Promise.all(completions);
  });

  it("preserves background approval once and never replays an approved launch failure", async () => {
    vi.useFakeTimers();
    const cwd = join(tmpdir(), `forge-serial-bg-${randomUUID()}`);
    let seats = 0;
    const manager: BackgroundManagerPort = {
      setUnconfirmedShellProbe() {},
      admitBackgroundCommand() {
        seats++;
        const project = canonicalClaimPath(cwd);
        return {
          ok: true,
          seatId: `seat-${seats}`,
          requester: { sessionId: "bg-session", project, ancestors: [], authDigest: "digest" },
          release: () => true,
        };
      },
      validateBackgroundAuthorization() { return { ok: true }; },
      onOwnerStopped() { return () => {}; },
      getBackgroundCapacity() { return { active: 0, max: 3, running: 0, starting: 0, commands: 0 }; },
    };
    const handlers = new Map<string, Array<(...args: any[]) => any>>();
    const pi = {
      on(event: string, handler: (...args: any[]) => any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
        return () => {};
      },
    };
    const confirmBackground = vi.fn().mockResolvedValue(true);
    const ui = { confirm: confirmBackground, notify: vi.fn(), editor: vi.fn(), select: vi.fn(), setWidget: vi.fn() };
    const ctx = {
      cwd, hasUI: true, mode: "tui",
      sessionManager: { getSessionId: () => "bg-session", getSessionFile: () => undefined },
      ui,
    };
    bindBackground(pi as any, manager);
    for (const handler of handlers.get("session_start") ?? []) handler({}, ctx);
    process.env[WINDOWS_BASH_SERIAL_ENV] = "host";
    const injected = Object.assign(new Error("add_item errno 1"), { code: "EPERM", syscall: "spawn", errno: 1 });
    spawnShell.mockImplementationOnce(() => makeTree({ started: "rejected", error: injected }).tree);
    const tool = boundedBash(cwd);
    const pending = tool.execute("bg-1", { command: "npm run build", run_in_background: true }, undefined, undefined, ctx).then(
      () => null,
      (error: unknown) => error as Error,
    );
    await flush(8);
    await vi.advanceTimersByTimeAsync(1700);
    const launched = await pending;
    expect(launched).toBeTruthy();
    expect(String(launched!.message)).toMatch(/add_item errno 1/);
    expect(confirmBackground).toHaveBeenCalledOnce();
    expect(spawnShell).toHaveBeenCalledOnce();

    // Same call id cannot reuse the already-consumed approval.
    const replay = await tool.execute("bg-1", { command: "npm run build", run_in_background: true }, undefined, undefined, ctx).then(
      () => null,
      (error: unknown) => error as Error,
    );
    expect(replay).toBeTruthy();
    expect(String(replay!.message)).toMatch(/already used|replay/i);
    expect(confirmBackground).toHaveBeenCalledOnce();
    expect(spawnShell).toHaveBeenCalledOnce();
  });
});
