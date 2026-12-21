import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { hasUnconfirmedShell, launchShell } from "../src/forge/shell/execution.js";

async function run(command: string, ms = 3000, signal?: AbortSignal, cwd = process.cwd()) {
  const start = performance.now();
  let text = "";
  const { done } = await launchShell({
    command, cwd, env: process.env, deadline: start + ms, signal, requireTree: true,
    onData(data) { text = (text + data.toString()).slice(-2048); },
  });
  const result = await done;
  return { ...result, text, elapsed: performance.now() - start };
}

describe("owned shell processes", () => {
  it("preserves quoting and exit status", async () => {
    expect(await run(`printf '%s' 'space 中文'; exit 7`)).toMatchObject({ text: "space 中文", exitCode: 7, unknown: false });
  });
  it("does not start with expired budget, cancellation or invalid cwd", async () => {
    await expect(run("exit 0", 0)).rejects.toThrow(/budget/);
    await expect(run("exit 0", 500, AbortSignal.abort())).rejects.toThrow();
    await expect(run("exit 0", 500, undefined, join(tmpdir(), "no-such-forge-cwd-92821"))).rejects.toThrow();
  });
  it("isolates silent and noisy concurrent calls; first stop wins", async () => {
    const cancel = new AbortController();
    const timer = setTimeout(() => cancel.abort(), 500);
    try {
      const [silent, noisy, normal] = await Promise.all([
        run("sleep 5", 700, cancel.signal), run("while true; do printf 'working\\n'; done", 700), run("sleep 0.8; printf okay"),
      ]);
      expect(silent).toMatchObject({ reason: "cancelled", unknown: false });
      expect(noisy).toMatchObject({ reason: "timeout", unknown: false });
      expect(noisy.text).toContain("working");
      expect(normal).toMatchObject({ exitCode: 0, text: "okay" });
      expect(Math.max(noisy.elapsed, silent.elapsed)).toBeLessThan(2500);
    } finally { clearTimeout(timer); }
  });
  it.each(["timeout", "cancelled"])("stops a writer even when its parent exits first (%s)", async reason => {
    const cwd = mkdtempSync(join(tmpdir(), "forge shell "));
    const cancel = new AbortController();
    try {
      const script = `require("child_process").spawn(process.execPath,["-e",\`let n=0; const timer=setInterval(()=>{require("fs").appendFileSync("marker", "x"); if(++n===160)clearInterval(timer)},50)\`],{stdio:"inherit",detached:process.platform==="win32"}).unref()`;
      // The shell cannot print this sentinel until the Node parent has exited
      // and the orphan has actually written. Never cancel on a startup guess.
      const command = `node -e '${script}' && while [ ! -s marker ]; do sleep 0.02; done && printf parent-exited`;
      const count = () => readFileSync(join(cwd, "marker")).length;
      const start = performance.now();
      const deadline = start + (reason === "timeout" ? 2500 : 3000);
      let cancelledAt: number | undefined;
      let text = "";
      const { done } = await launchShell({
        command, cwd, env: process.env, deadline, signal: cancel.signal, requireTree: true,
        onData(data) {
          text = (text + data.toString()).slice(-2048);
          if (reason === "cancelled" && text === "parent-exited" && !cancel.signal.aborted) {
            cancelledAt = performance.now();
            cancel.abort();
          }
        },
      });
      const result = await done;
      const returned = performance.now();
      expect(result).toMatchObject({ reason, unknown: false });
      expect(text).toBe("parent-exited");
      if (reason === "cancelled") expect(cancelledAt).toBeDefined();
      expect(returned - (cancelledAt ?? deadline)).toBeLessThan(2000);
      expect(returned).toBeLessThan(deadline + 2000);
      const before = count();
      expect(before).toBeGreaterThan(0);
      await delay(300);
      expect(count()).toBe(before);
      expect(hasUnconfirmedShell(cwd)).toBe(false);
    } finally { cancel.abort(); rmSync(cwd, { recursive: true, force: true }); }
  }, 8500);
});
