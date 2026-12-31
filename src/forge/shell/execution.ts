import { shellExitCode, spawnShell, type ShellProcess, type ShellTreeProof } from "./process.js";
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
  /** True only when a bounded stop could not observe the root process end. */
  unknown?: boolean;
  degraded?: boolean;
  /** True only for a manager-consumable enforced-boundary proof; false for every current arbitrary Bash path. */
  treeReclaimed: boolean;
  /** Proof mechanism backing `treeReclaimed`; "none" never confirms whole-tree reclamation. */
  treeProof: ShellTreeProof;
  /** A best-effort stop/control request was issued for this run. */
  stopRequested?: boolean;
  /** The host observed the root shell process exit (not a whole-tree stop proof). */
  rootExited?: boolean;
  serial?: ShellSerialInfo;
  launchFailure?: ShellLaunchFailure;
}

/**
 * Bounded reconciliation replaces the former sticky "unconfirmed shell"
 * workspace lock. Missing whole-tree proof must not permanently block later
 * work; callers report the observed task/process state instead.
 */
export function hasUnconfirmedShell(_cwd: string): boolean {
  return false;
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
  /** Default true. False lets a foreground caller promote at the deadline instead of stopping. */
  stopOnDeadline?: boolean;
  /** Final authorization fence after any serial-slot wait and immediately before spawn. */
  beforeSpawn?: () => void | { command: string; shellPath: string | undefined };
  /** Synchronous admission-bound cwd check, after all live settings reads. */
  verifiedSpawnCwd?: () => string;
}

export interface ShellHandle {
  done: Promise<ShellOutcome>;
  /** Present when `stopOnDeadline === false`: resolves if the foreground wait ends while the root still runs. */
  foregroundDeadline?: Promise<"timeout">;
  /** Request a best-effort stop. The done promise reports the observed root state. */
  stop(cause?: "timeout" | "cancelled" | "failed"): void;
}

// Resolve the receipt only after actual shell startup; a second, independent
// promise outlives the tool call for approved/promoted background tasks.
export async function launchShell(req: ShellRequest): Promise<ShellHandle> {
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
        throw outcomeError(new Error(error.message), { exitCode: null, reason: "timeout", treeReclaimed: false, treeProof: "none", serial: timeoutSerial });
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
          { exitCode: null, reason: "timeout", treeReclaimed: false, treeProof: "none", ...(serial ? { serial } : {}) },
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
    req.signal?.throwIfAborted();
    if (req.deadline <= performance.now()) throw outcomeError(new Error("Shell budget exhausted before process spawn"), {
      exitCode: null, reason: "timeout", treeReclaimed: false, treeProof: "none", ...(serial ? { serial } : {}),
    });
    // Replace the entire pair: undefined may deliberately clear a revoked executable.
    const selected = req.beforeSpawn?.() ?? req;
    req.signal?.throwIfAborted();
    if (req.deadline <= performance.now()) throw outcomeError(new Error("Shell budget exhausted before process spawn"), {
      exitCode: null, reason: "timeout", treeReclaimed: false, treeProof: "none", ...(serial ? { serial } : {}),
    });
    // Do not reopen a Worker junction or run asynchronous work after verification.
    const spawnCwd = req.verifiedSpawnCwd ? req.verifiedSpawnCwd() : req.cwd;
    tree = spawnShell(selected.command, spawnCwd, req.env, selected.shellPath, requireSupervision);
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
      unknown: false,
      rootExited: false,
      treeReclaimed: false,
      treeProof: "none",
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
  let requestStop!: (cause?: "timeout" | "cancelled" | "failed") => void;
  let triggerDeadline: (() => void) | undefined;
  const foregroundDeadline = req.stopOnDeadline === false
    ? new Promise<"timeout">(resolveDeadline => { triggerDeadline = () => resolveDeadline("timeout"); })
    : undefined;
  const done = new Promise<ShellOutcome>(resolveDone => {
    let settled = false;
    let rootExited = false;
    let exitCode: number | null = null;
    let reason: ShellOutcome["reason"];
    let stopRequested = false;
    let drainTimer: NodeJS.Timeout | undefined;
    let cleanup: NodeJS.Timeout | undefined;
    const releaseHost = () => { if (serialMode === "host") release(); };
    const data = (chunk: Buffer) => {
      if (!settled) req.onData(chunk);
    };
    child.stdout?.on("data", data);
    child.stderr?.on("data", data);
    const cancel = () => stop("cancelled");
    function finish(unknown: boolean) {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer); clearTimeout(cleanup); clearTimeout(drainTimer);
      req.signal?.removeEventListener("abort", cancel);
      // Only a confirmed non-degraded platform proof may claim whole-tree
      // reclamation. Current spawnShell backends report "none", so ordinary
      // root exit settles the root call without claiming descendants stopped.
      const treeReclaimed = !unknown && !tree.degraded && tree.treeProof === "enforced-boundary" && tree.empty();
      if (unknown) {
        child.unref();
        child.stdout?.destroy(); child.stderr?.destroy();
        if (child.connected) child.disconnect();
      }
      try { tree.dispose(); } catch { /* best-effort cleanup */ }
      releaseHost();
      const launchFailure = startupFailure;
      resolveDone({
        exitCode, reason, unknown,
        degraded: tree.degraded, treeReclaimed, treeProof: tree.treeProof,
        ...(stopRequested ? { stopRequested: true } : {}),
        rootExited,
        ...(serial ? { serial } : {}),
        ...(launchFailure ? { launchFailure } : {}),
      });
    }
    function finishAfterRootExit() {
      if (settled) return;
      clearTimeout(drainTimer); drainTimer = undefined;
      finish(false);
    }
    function finishStopAfterExit() {
      if (settled) return;
      // Wait briefly for backend cleanup to drain (bounded by the stop grace
      // timer), but never turn missing whole-tree proof into a sticky lock.
      if (drainTimer !== undefined) return;
      const poll = () => {
        if (settled) return;
        if (tree.empty() || !reason) {
          clearTimeout(drainTimer); drainTimer = undefined;
          finish(!rootExited);
        } else {
          drainTimer = setTimeout(poll, 25);
        }
      };
      poll();
    }
    function settleStopAfterGrace() {
      if (settled) return;
      // Bounded best-effort stop: observed root exit is reported as such;
      // otherwise the root is unknown, with no sticky workspace/seat lock.
      // A startup failure before any shell receipt is a failed launch, not a
      // live unconfirmed process.
      const startupFailed = reason === "failed" && startupFailure !== undefined;
      finish(startupFailed ? false : !rootExited);
    }
    function stop(cause: ShellOutcome["reason"] = "cancelled") {
      if (settled || reason) return;
      reason = cause;
      stopRequested = true;
      cleanup = setTimeout(settleStopAfterGrace, 1600);
      try { tree.terminate(); } catch { /* observed outcome below */ }
    }
    requestStop = stop;
    const deadlineTimer = setTimeout(() => {
      if (settled) return;
      if (req.stopOnDeadline === false) triggerDeadline?.();
      else stop("timeout");
    }, Math.max(0, req.deadline - performance.now()));
    child.once("exit", (code, signal) => {
      if (rootExited) return;
      rootExited = true;
      clearTimeout(deadlineTimer);
      exitCode = shellExitCode(code, signal);
      if (reason) {
        // Stop requested: root exit is observed; let backend cleanup drain
        // within the same bounded stop grace, then settle truthfully.
        finishStopAfterExit();
      } else {
        // `exit` may precede buffered stdout 'data'/'close'. Wait briefly for
        // close, then settle even if a detached descendant kept stdio open.
        drainTimer = setTimeout(finishAfterRootExit, 100);
      }
    });
    child.once("close", (code, signal) => {
      if (!rootExited) {
        rootExited = true;
        exitCode = shellExitCode(code, signal);
      }
      if (reason) {
        finishStopAfterExit();
      } else {
        finishAfterRootExit();
      }
    });
    tree.started.catch(error => {
      if (process.platform === "win32" && !startupFailure) startupFailure = launchFailureFrom(error);
      stop("failed");
    });
    req.signal?.addEventListener("abort", cancel, { once: true });
    if (req.signal?.aborted) cancel();
    else if (performance.now() >= req.deadline) {
      if (req.stopOnDeadline === false) triggerDeadline?.();
      else stop("timeout");
    }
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
  return {
    done,
    ...(foregroundDeadline ? { foregroundDeadline } : {}),
    stop: (cause: "timeout" | "cancelled" | "failed" = "cancelled") => requestStop(cause),
  };
}
