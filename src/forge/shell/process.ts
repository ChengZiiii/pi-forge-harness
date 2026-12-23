import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:os";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import { windowsJob } from "./win-job.js";

// No command, project environment or arguments are interpreted by this process.
// Only after job assignment does the parent send one IPC message. Use a real
// shell 'spawn' acknowledgement, not bootstrap creation, as the launch receipt.
const bootstrap = `
const { spawn } = require('node:child_process');
process.once('message', ({ shell, args, env, input }) => {
  const child = spawn(shell, args, { env, windowsHide: true,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'] });
  child.once('error', e => { process.send({ error: e.message, code: e.code, syscall: e.syscall, errno: e.errno }); process.exitCode = 1; });
  child.once('spawn', () => {
    process.send({ started: true });
    if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
  child.once('exit', code => { process.exitCode = code ?? 1; });
});`;

/**
 * Platform mechanism that can prove every descendant of an arbitrary command
 * stopped writing. A POSIX process group is not sufficient: descendants can
 * escape with setsid() and keep writing after the group is empty. Likewise a
 * Windows Job Object tracks only Windows processes; arbitrary shell command
 * text can invoke WSL (`wsl.exe`, WindowsApps aliases) or another broker whose
 * Linux/remote descendants live outside the Job. "enforced-boundary" is reserved
 * for a future genuinely enforced boundary; current spawnShell paths report
 * "none" even while retaining the Job for Windows-side cleanup.
 */
export type ShellTreeProof = "enforced-boundary" | "none";

export interface ShellProcess {
  child: ChildProcess;
  started: Promise<void>;
  /**
   * Cleanup capability only: false means a Windows Job or POSIX process group
   * can terminate/reap tracked processes; true means the taskkill fallback is
   * used. This is not a whole-tree proof.
   */
  degraded: boolean;
  /**
   * Manager-consumable whole-tree proof, separate from cleanup capability.
   * "none" means `empty()` only reports backend membership/group state and
   * cannot prove that delegated writers stopped.
   */
  treeProof: ShellTreeProof;
  terminate(): void;
  empty(): boolean;
  dispose(): void;
}

export function spawnShell(command: string, cwd: string, env: NodeJS.ProcessEnv, shellPath: string | undefined, requireTree: boolean): ShellProcess {
  const { shell, args, commandTransport: transport = "argv" } = getShellConfig(shellPath);
  const payload = {
    shell, args: transport === "argv" ? [...args, command] : args,
    env: transport === "env" ? { ...env, [SHELL_COMMAND_ENV_VAR]: command } : env,
    input: transport === "stdin" ? command : undefined,
  };
  if (process.platform === "win32") {
    let job;
    try { job = windowsJob(); } catch (error) { if (requireTree) throw error; }
    if (job) {
      const owned = job;
      let child: ChildProcess | undefined;
      try {
        child = spawn(process.execPath, ["-e", bootstrap], {
          cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
          env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
        });
        child.on("error", () => {});
        if (!child.pid) throw new Error("Cannot start Windows shell bootstrap; check cwd");
        owned.assign(child.pid);
        const host = child;
        const started = new Promise<void>((resolve, reject) => {
          host.once("error", reject);
          host.once("close", () => reject(new Error("Windows launcher closed before shell start")));
          host.once("message", (msg: { started?: boolean; error?: string; code?: string; syscall?: string; errno?: number }) => {
            if (msg.started) { resolve(); return; }
            const error = new Error(msg.error || "Shell failed to start") as NodeJS.ErrnoException & { syscall?: string };
            if (msg.code) error.code = msg.code;
            if (msg.syscall) error.syscall = msg.syscall;
            if (typeof msg.errno === "number") error.errno = msg.errno;
            reject(error);
          });
          host.send(payload, error => { if (error) reject(error); });
        });
        // The Job remains in use for termination and Windows-process cleanup,
        // but an empty Job cannot prove that arbitrary command text did not
        // delegate a writer outside it (for example into WSL). Never claim a
        // whole-tree proof without an enforced boundary covering all writers.
        return { child, started, degraded: false, treeProof: "none", terminate: owned.terminate, empty: owned.empty, dispose: owned.close };
      } catch (error) {
        child?.kill(); owned.close(); throw error;
      }
    }
  }
  const degraded = process.platform === "win32";
  const child = spawn(shell, payload.args, {
    cwd, env: payload.env, windowsHide: true, detached: !degraded,
    stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
  });
  const started = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", resolve);
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(payload.input);
  return {
    child, started, degraded, treeProof: "none",
    terminate() {
      if (!child.pid) return;
      if (degraded) {
        if (child.exitCode !== null || child.signalCode) return;
        const fallback = () => { if (child.exitCode === null && !child.signalCode) child.kill(); };
        const killer = spawn(`${process.env.SystemRoot}\\System32\\taskkill.exe`, ["/T", "/F", "/PID", String(child.pid)], {
          windowsHide: true, stdio: "ignore", timeout: 1000,
        });
        killer.once("error", fallback);
        killer.once("close", fallback);
        return;
      }
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* verify separately */ }
    },
    empty() {
      if (!child.pid) return true;
      if (degraded) return false;
      try { process.kill(-child.pid, 0); return false; }
      catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
    },
    dispose() {},
  };
}

export function shellExitCode(code: number | null, signal: NodeJS.Signals | null) {
  return code ?? (signal ? 128 + constants.signals[signal] : null);
}
