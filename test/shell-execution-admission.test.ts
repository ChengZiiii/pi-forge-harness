import { beforeEach, expect, it, vi } from "vitest";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { BackgroundRequestContext } from "../src/forge/shell/background.js";
import { boundedBash } from "../src/forge/shell/tool.js";

// Exercise Pi's actual prefix handling, but never run a background process.
const { confirm, launch, adopt } = vi.hoisted(() => ({
  confirm: vi.fn(), launch: vi.fn(), adopt: vi.fn(),
}));
const adoptRequests: any[] = [];
vi.mock("../src/forge/shell/execution.js", () => ({ launchShell: launch }));
vi.mock("../src/forge/shell/background.js", () => ({
  requestBackground: async (_ctx: unknown, request: BackgroundRequestContext) => {
    confirm(request.command);
    await request.launch(new AbortController().signal, () => {});
    return "started #fake";
  },
  adoptBackground: async (_ctx: unknown, request: any) => {
    await adopt(request);
    adoptRequests.push(request);
    request.attachOutput?.(() => {});
    return "bg-promoted";
  },
}));

beforeEach(() => {
  confirm.mockClear();
  adopt.mockReset();
  adoptRequests.length = 0;
  launch.mockReset().mockResolvedValue({ done: Promise.resolve({ exitCode: 0 }) });
});

function request(command: string, commandPrefix?: string) {
  const cwd = process.cwd();
  const ctx = {
    cwd, tools: [{ name: "bash" }], hasUI: true,
    sessionManager: { getSessionId: () => "fixture", getSessionFile: () => undefined },
  } as unknown as ExtensionToolContext;
  return boundedBash(cwd, { commandPrefix }).execute("test", { command, run_in_background: true }, undefined, undefined, ctx);
}

async function foreground(command: string, outcome: Record<string, unknown>, options: {
  launchHandle?: Record<string, unknown>;
  binding?: Record<string, unknown>;
} = {}) {
  const cwd = process.cwd();
  const toolCtx = {
    cwd, tools: [{ name: "bash" }], hasUI: false,
    sessionManager: { getSessionId: () => "fixture", getSessionFile: () => undefined },
  } as unknown as ExtensionToolContext;
  const settlements: any[] = [];
  const events: any[] = [];
  launch.mockResolvedValueOnce(options.launchHandle ?? { done: Promise.resolve(outcome) });
  const tool = boundedBash(cwd, {
    parent: toolCtx,
    trustedBash: {
      attemptId: "attempt-fg",
      onSettlement: evidence => settlements.push(evidence),
      onBackgroundTask: event => events.push(event),
      ...(options.binding ?? {}),
    },
  });
  const result = await tool.execute("call-fg", { command }, undefined, undefined, toolCtx);
  return { result, settlements, events };
}

async function microtasks(times = 12): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

it.each([
  "npm run deploy", "npm test && echo", "npm test; echo x", "npm test | cat", "npm test &",
  "npm run $(echo build)", "npm test `echo x`", "npm test > log", "npm test < input",
  "npm test\necho x", "npm test\n", "echo npm run build", "X=1 npm test", "npm run build -- deploy",
  "cargo clean", "dotnet publish", "grep hello .",
])("refuses before confirmation and launch: %j", async command => {
  await expect(request(command)).rejects.toThrow(/single explicit build\/test/);
  expect(confirm).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

it("rechecks the complete Pi command including a configured prefix", async () => {
  await expect(request("npm run build", "export FLAG=1")).rejects.toThrow(/single explicit build\/test/);
  expect(confirm).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});

it("sends a single npm run build through the confirmation gate exactly once", async () => {
  const result = await request("npm run build");
  expect(confirm).toHaveBeenCalledExactlyOnceWith("npm run build");
  expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: "npm run build", requireTree: true }));
  expect(result.structuredContent).toMatchObject({ status: "started", receipt: "started #fake" });
});

it("accepts foreground root-exit settlement for treeProof none and for enforced-boundary proof", async () => {
  const noProof = await foreground("printf unproven", {
    exitCode: 0, unknown: false, degraded: false, treeReclaimed: false, treeProof: "none", rootExited: true,
  });
  expect(noProof.result.structuredContent).toMatchObject({
    status: "completed", exit_code: 0, treeProof: "none", treeReclaimed: false, rootExitObserved: true,
  });
  expect(noProof.settlements).toEqual([{
    attemptId: "attempt-fg", toolCallId: "call-fg", owner: "forge",
    foreground: true, bounded: true, terminal: "settled",
    unknown: false, degraded: false, treeReclaimed: false, treeProof: "none",
    rootExitObserved: true, exitCode: 0, toolError: false,
  }]);

  const proved = await foreground("printf proved", {
    exitCode: 0, unknown: false, degraded: false, treeReclaimed: true, treeProof: "enforced-boundary", rootExited: true,
  });
  expect(proved.result.structuredContent).toMatchObject({ status: "completed", exit_code: 0 });
  expect(proved.settlements).toEqual([{
    attemptId: "attempt-fg", toolCallId: "call-fg", owner: "forge",
    foreground: true, bounded: true, terminal: "settled",
    unknown: false, degraded: false, treeReclaimed: true, treeProof: "enforced-boundary",
    rootExitObserved: true, exitCode: 0, toolError: false,
  }]);
});

it("models a non-zero exit as terminal settlement with separate exitCode/toolError, not command success", async () => {
  const { result, settlements } = await foreground("exit 7", {
    exitCode: 7, unknown: false, degraded: false, treeReclaimed: false, treeProof: "none", rootExited: true,
  });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ status: "failed", exit_code: 7 });
  expect(settlements).toEqual([{
    attemptId: "attempt-fg", toolCallId: "call-fg", owner: "forge",
    foreground: true, bounded: true, terminal: "settled",
    unknown: false, degraded: false, treeReclaimed: false, treeProof: "none",
    rootExitObserved: true, exitCode: 7, toolError: true,
  }]);
});

it.each([
  ["timeout with observed root exit", {
    exitCode: 143, reason: "timeout", unknown: false, degraded: false,
    treeReclaimed: false, treeProof: "none", rootExited: true, stopRequested: true,
  }, { stopRequested: true, exitCode: 143, toolError: true }],
  ["cancelled with observed root exit", {
    exitCode: 143, reason: "cancelled", unknown: false, degraded: false,
    treeReclaimed: false, treeProof: "none", rootExited: true, stopRequested: true,
  }, { stopRequested: true, exitCode: 143, toolError: true }],
  ["degraded supervision with observed root exit", {
    exitCode: 0, unknown: false, degraded: true, treeReclaimed: false,
    treeProof: "none", rootExited: true,
  }, { degraded: true, exitCode: 0, toolError: false }],
])("settles bounded root exit truthfully for %s", async (_label, outcome, expected) => {
  const { settlements } = await foreground("printf settled", outcome);
  expect(settlements).toEqual([{
    attemptId: "attempt-fg", toolCallId: "call-fg", owner: "forge",
    foreground: true, bounded: true, terminal: "settled",
    unknown: false, degraded: false, treeReclaimed: false, treeProof: "none",
    rootExitObserved: true, exitCode: 0, toolError: false,
    ...expected,
  }]);
});

it.each([
  ["unknown stop outcome", {
    exitCode: 0, reason: "timeout", unknown: true, degraded: false,
    treeReclaimed: false, treeProof: "none", rootExited: false, stopRequested: true,
  }],
  ["root exit not observed", {
    exitCode: 0, reason: "timeout", unknown: false, degraded: false,
    treeReclaimed: false, treeProof: "none", rootExited: false, stopRequested: true,
  }],
  ["missing exit code", {
    exitCode: null, reason: "cancelled", unknown: false, degraded: false,
    treeReclaimed: false, treeProof: "none", rootExited: true,
  }],
])("withholds trusted foreground settlement for %s", async (_label, outcome) => {
  const { settlements } = await foreground("printf withheld", outcome);
  expect(settlements).toEqual([]);
});

it("stops rather than promoting an already-running shell whose settings were revoked", async () => {
  let trusted = true;
  const cwd = process.cwd();
  const ctx = { cwd, sessionManager: { getSessionId: () => "handoff", getSessionFile: () => undefined } } as unknown as ExtensionToolContext;
  const tool = boundedBash(cwd, {
    get shellSettings() {
      return { getShellPath: () => trusted ? "project-bash" : undefined, getShellCommandPrefix: () => trusted ? "printf project" : undefined };
    },
  });
  const stop = vi.fn();
  launch.mockImplementationOnce(async req => {
    expect(req.beforeSpawn()).toEqual({ command: "printf project\nsleep 30", shellPath: "project-bash" });
    trusted = false;
    return {
      foregroundDeadline: Promise.resolve("timeout"),
      done: new Promise(resolve => stop.mockImplementation(() => resolve({ exitCode: null, reason: "timeout" }))),
      stop,
    };
  });
  await tool.execute("handoff", { command: "sleep 30" }, undefined, undefined, ctx);
  expect(stop).toHaveBeenCalledExactlyOnceWith("timeout");
  expect(adopt).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledOnce();
});

it("promotes a foreground timeout to an identifiable background task without a second launch or foreground settlement", async () => {
  let resolveDeadline!: (value: "timeout") => void;
  const foregroundDeadline = new Promise<"timeout">(resolve => { resolveDeadline = resolve; });
  const runDone = new Promise<any>(() => {});
  const stop = vi.fn();
  const cwd = process.cwd();
  const toolCtx = {
    cwd, tools: [{ name: "bash" }], hasUI: false,
    sessionManager: { getSessionId: () => "fixture", getSessionFile: () => undefined },
  } as unknown as ExtensionToolContext;
  const settlements: any[] = [];
  const events: any[] = [];
  launch.mockResolvedValueOnce({
    done: runDone,
    foregroundDeadline,
    stop,
  });
  const tool = boundedBash(cwd, {
    parent: toolCtx,
    trustedBash: {
      attemptId: "attempt-fg",
      onSettlement: evidence => settlements.push(evidence),
      onBackgroundTask: event => events.push(event),
    },
  });
  const pending = tool.execute("call-promote", { command: "sleep 30", timeout: 1 }, undefined, undefined, toolCtx);
  await microtasks();
  expect(launch).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({
    command: "sleep 30", requireTree: true, stopOnDeadline: false,
  }));
  resolveDeadline("timeout");
  const result = await pending;
  expect(result).toMatchObject({
    structuredContent: { status: "started", receipt: "bg-promoted", taskId: "bg-promoted", taskStatus: "running" },
  });
  // The already-running handle is adopted exactly once; no relaunch, no
  // duplicate approval/confirm and no terminal foreground settlement.
  expect(adopt).toHaveBeenCalledTimes(1);
  expect(launch).toHaveBeenCalledTimes(1);
  expect(confirm).not.toHaveBeenCalled();
  expect(settlements).toEqual([]);
  expect(adoptRequests).toHaveLength(1);
  expect(adoptRequests[0]).toMatchObject({
    id: "call-promote", command: "sleep 30", cwd, seconds: 1,
    handle: { done: expect.anything(), stop: expect.any(Function) },
  });
  // Background views compute elapsed as Date.now() - startedAt. The adopted
  // task must receive an epoch wall-clock start, never performance.now().
  const promotedStartedAt = adoptRequests[0].startedAt as number;
  expect(Number.isFinite(promotedStartedAt)).toBe(true);
  expect(promotedStartedAt).toBeGreaterThan(1_000_000_000_000);
  expect(promotedStartedAt).toBeLessThanOrEqual(Date.now());
  expect(Date.now() - promotedStartedAt).toBeLessThan(10_000);
  expect(events).toEqual([
    { phase: "started", toolCallId: "call-promote", taskId: "bg-promoted", status: "running" },
  ]);
  // Stopping the adopted task routes back to the original live handle with
  // the canvas/timeout cause preserved (not a fresh stop or launch).
  adoptRequests[0].handle.stop("timeout");
  expect(stop).toHaveBeenCalledWith("timeout");
  // A terminal background lifecycle event is emitted through the exact task.
  adoptRequests[0].onSettled({
    id: "bg-promoted", status: "completed", exitCode: 0,
    stopRequested: false, rootExitObserved: true,
  });
  expect(events[1]).toEqual({
    phase: "settled", toolCallId: "call-promote", taskId: "bg-promoted",
    status: "completed", exitCode: 0, rootExitObserved: true,
  });
});

it("falls back to a bounded stop when timeout promotion cannot adopt into a background runtime", async () => {
  let resolveDeadline!: (value: "timeout") => void;
  const foregroundDeadline = new Promise<"timeout">(resolve => { resolveDeadline = resolve; });
  const stop = vi.fn();
  let resolveDone!: (value: any) => void;
  const done = new Promise(resolve => { resolveDone = resolve; });
  adopt.mockRejectedValueOnce(new Error("Background commands are unavailable: runtime is not bound"));
  launch.mockResolvedValueOnce({ done, foregroundDeadline, stop });
  const cwd = process.cwd();
  const toolCtx = {
    cwd, tools: [{ name: "bash" }], hasUI: false,
    sessionManager: { getSessionId: () => "fixture", getSessionFile: () => undefined },
  } as unknown as ExtensionToolContext;
  const tool = boundedBash(cwd, {
    parent: toolCtx,
    trustedBash: { attemptId: "attempt-fg", onSettlement: () => {} },
  });
  const pending = tool.execute("call-no-runtime", { command: "sleep 30", timeout: 1 }, undefined, undefined, toolCtx);
  await microtasks();
  expect(launch).toHaveBeenCalledTimes(1);
  resolveDeadline("timeout");
  await vi.waitFor(() => expect(stop).toHaveBeenCalledWith("timeout"));
  resolveDone({
    exitCode: 143, reason: "timeout", unknown: false, degraded: false,
    treeReclaimed: false, treeProof: "none", rootExited: true, stopRequested: true,
  });
  const result = await pending;
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ status: "timeout", reason: "timeout", exit_code: 143 });
  expect(JSON.stringify(result)).toContain("Background commands are unavailable: runtime is not bound");
});

it("withholds trusted foreground settlement when native execution throws without an exit code", async () => {
  const cwd = process.cwd();
  const toolCtx = {
    cwd, tools: [{ name: "bash" }], hasUI: false,
    sessionManager: { getSessionId: () => "fixture", getSessionFile: () => undefined },
  } as unknown as ExtensionToolContext;
  const settlements: any[] = [];
  launch.mockResolvedValueOnce({ done: Promise.resolve({
    exitCode: null, unknown: false, degraded: false, treeReclaimed: true, treeProof: "enforced-boundary",
  }) });
  const tool = boundedBash(cwd, {
    parent: toolCtx,
    trustedBash: { attemptId: "attempt-null", onSettlement: evidence => settlements.push(evidence) },
  });
  await expect(tool.execute("call-null", { command: "printf withheld" }, undefined, undefined, toolCtx))
    .rejects.toThrow(/without an exit code/);
  expect(settlements).toEqual([]);
});
