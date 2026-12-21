import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { launchShell, hasUnconfirmedShell } from "../src/forge/shell/execution.js";

const { spawnShell } = vi.hoisted(() => ({ spawnShell: vi.fn() }));
vi.mock("../src/forge/shell/process.js", () => ({ spawnShell, shellExitCode: (code: number) => code }));

it("keeps overlapping scopes occupied after unconfirmed stop until independent verification", async () => {
  vi.useFakeTimers();
  try {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), unref() {} });
    const empty = vi.fn(() => false);
    const terminate = vi.fn();
    const dispose = vi.fn();
    spawnShell.mockReturnValueOnce({ child, started: Promise.resolve(), empty, terminate, dispose, degraded: false });
    const cwd = join(process.cwd(), "workspace");
    const cancel = new AbortController();
    const handle = await launchShell({
      command: "test", cwd, env: {}, deadline: performance.now() + 200, signal: cancel.signal,
      requireTree: true, onData() {},
    });
    child.emit("close", 0, null);
    await vi.advanceTimersByTimeAsync(250);
    cancel.abort();
    await vi.advanceTimersByTimeAsync(1600);
    expect(await handle.done).toMatchObject({ reason: "timeout", unknown: true });
    expect(terminate).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
    expect(hasUnconfirmedShell(cwd)).toBe(true);
    expect(hasUnconfirmedShell(join(cwd, "src"))).toBe(true);
    expect(hasUnconfirmedShell(process.cwd())).toBe(true);
    expect(hasUnconfirmedShell(`${cwd}-sibling`)).toBe(false);
    empty.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(hasUnconfirmedShell(cwd)).toBe(false);
    expect(dispose).toHaveBeenCalledOnce();
    expect(await handle.done).toMatchObject({ reason: "timeout", unknown: true });
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
