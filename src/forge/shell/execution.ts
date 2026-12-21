import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { shellExitCode, spawnShell, type ShellProcess } from "./process.js";
import {
  acquireWindowsShellSerialSlot,
  resolveWindowsBashSerialMode,
  WindowsBashSerialTimeoutError,
  type WindowsBashSerialEnabledMode,
  type WindowsBashSerialMode,
} from "./win-serial.js";

export interface ShellLaunchFailure {
  phase: "spawn";
  code?: string;
  errno?: number;
  syscall?: string;
  message: string;
}

export interface ShellSerialInfo {
  mode: WindowsBashSerialEnabledMode;
  queueWaitMs: number;
}

export interface ShellOutcome {
  exitCode: number | null;
  reason?: "timeout" | "cancelled" | "failed";
  unknown?: boolean;
  degraded?: boolean;
  serial?: ShellSerialInfo;
  launchFailure?: ShellLaunchFailure;
}
const pending = new Map<symbol, string>();
function project(cwd: string) {
  let path = resolve(cwd);
  try { path = realpathSync.native(path); } catch { /* retain lexical claim */ }
  if (process.platform === "win32") path = path.toLowerCase();
  return path.endsWith(sep) ? path : path + sep;
}
export function hasUnconfirmedShell(cwd: string) {
  if (!pending.size) return false;
  const area = project(cwd);
  return [...pending.values()].some(held => held.startsWith(area) || area.startsWith(held));
}

function diagnosticText(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value);
  const cleaned = raw
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 500) || "Windows Bash launch failed";
}

function launchFailureFrom(error: unknown): ShellLaunchFailure {
  const failure: ShellLaunchFailure = { phase: "spawn", message: diagnosticText(error) };
  if (typeof error === "object" && error !== null) {
    const err = error as NodeJS.ErrnoException & { syscall?: string };
    if (typeof err.code === "string" && err.code.trim()) failure.code = err.code.trim().slice(0, 80);
    if (typeof err.syscall === "string" && err.syscall.trim()) failure.syscall = err.syscall.trim().slice(0, 80);
    if (typeof err.errno === "number" && Number.isFinite(err.errno)) failure.errno = err.errno;
  }
  return failure;
}

function launchErrorMessage(failure: ShellLaunchFailure): string {
  const tags: string[] = [];
  if (failure.code && !failure.message.includes(failure.code)) tags.push(failure.code);
  if (failure.syscall && !failure.message.includes(failure.syscall)) tags.push(failure.syscall);
  if (failure.errno !== undefined && !failure.message.includes(`errno ${failure.errno}`)) tags.push(`errno ${failure.errno}`);
  return tags.length > 0 ? `${failure.message} (${tags.join(", ")})` : failure.message;
}

function outcomeError(error: unknown, outcome: ShellOutcome): Error {
  const message = error instanceof Error ? error.message : String(error);
  return Object.assign(new Error(message), { outcome });
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export interface ShellRequest {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  shellPath?: string;
  deadline: number;
  signal?: AbortSignal;
  requireTree: boolean;
  onData(data: Buffer): void;
}

// Resolve the receipt only after actual shell startup; a second, independent
// promise outlives the tool call for approved background tasks.
export async function launchShell(req: ShellRequest): Promise<{ done: Promise<ShellOutcome> }> {
  req.signal?.throwIfAborted();
  if (req.deadline <= performance.now()) throw new Error("Shell budget exhausted before launch");

  // Default is off: normal concurrency. The isolated compatibility option is
  // read from the effective shell environment (or process env for callers
  // without one) and applies only on Windows.
  const serialMode: WindowsBashSerialMode = resolveWindowsBashSerialMode(req.env ?? process.env);
  let serial: ShellSerialInfo | undefined;
  let releaseSlot: (() => void) | undefined;
  if (serialMode !== "off") {
    try {
      const slot = await acquireWindowsShellSerialSlot(serialMode, { signal: req.signal, deadline: req.deadline });
      releaseSlot = slot.release;
      serial = { mode: slot.mode, queueWaitMs: roundMs(slot.queueWaitMs) };
    } catch (error) {
      if (error instanceof WindowsBashSerialTimeoutError) {
        const timeoutSerial: ShellSerialInfo = {
          mode: error.serialMode,
          queueWaitMs: roundMs(error.queueWaitMs),
        };
        throw outcomeError(new Error(error.message), { exitCode: null, reason: "timeout", serial: timeoutSerial });
      }
      throw error;
    }
    // Abort/deadline may have arrived between grant and continuation. Release
    // the slot and refuse to start a process in that case (zero launches).
    try {
      req.signal?.throwIfAborted();
      if (req.deadline <= performance.now()) {
        throw outcomeError(
          new Error("Shell budget exhausted while waiting for Windows Bash serial launch slot"),
          { exitCode: null, reason: "timeout", ...(serial ? { serial } : {}) },
        );
      }
    } catch (error) {
      releaseSlot?.();
      releaseSlot = undefined;
      throw error;
    }
  }
  const release = () => {
    const current = releaseSlot;
    releaseSlot = undefined;
    current?.();
  };

  // Host-lifetime serialization needs verified stop supervision: refuse
  // before starting when the Windows Job Object path is unavailable instead
  // of degrading into an unverifiable running command.
  const requireSupervision = req.requireTree || serialMode === "host";
  let tree: ShellProcess;
  try {
    tree = spawnShell(req.command, req.cwd, req.env, req.shellPath, requireSupervision);
  } catch (error) {
    release();
    // Keep the original POSIX behavior: synchronous launch errors propagate
    // unchanged. Windows launch diagnostics are additive and Windows-only.
    if (process.platform !== "win32") throw error;
    const failure = launchFailureFrom(error);
    if (serialMode === "host" && /supervis|job/i.test(failure.message)) {
      failure.message = `${failure.message} Host serial compatibility requires verified Windows process supervision; launch refused before starting.`.slice(0, 600);
    }
    const outcome: ShellOutcome = {
      exitCode: null,
      reason: "failed",
      ...(serial ? { serial } : {}),
      launchFailure: failure,
    };
    throw outcomeError(new Error(launchErrorMessage(failure)), outcome);
  }

  // Startup-only compatibility holds the shared slot until the real startup
  // receipt (or failure) arrives; the command then runs concurrently.
  if (serialMode === "startup") {
    const releaseStartup = () => release();
    Promise.resolve(tree.started).then(releaseStartup, releaseStartup);
  }

  const { child } = tree;
  let startupFailure: ShellLaunchFailure | undefined;
  const done = new Promise<ShellOutcome>(resolveDone => {
    let closed = false;
    let settled = false;
    let detachedWriter = false;
    let exitCode: number | null = null;
    let reason: ShellOutcome["reason"];
    let cleanup: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    const token = Symbol();
    const releaseHost = () => { if (serialMode === "host") release(); };
    const data = (chunk: Buffer) => {
      if (!settled) req.onData(chunk);
    };
    child.stdout?.on("data", data);
    child.stderr?.on("data", data);
    const cancel = () => stop("cancelled");
    const timeout = setTimeout(() => stop("timeout"), Math.max(0, req.deadline - performance.now()));
    function finish(unknown: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout); clearTimeout(cleanup); clearTimeout(poll);
      req.signal?.removeEventListener("abort", cancel);
      if (unknown) {
        pending.set(token, project(req.cwd));
        child.stdout?.destroy(); child.stderr?.destroy(); child.unref();
        if (child.connected) child.disconnect();
        // An expired PID is not evidence. Retain the job handle, never retry
        // a termination by numeric PID, and never revise the original verdict.
        if (!tree.degraded && !detachedWriter) {
          const verify = setInterval(() => {
            if (!tree.empty()) return;
            clearInterval(verify); tree.dispose(); pending.delete(token);
            releaseHost();
          }, 500);
          verify.unref();
        }
        // An unconfirmed stop must never release the host-lifetime slot
        // early. Without a verifiable tree the slot stays held (occupancy
        // also stays in `pending`) until an explicit test reset or host exit.
      } else {
        tree.dispose();
        releaseHost();
      }
      const launchFailure = startupFailure;
      resolveDone({
        exitCode, reason, unknown, degraded: tree.degraded,
        ...(serial ? { serial } : {}),
        ...(launchFailure ? { launchFailure } : {}),
      });
    }
    function check() {
      if (settled) return;
      clearTimeout(poll);
      if (closed && (tree.degraded ? !reason || reason === "failed" : tree.empty())) return finish(false);
      if (closed && tree.degraded) return finish(true);
      if (closed) poll = setTimeout(check, 25);
    }
    function stop(cause: ShellOutcome["reason"]) {
      if (settled || reason) return;
      reason = cause;
      cleanup = setTimeout(() => {
        // A POSIX child can escape the process group with setsid and still
        // hold a pipe. Closing our side cannot prove it stopped writing.
        detachedWriter = process.platform !== "win32" && !closed;
        finish(detachedWriter || !tree.empty());
      }, 1600);
      tree.terminate();
      check();
    }
    child.once("close", (code, signal) => {
      closed = true; exitCode = shellExitCode(code, signal);
      check();
    });
    tree.started.catch(error => {
      if (process.platform === "win32" && !startupFailure) startupFailure = launchFailureFrom(error);
      stop("failed");
    });
    req.signal?.addEventListener("abort", cancel, { once: true });
    if (req.signal?.aborted) cancel();
    else if (performance.now() >= req.deadline) stop("timeout");
  });
  try {
    await Promise.race([tree.started, done.then(() => { throw new Error("Shell stopped before startup"); })]);
  } catch (error) {
    const outcome = await done;
    const failure = process.platform === "win32" ? outcome.launchFailure : undefined;
    const message = failure ? launchErrorMessage(failure)
      : outcome.reason === "timeout" ? "Shell timed out during startup"
      : outcome.reason === "cancelled" ? "Shell cancelled during startup" : String(error);
    throw Object.assign(new Error(message), { outcome });
  }
  return { done };
}
