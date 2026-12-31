import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { launchShell, hasUnconfirmedShell } from "../src/forge/shell/execution.js";

const { spawnShell } = vi.hoisted(() => ({ spawnShell: vi.fn() }));
vi.mock("../src/forge/shell/process.js", () => ({ spawnShell, shellExitCode: (code: number) => code }));

it("drains after root exit without triggering foreground promotion", async () => {
  vi.useFakeTimers();
  try {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref() {} });
    const terminate = vi.fn();
    spawnShell.mockReturnValueOnce({ child, started: Promise.resolve(), empty: () => false, terminate, dispose: vi.fn(), degraded: false, treeProof: "none" });
    const chunks: string[] = [];
    const handle = await launchShell({ command: "test", cwd: join(process.cwd(), "workspace"), env: {}, deadline: performance.now() + 50, stopOnDeadline: false, onData: b => chunks.push(b.toString()) });
    let promoted = false;
    void handle.foregroundDeadline!.then(() => { promoted = true });
    child.emit("exit", 0, null);
    child.stdout.write("drained output");
    await vi.advanceTimersByTimeAsync(101);
    expect(await handle.done).toMatchObject({ exitCode: 0, rootExited: true });
    expect(chunks).toContain("drained output");
    expect(promoted).toBe(false);
    expect(terminate).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it("settles an unobserved root exit as bounded unknown with no sticky workspace lock", async () => {
  vi.useFakeTimers();
  try {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref() {} });
    const empty = vi.fn(() => false);
    const terminate = vi.fn();
    const dispose = vi.fn();
    spawnShell.mockReturnValueOnce({ child, started: Promise.resolve(), empty, terminate, dispose, degraded: false, treeProof: "none" });
    const cwd = join(process.cwd(), "workspace");
    const handle = await launchShell({
      command: "test", cwd, env: {}, deadline: performance.now() + 200,
      requireTree: true, onData() {},
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(terminate).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1600);
    expect(await handle.done).toMatchObject({
      exitCode: null,
      reason: "timeout",
      unknown: true,
      degraded: false,
      treeReclaimed: false,
      treeProof: "none",
      stopRequested: true,
      rootExited: false,
    });
    // Bounded reconciliation releases the host slot and leaves no sticky
    // "unconfirmed shell" state, even though tree emptiness never verified.
    expect(dispose).toHaveBeenCalledOnce();
    expect(hasUnconfirmedShell(cwd)).toBe(false);
    expect(hasUnconfirmedShell(join(cwd, "src"))).toBe(false);
    expect(hasUnconfirmedShell(process.cwd())).toBe(false);
    expect(hasUnconfirmedShell(`${cwd}-sibling`)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("reports a stop with observed root exit as not unknown while still claiming no whole-tree proof", async () => {
  vi.useFakeTimers();
  try {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref() {} });
    const terminate = vi.fn();
    const dispose = vi.fn();
    spawnShell.mockReturnValueOnce({
      child, started: Promise.resolve(), empty: () => false, terminate, dispose,
      degraded: false, treeProof: "none",
    });
    const handle = await launchShell({
      command: "test", cwd: join(process.cwd(), "workspace"), env: {},
      deadline: performance.now() + 200, requireTree: true, onData() {},
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(terminate).toHaveBeenCalledOnce();
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(1600);
    expect(await handle.done).toMatchObject({
      exitCode: 0, reason: "timeout", unknown: false, degraded: false,
      treeReclaimed: false, treeProof: "none", stopRequested: true, rootExited: true,
    });
    expect(dispose).toHaveBeenCalledOnce();
    expect(hasUnconfirmedShell(join(process.cwd(), "workspace"))).toBe(false);
  } finally { vi.useRealTimers(); }
});

it("keeps treeReclaimed false when Job-backed cleanup has no enforced boundary proof", async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref() {} });
  const dispose = vi.fn();
  spawnShell.mockReturnValueOnce({
    child, started: Promise.resolve(), empty: () => true, terminate: vi.fn(), dispose,
    // Non-degraded cleanup (Windows Job) is still not a whole-tree proof.
    degraded: false, treeProof: "none",
  });
  const handle = await launchShell({
    command: "test", cwd: join(process.cwd(), "workspace"), env: {}, deadline: performance.now() + 1000,
    requireTree: true, onData() {},
  });
  child.emit("close", 0, null);
  expect(await handle.done).toMatchObject({
    exitCode: 0, unknown: false, degraded: false, treeReclaimed: false,
    treeProof: "none", rootExited: true,
  });
  expect(dispose).toHaveBeenCalledOnce();
});
