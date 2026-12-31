import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    expect(await run(`printf '%s' 'space 中文'; exit 7`)).toMatchObject({
      text: "space 中文", exitCode: 7, unknown: false, degraded: false,
      // Normal execution semantics are unchanged, but arbitrary command text
      // has no whole-tree proof on POSIX or via a Windows Job Object.
      treeReclaimed: false, treeProof: "none",
    });
  });
  it("does not start with expired budget, cancellation or invalid cwd", async () => {
    await expect(run("exit 0", 0)).rejects.toThrow(/budget/);
    await expect(run("exit 0", 500, AbortSignal.abort())).rejects.toThrow();
    await expect(run("exit 0", 500, undefined, join(tmpdir(), "no-such-forge-cwd-92821"))).rejects.toThrow();
  });
  it("isolates silent and noisy concurrent calls; first stop wins", async () => {
    const cancel = new AbortController();
    let silentText = "", noisyText = "";
    let noisyReady!: () => void;
    const ready = new Promise<void>(resolve => { noisyReady = resolve; });
    const [silent, noisy, normal] = await Promise.all([
      launchShell({ command: "sleep 10", cwd: process.cwd(), env: process.env, deadline: performance.now() + 10000, signal: cancel.signal, requireTree: true, onData(data) { silentText += data.toString(); } }),
      launchShell({ command: "while true; do printf 'working\\n'; done", cwd: process.cwd(), env: process.env, deadline: performance.now() + 10000, requireTree: true, onData(data) { noisyText = (noisyText + data.toString()).slice(-2048); noisyReady(); } }),
      run("printf okay", 10000),
    ]);
    await ready;
    const stopping = performance.now();
    cancel.abort();
    silent.stop("timeout");
    noisy.stop("timeout");
    const [silentResult, noisyResult] = await Promise.all([silent.done, noisy.done]);
    expect(performance.now() - stopping).toBeLessThan(2500);
    expect(silentResult).toMatchObject({ reason: "cancelled", unknown: false });
    expect(noisyResult).toMatchObject({ reason: "timeout", unknown: false });
    expect(silentText).toBe("");
    expect(noisyText).toContain("working");
    expect(normal).toMatchObject({ exitCode: 0, text: "okay" });
  }, 20000);
  it("settles observed root exit promptly even while a detached writer continues, without claiming whole-tree stop", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "forge shell "));
    let childPid: number | undefined;
    try {
      const script = `const fs=require("fs"); const pid=require("child_process").spawn(process.execPath,["-e",\`let n=0; const timer=setInterval(()=>{require("fs").appendFileSync("marker", "x"); if(++n===160)clearInterval(timer)},50)\`],{stdio:"inherit",detached:process.platform==="win32"}); fs.writeFileSync("writer.pid",String(pid.pid)); pid.unref()`;
      // The shell cannot print this sentinel until the Node parent has exited
      // and the orphan has actually written.
      const command = `node -e '${script}' && while [ ! -s marker ]; do sleep 0.02; done && printf parent-exited`;
      const count = () => readFileSync(join(cwd, "marker")).length;
      const start = performance.now();
      const textOut = { value: "" };
      let parentExitedAt = 0;
      const { done } = await launchShell({
        command, cwd, env: process.env, deadline: start + 10000, requireTree: true,
        onData(data) {
          textOut.value = (textOut.value + data.toString()).slice(-2048);
          if (textOut.value === "parent-exited") parentExitedAt = performance.now();
        },
      });
      const result = await done;
      expect(result).toMatchObject({
        exitCode: 0, reason: undefined, unknown: false, degraded: false,
        treeReclaimed: false, treeProof: "none", rootExited: true,
      });
      expect(textOut.value).toBe("parent-exited");
      // Root exit settles the call; it must not wait for the detached writer's
      // inherited stdio or claim the writer stopped.
      expect(performance.now() - parentExitedAt).toBeLessThan(2000);
      expect(hasUnconfirmedShell(cwd)).toBe(false);
      for (let i = 0; i < 50; i++) {
        try {
          const pid = Number(readFileSync(join(cwd, "writer.pid"), "utf8"));
          if (Number.isInteger(pid) && pid > 0) { childPid = pid; break; }
        } catch { /* wait for pid file */ }
        await delay(20);
      }
      const before = count();
      expect(before).toBeGreaterThan(0);
      await delay(300);
      // Backend disposal may stop the detached writer; the contract only
      // requires root-exit settlement without a whole-tree claim.
      expect(count()).toBeGreaterThanOrEqual(before);
    } finally {
      for (let attempt = 0; attempt < 5; attempt++) {
        if (childPid !== undefined) {
          try { process.kill(childPid, "SIGKILL"); } catch { /* already exited */ }
        }
        try { rmSync(cwd, { recursive: true, force: true }); break; } catch { await delay(100); }
      }
    }
  }, 8500);

  it("stops a writer on cancellation even when its parent exits first", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "forge shell "));
    const cancel = new AbortController();
    try {
      const script = `require("child_process").spawn(process.execPath,["-e",\`let n=0; const timer=setInterval(()=>{require("fs").appendFileSync("marker", "x"); if(++n===160)clearInterval(timer)},50)\`],{stdio:"inherit",detached:process.platform==="win32"}).unref()`;
      const command = `node -e '${script}' && while [ ! -s marker ]; do sleep 0.02; done && printf parent-exited`;
      const count = () => readFileSync(join(cwd, "marker")).length;
      const start = performance.now();
      const deadline = start + 3000;
      let cancelledAt: number | undefined;
      let text = "";
      const { done } = await launchShell({
        command, cwd, env: process.env, deadline, signal: cancel.signal, requireTree: true,
        onData(data) {
          text = (text + data.toString()).slice(-2048);
          if (text === "parent-exited" && !cancel.signal.aborted) {
            cancelledAt = performance.now();
            cancel.abort();
          }
        },
      });
      const result = await done;
      const returned = performance.now();
      expect(result).toMatchObject({
        reason: "cancelled", unknown: false, degraded: false,
        treeReclaimed: false, treeProof: "none", stopRequested: true,
      });
      expect(text).toBe("parent-exited");
      expect(cancelledAt).toBeDefined();
      expect(returned - cancelledAt!).toBeLessThan(2500);
      expect(returned).toBeLessThan(deadline + 2000);
      const before = count();
      expect(before).toBeGreaterThan(0);
      await delay(300);
      expect(count()).toBe(before);
      expect(hasUnconfirmedShell(cwd)).toBe(false);
    } finally {
      cancel.abort();
      for (let attempt = 0; attempt < 5; attempt++) {
        try { rmSync(cwd, { recursive: true, force: true }); break; } catch { await delay(100); }
      }
    }
  }, 8500);
  it.skipIf(process.platform === "win32")("does not claim whole-tree reclamation when a detached descendant escapes with closed stdio", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "forge shell detached "));
    const pidFile = join(cwd, "descendant.pid");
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
      rmSync(cwd, { recursive: true, force: true });
    };
    try {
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
      writeFileSync(join(cwd, "detached.js"), parentScript);
      const result = await run("node detached.js", 5000, undefined, cwd);
      // Capture the escaped descendant PID before any fallible assertion so
      // cleanup in finally can always kill it; the wait is bounded.
      for (let i = 0; i < 50 && !existsSync(pidFile); i++) await delay(20);
      childPid = readChildPid();
      expect(result).toMatchObject({
        exitCode: 0, reason: undefined, unknown: false, degraded: false,
        treeReclaimed: false, treeProof: "none",
      });
      const marker = join(cwd, "marker");
      for (let i = 0; i < 100 && !(existsSync(marker) && readFileSync(marker).length > 0); i++) await delay(20);
      expect(childPid).toBeDefined();
      const before = readFileSync(marker).length;
      expect(before).toBeGreaterThan(0);
      await delay(250);
      expect(readFileSync(marker).length).toBeGreaterThan(before);
    } finally {
      cleanup();
    }
  }, 8000);
});
