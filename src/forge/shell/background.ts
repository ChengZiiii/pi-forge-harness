/**
 * background.ts — Foreground-approved background build/test commands.
 *
 * A background task exists only after the current user explicitly approved the
 * exact command in a live confirmation dialog (spec: bound-shell-and-accelerate-search,
 * "当次授权的后台命令管理"). Approval is bound to project, session, worker
 * attempt, call id, command, real cwd, effective environment fingerprint and
 * the authorization generation; it is consumed exactly once and cannot start a
 * second time. Commands run under the executor's process supervisor via the
 * injected `launch` callback — never `&` shell operators.
 *
 * State is stored per bound (pi, manager) runtime and per owning
 * project/session. Listing and stopping only ever touch tasks owned by the
 * calling session; a cross-session or cross-role replay starts nothing.
 */

import { createHash, randomUUID } from "node:crypto";
import { canonicalClaimPath } from "../ledger.js";
import { hasUnconfirmedShell } from "./execution.js";
import { sanitizeProgressScope, sanitizeProgressWorker, startProgress } from "./progress.js";
import { t } from "../../i18n.js";
import type {
  BackgroundAuthorizationInput,
  BackgroundManagerPort,
  BackgroundRequesterSnapshot,
} from "./background-contract.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface BackgroundLaunchInput {
  command: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

export interface BackgroundLaunchHandle {
  done: Promise<{ exitCode: number | null; reason?: string; unknown?: boolean }>;
}

export type BackgroundRequestContext = {
  id: string;
  command: string;
  cwd: string;
  seconds: number;
  worker?: string;
  /** Tool-call abort signal (the model's call). */
  signal?: AbortSignal;
  /** Owning agent/parent abort signal (worker or main session budget). */
  ownerSignal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /**
   * Actually start the supervised process. Must resolve only after a real
   * spawn receipt (spec: 用持有进程的执行器，不返回伪成功).
   */
  launch: (stop: AbortSignal, output: (chunk: string) => void) => Promise<BackgroundLaunchHandle>;
};

export type BackgroundTaskStatus = "running" | "stopping" | "completed" | "stopped" | "error" | "unknown";

export interface BackgroundTaskView {
  id: string;
  requestId: string;
  /** Safe short summary; never the full command or its arguments. */
  commandSummary: string;
  /** Project-relative scope (or "external"); never a leaked absolute path. */
  scope: string;
  seconds: number;
  startedAt: number;
  elapsedMs: number;
  status: BackgroundTaskStatus;
  initiator: "main" | "worker";
  workerLabel?: string;
  exitCode?: number | null;
  reason?: string;
  /** Bounded, sanitized tail lines only. */
  outputTail: string[];
  outputTruncated: boolean;
  outputLineCount: number;
  /** True when an unverified stop still holds a shared background seat. */
  occupancyRetained: boolean;
}

export interface StopBackgroundResult {
  ok: boolean;
  status?: BackgroundTaskStatus;
  reason?: string;
}

interface BackgroundTask {
  id: string;
  requestId: string;
  command: string;
  commandSummary: string;
  cwd: string;
  cwdCanonical: string;
  project: string;
  seconds: number;
  startedAt: number;
  endedAt?: number;
  status: BackgroundTaskStatus;
  ownerKey: string;
  sessionId: string;
  worker?: string;
  workerLabel?: string;
  ancestors: string[];
  auth: BackgroundAuthorizationInput;
  ctx: ExtensionContext;
  stop: AbortController;
  releaseSeat: () => boolean;
  seatReleased: boolean;
  occupancyRetained: boolean;
  outputLines: string[];
  outputPartial: string;
  outputLineCount: number;
  exitCode?: number | null;
  reason?: string;
  stopReason?: string;
  timedOut: boolean;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  done?: Promise<void>;
  notified: boolean;
  progressHandle?: { output: () => void; stop: () => void };
  detach: Array<() => void>;
}

interface BackgroundRequestRecord {
  taskId: string;
  ownerKey: string;
  worker?: string;
  digest: string;
  state: "pending" | "launching" | "live" | "terminal" | "rejected";
  sessionId: string;
  project: string;
  /** Exact attempt/role/session binding captured at admission. */
  auth?: BackgroundAuthorizationInput;
  /** Set when a pending confirmation is cancelled (revocation, attempt change, lifecycle). */
  cancelApproval?: (reason: string) => void;
  rejectionReason?: string;
}

interface BackgroundRuntime {
  pi: ExtensionAPI;
  manager: BackgroundManagerPort;
  notify?: (taskId: string, view: BackgroundTaskView) => void;
  tasks: Map<string, BackgroundTask>;
  requests: Map<string, BackgroundRequestRecord>;
  sessionId?: string;
  project?: string;
  activeCtx?: ExtensionContext;
  contexts: WeakSet<object>;
  monitor?: ReturnType<typeof setInterval>;
  disposed: boolean;
  shuttingDown?: Promise<void>;
  detach: Array<() => void>;
  dispose: (options?: { forceReleaseSeats?: boolean }) => void;
}

const runtimes = new Set<BackgroundRuntime>();
let boundPis = new WeakMap<object, BackgroundRuntime>();

const MAX_TAIL_LINES = 20;
const MAX_LINE_CHARS = 200;
const MAX_PARTIAL_CHARS = 8192;
const MAX_CHUNK_CHARS = 65536;
let approvalTimeoutMs = 120_000;
let shutdownGraceMs = 2000;
const AUTHORIZATION_CHECK_MS = 1000;

function sessionIdOf(ctx: ExtensionContext | undefined): string | undefined {
  try {
    const id = (ctx as any)?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.trim() ? id : undefined;
  } catch {
    return undefined;
  }
}

function canonicalProject(ctx: ExtensionContext | undefined): string | undefined {
  try {
    const cwd = (ctx as any)?.cwd;
    if (typeof cwd !== "string" || !cwd.trim()) return undefined;
    return canonicalClaimPath(cwd);
  } catch {
    return undefined;
  }
}

function identityOf(ctx: ExtensionContext | undefined): { sessionId: string; project: string; ownerKey: string } | undefined {
  const sessionId = sessionIdOf(ctx);
  const project = canonicalProject(ctx);
  if (!sessionId || !project) return undefined;
  return { sessionId, project, ownerKey: `${project}|${sessionId}` };
}

function envDigest(env: NodeJS.ProcessEnv | undefined): string {
  if (!env) return "none";
  const entries: Array<[string, string]> = [];
  for (const key of Object.keys(env).sort()) {
    const value = env[key];
    if (value !== undefined) entries.push([key, value]);
  }
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function requestDigest(input: {
  ownerKey: string;
  worker?: string;
  command: string;
  cwdCanonical: string;
  seconds: number;
  env: string;
}): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

function liveRuntimes(): BackgroundRuntime[] {
  return [...runtimes].filter(runtime => !runtime.disposed);
}

function runtimesForManager(manager: BackgroundManagerPort | undefined): BackgroundRuntime[] {
  if (!manager) return [];
  return liveRuntimes().filter(runtime => runtime.manager === manager);
}

/**
 * Resolve the bound runtime for a real extension context. Session/project
 * identity is authoritative; there is no module-global "current manager".
 */
function resolveRuntime(
  ctx: ExtensionContext | undefined,
  options: { claim?: boolean } = {},
): BackgroundRuntime | undefined {
  if (!ctx) return undefined;
  const identity = identityOf(ctx);
  if (!identity) return undefined;
  const candidates = liveRuntimes().reverse();
  if (candidates.length === 0) return undefined;
  const exact = candidates.find(runtime =>
    runtime.sessionId === identity.sessionId && runtime.project === identity.project,
  );
  if (exact) return exact;
  const sameContext = candidates.find(runtime => runtime.contexts.has(ctx as object) && !runtime.sessionId);
  if (sameContext) {
    if (options.claim) bindRuntimeIdentity(sameContext, identity, ctx);
    return sameContext;
  }
  const unbound = candidates.filter(runtime => !runtime.sessionId);
  if (unbound.length === 1) {
    if (options.claim) bindRuntimeIdentity(unbound[0], identity, ctx);
    return unbound[0];
  }
  return undefined;
}

function bindRuntimeIdentity(
  runtime: BackgroundRuntime,
  identity: { sessionId: string; project: string },
  ctx: ExtensionContext,
): void {
  runtime.sessionId = identity.sessionId;
  runtime.project = identity.project;
  runtime.activeCtx = ctx;
  runtime.contexts.add(ctx as object);
}

function bindPiEvent(pi: ExtensionAPI, event: string, handler: (...args: any[]) => any): () => void {
  try {
    const on = (pi as any)?.on;
    if (typeof on !== "function") return () => {};
    const off = on.call(pi, event, handler);
    return typeof off === "function" ? off : () => {};
  } catch {
    return () => {};
  }
}

function requestTaskStop(
  runtime: BackgroundRuntime,
  task: BackgroundTask,
  reason: string,
  options: { clearTimer?: boolean } = {},
): boolean {
  if (task.status === "running") {
    task.status = "stopping";
    task.stopReason ??= reason;
    if (options.clearTimer !== false) clearTaskTimer(task);
    try { task.stop.abort(); } catch { /* ignore */ }
    return true;
  }
  if (task.status === "stopping") {
    task.stopReason ??= reason;
    if (options.clearTimer !== false) clearTaskTimer(task);
    try { task.stop.abort(); } catch { /* ignore */ }
    return true;
  }
  // Unknown stop is never retried by stale PID; occupancy stays protected.
  return false;
}

function clearTaskTimer(task: BackgroundTask): void {
  if (task.timeoutTimer !== undefined) {
    clearTimeout(task.timeoutTimer);
    task.timeoutTimer = undefined;
  }
}

function stopAllRuntimeTasks(runtime: BackgroundRuntime, reason: string): void {
  for (const task of runtime.tasks.values()) {
    if (task.status === "running" || task.status === "stopping") {
      requestTaskStop(runtime, task, reason);
    }
  }
  cancelPendingRequests(runtime, reason);
}

function cancelPendingRequests(runtime: BackgroundRuntime, reason: string): void {
  for (const record of runtime.requests.values()) {
    if (record.state !== "pending") continue;
    try { record.cancelApproval?.(reason); } catch { /* ignore */ }
  }
}

/** Bind one runtime session. Registers Pi session/shutdown lifecycle itself. */
export function bindBackground(
  pi: ExtensionAPI,
  manager: BackgroundManagerPort,
  notify?: (taskId: string, view: BackgroundTaskView) => void,
): void {
  if (!manager) return;
  // Re-binding the same pi/manager retires the previous runtime without
  // pretending unconfirmed processes stopped (seats remain protected).
  for (const old of liveRuntimes()) {
    if (old.pi === pi || old.manager === manager) old.dispose();
  }
  const runtime: BackgroundRuntime = {
    pi,
    manager,
    ...(notify ? { notify } : {}),
    tasks: new Map(),
    requests: new Map(),
    contexts: new WeakSet(),
    disposed: false,
    detach: [],
    dispose: (options = {}) => disposeRuntime(runtime, options),
  };
  runtimes.add(runtime);
  if (pi && (typeof pi === "object" || typeof pi === "function")) boundPis.set(pi as object, runtime);

  // Foreground uncertainty probe (owned by ./execution) feeds admission and
  // worker settlement protection.
  try {
    manager.setUnconfirmedShellProbe(hasUnconfirmedShell);
  } catch {
    /* probe wiring is best-effort; admission still checks capacity/conflict */
  }

  runtime.detach.push(bindPiEvent(pi, "session_start", (_event: any, ctx: ExtensionContext) => {
    handleSessionStart(runtime, ctx);
  }));
  runtime.detach.push(bindPiEvent(pi, "session_before_switch", () => {
    // The owning session is going away: request termination and verify via
    // each task's real completion; never replay or release unconfirmed seats.
    stopAllRuntimeTasks(runtime, "session switched");
  }));
  runtime.detach.push(bindPiEvent(pi, "session_shutdown", async () => {
    await shutdownRuntime(runtime, "session shutdown");
  }));

  try {
    const monitor = setInterval(() => recheckBackgroundAuthorizations(runtime.manager), AUTHORIZATION_CHECK_MS);
    (monitor as unknown as { unref?: () => void }).unref?.();
    runtime.monitor = monitor;
  } catch {
    /* timer is best-effort */
  }
}

function handleSessionStart(runtime: BackgroundRuntime, ctx: ExtensionContext): void {
  if (!ctx) return;
  const identity = identityOf(ctx);
  runtime.activeCtx = ctx;
  runtime.contexts.add(ctx as object);
  if (!identity) return;
  const changed = runtime.sessionId !== undefined
    && (runtime.sessionId !== identity.sessionId || runtime.project !== identity.project);
  if (changed) stopAllRuntimeTasks(runtime, "session changed");
  runtime.sessionId = identity.sessionId;
  runtime.project = identity.project;
}

function disposeRuntime(runtime: BackgroundRuntime, options: { forceReleaseSeats?: boolean } = {}): void {
  if (runtime.disposed) return;
  runtime.disposed = true;
  runtimes.delete(runtime);
  try {
    const bound = boundPis.get(runtime.pi as object);
    if (bound === runtime) boundPis.delete(runtime.pi as object);
  } catch { /* ignore */ }
  if (runtime.monitor !== undefined) {
    clearInterval(runtime.monitor);
    runtime.monitor = undefined;
  }
  for (const detach of runtime.detach.splice(0)) {
    try { detach(); } catch { /* ignore */ }
  }
  for (const task of runtime.tasks.values()) {
    const live = task.status === "running" || task.status === "stopping";
    if (live) {
      task.status = "stopping";
      task.stopReason ??= "runtime disposed";
      clearTaskTimer(task);
      try { task.stop.abort(); } catch { /* ignore */ }
      task.progressHandle?.stop();
      if (!options.forceReleaseSeats) {
        // Disposal is not proof of stop: keep the shared seat until the real
        // executor confirms (or the manager tears down).
        task.status = "unknown";
        task.endedAt ??= Date.now();
        task.reason ??= "runtime disposed before stop was confirmed";
        task.occupancyRetained = true;
        notifyOnce(runtime, task);
      }
    }
    if (options.forceReleaseSeats) {
      if (!task.seatReleased) {
        try { task.releaseSeat(); } catch { /* ignore */ }
        task.seatReleased = true;
      }
      task.occupancyRetained = false;
      if (live) {
        task.status = "unknown";
        task.endedAt ??= Date.now();
        task.reason ??= "runtime disposed before stop was confirmed";
      }
      task.notified = true;
    } else if (task.status === "unknown" || live) {
      task.occupancyRetained = true;
      if (!task.seatReleased) task.occupancyRetained = true;
    } else if (!task.seatReleased) {
      // Already terminal and confirmed: safe to release a leftover seat.
      try { task.releaseSeat(); } catch { /* ignore */ }
      task.seatReleased = true;
    }
    task.detach.splice(0).forEach(detach => { try { detach(); } catch { /* ignore */ } });
  }
  cancelPendingRequests(runtime, "runtime disposed");
  runtime.tasks.clear();
  runtime.requests.clear();
  runtime.activeCtx = undefined;
}

/** Reset module state (tests only). Force-releases seats so suites stay isolated. */
export function __resetBackgroundForTests(): void {
  for (const runtime of [...runtimes]) runtime.dispose({ forceReleaseSeats: true });
  boundPis = new WeakMap<object, BackgroundRuntime>();
  approvalTimeoutMs = 120_000;
  shutdownGraceMs = 2000;
}

export function __setBackgroundApprovalTimeoutForTests(ms: number): void {
  approvalTimeoutMs = Math.max(0, Number.isFinite(ms) ? ms : 120_000);
}

export function __setBackgroundShutdownGraceForTests(ms: number): void {
  shutdownGraceMs = Math.max(0, Number.isFinite(ms) ? ms : 2000);
}

function viewOf(task: BackgroundTask): BackgroundTaskView {
  const end = task.endedAt ?? Date.now();
  return {
    id: task.id,
    requestId: task.requestId,
    commandSummary: task.commandSummary,
    scope: sanitizeProgressScope(task.cwd, task.project) ?? t("external", "项目外"),
    seconds: task.seconds,
    startedAt: task.startedAt,
    elapsedMs: Math.max(0, end - task.startedAt),
    status: task.status,
    initiator: task.worker ? "worker" : "main",
    ...(task.workerLabel ? { workerLabel: task.workerLabel } : {}),
    ...(task.exitCode !== undefined ? { exitCode: task.exitCode } : {}),
    ...(task.reason !== undefined ? { reason: task.reason } : {}),
    outputTail: [...task.outputLines],
    outputTruncated: task.outputLineCount > task.outputLines.length,
    outputLineCount: task.outputLineCount,
    occupancyRetained: task.occupancyRetained && !task.seatReleased,
  };
}

/** Live task views owned by the calling session (bounded, sanitized). */
export function listBackgroundTasks(ctx: ExtensionContext | undefined, manager?: BackgroundManagerPort): BackgroundTaskView[] {
  const runtime = resolveRuntime(ctx, { claim: false });
  if (!runtime) return [];
  if (manager && runtime.manager !== manager) return [];
  const identity = identityOf(ctx);
  if (!identity || identity.sessionId !== runtime.sessionId || identity.project !== runtime.project) return [];
  return [...runtime.tasks.values()]
    .filter(task => task.ownerKey === identity.ownerKey && task.sessionId === identity.sessionId)
    .map(viewOf);
}

/** Fetch one owned task view; other sessions' task ids resolve to undefined. */
export function getBackgroundTask(
  ctx: ExtensionContext | undefined,
  manager: BackgroundManagerPort | undefined,
  id: string,
): BackgroundTaskView | undefined {
  const task = ownedTask(ctx, manager, id);
  return task ? viewOf(task) : undefined;
}

function ownedTask(
  ctx: ExtensionContext | undefined,
  manager: BackgroundManagerPort | undefined,
  id: string,
): BackgroundTask | undefined {
  const runtime = resolveRuntime(ctx, { claim: false });
  if (!runtime) return undefined;
  if (manager && runtime.manager !== manager) return undefined;
  const identity = identityOf(ctx);
  if (!identity) return undefined;
  const task = runtime.tasks.get(id);
  if (!task) return undefined;
  if (task.ownerKey !== identity.ownerKey || task.sessionId !== identity.sessionId) return undefined;
  if (task.project !== identity.project) return undefined;
  return task;
}

/** Request termination of an owned task. Never touches another session's task. */
export function stopBackgroundTask(
  ctx: ExtensionContext | undefined,
  manager: BackgroundManagerPort | undefined,
  id: string,
): StopBackgroundResult {
  const runtime = resolveRuntime(ctx, { claim: false });
  const task = ownedTask(ctx, manager, id);
  if (!runtime || !task) return { ok: false, reason: "task not found for this session" };
  if (task.status === "running") {
    requestTaskStop(runtime, task, "stopped by user");
    return { ok: true, status: task.status };
  }
  if (task.status === "stopping") {
    return { ok: true, status: task.status };
  }
  if (task.status === "unknown") {
    return {
      ok: false,
      status: "unknown",
      reason: "stop is unconfirmed; occupancy is retained and no stale PID is killed",
    };
  }
  return { ok: false, status: task.status, reason: `task already ${task.status}` };
}

/** Stop request helper for internal lifecycle paths (owner/parent/revocation). */
export function recheckBackgroundAuthorizations(manager?: BackgroundManagerPort): void {
  for (const runtime of liveRuntimes()) {
    if (manager && runtime.manager !== manager) continue;
    // Pending confirmations are bound to the exact attempt/role generation;
    // if that binding is revoked or replaced before approval, cancel without
    // launching anything.
    for (const record of runtime.requests.values()) {
      if (record.state !== "pending" || !record.cancelApproval) continue;
      if (runtime.sessionId && runtime.sessionId !== record.sessionId) {
        record.cancelApproval("session changed");
        continue;
      }
      if (!record.auth) continue;
      let result;
      try {
        result = runtime.manager.validateBackgroundAuthorization({ ...record.auth, requireActive: true });
      } catch (error) {
        result = { ok: false as const, code: "identity" as const, reason: error instanceof Error ? error.message : String(error) };
      }
      if (!result.ok) {
        record.cancelApproval(`authorization revoked (${result.code}): ${result.reason}`);
      }
    }
    for (const task of runtime.tasks.values()) {
      if (task.status !== "running") continue;
      if (runtime.sessionId && runtime.sessionId !== task.sessionId) {
        requestTaskStop(runtime, task, "session changed");
        continue;
      }
      const result = runtime.manager.validateBackgroundAuthorization({ ...task.auth, requireActive: false });
      if (!result.ok) {
        requestTaskStop(runtime, task, `authorization revoked (${result.code}): ${result.reason}`);
      }
    }
  }
}

/** Bounded, sanitized output summary used by the management UI. */
export function formatBackgroundTaskDetails(view: BackgroundTaskView): string {
  const lines: string[] = [];
  lines.push(`${t("Task", "任务")}: #${view.id}`);
  lines.push(`${t("Status", "状态")}: ${statusLabel(view)}`);
  lines.push(`${t("Command", "命令")}: ${view.commandSummary}`);
  lines.push(`${t("Directory", "目录")}: ${view.scope}`);
  lines.push(`${t("Initiator", "发起者")}: ${view.initiator === "worker" ? `${t("Worker", "子代理")} ${view.workerLabel ?? ""}`.trim() : t("Main session", "主会话")}`);
  lines.push(`${t("Elapsed / budget", "已用 / 时限")}: ${formatElapsed(view.elapsedMs)} / ${view.seconds}s`);
  if (view.exitCode !== undefined) lines.push(`${t("Exit code", "退出码")}: ${view.exitCode === null ? "?" : view.exitCode}`);
  if (view.reason) lines.push(`${t("Reason", "原因")}: ${view.reason}`);
  if (view.occupancyRetained) lines.push(t("Stop was not confirmed; the shared background seat is retained.", "停止未确认；共享后台席位仍被占用。"));
  lines.push("");
  lines.push(t(`Output summary (last ${view.outputTail.length} line(s), bounded):`, `输出摘要（最近 ${view.outputTail.length} 行，有界）：`));
  if (view.outputTail.length === 0) lines.push(t("(no output yet)", "（暂无输出）"));
  else lines.push(...view.outputTail);
  if (view.outputTruncated) lines.push(t("… earlier output omitted", "… 更早输出已省略"));
  return lines.join("\n");
}

function statusLabel(view: BackgroundTaskView): string {
  const base = view.status;
  if (view.status === "error" && view.reason === "timeout") return t("timed out", "已超时");
  if (view.status === "stopped" && view.reason) return `${t("stopped", "已停止")} (${view.reason})`;
  if (view.status === "unknown") return t("unknown (stop not confirmed)", "未知（停止未确认）");
  return base;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** Safe, non-sensitive summary for shared surfaces (notifications, list rows). */
function summarizeCommand(raw: string): string {
  if (typeof raw !== "string") return "command";
  const firstLine = raw.split(/[\r\n]/)[0] ?? "";
  const cleaned = firstLine.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  if (!cleaned) return "command";
  const tokens: string[] = [];
  const re = /"[^"]*"|'[^']*'|[^\s]+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) && tokens.length < 6) {
    tokens.push(match[0].replace(/^["']|["']$/g, ""));
  }
  const base = (value: string) => value.replace(/\\/g, "/").split("/").pop()!.replace(/\.(exe|cmd|bat|ps1)$/i, "").toLowerCase();
  const safeWord = (value: string | undefined, max = 24) => {
    if (!value) return undefined;
    const trimmed = value.trim();
    return /^[A-Za-z0-9_:-]+$/.test(trimmed) && trimmed.length <= max ? trimmed : undefined;
  };
  const exe = base(tokens[0] ?? "");
  if (!/^[a-z0-9._-]{1,32}$/.test(exe)) return "command";
  const pkgManagers = new Set(["npm", "pnpm", "yarn", "bun", "npx"]);
  const actions = new Set(["test", "build", "ci", "install", "start", "lint", "typecheck", "pack", "publish", "check", "clean"]);
  if (pkgManagers.has(exe)) {
    const second = (tokens[1] ?? "").toLowerCase();
    if ((second === "run" || second === "exec" || second === "dlx") && safeWord(tokens[2])) {
      return `${exe} ${second} ${safeWord(tokens[2])}`;
    }
    if (actions.has(second)) return `${exe} ${second}`;
    return exe;
  }
  const runners = new Set(["cargo", "go", "dotnet", "make", "cmake", "ninja", "mvn", "gradle", "gradlew"]);
  if (runners.has(exe)) {
    const second = (tokens[1] ?? "").toLowerCase();
    if (actions.has(second) || ["run", "clippy", "bench", "restore", "clean"].includes(second)) return `${exe} ${second}`;
    return exe;
  }
  if (["node", "python", "python3", "deno", "tsx", "pytest", "vitest", "jest", "tsc"].includes(exe)) {
    const script = tokens[1];
    if (script && !script.startsWith("-")) {
      const scriptBase = script.replace(/\\/g, "/").split("/").pop();
      if (scriptBase && /^[A-Za-z0-9._-]{1,32}$/.test(scriptBase)) return `${exe} ${scriptBase}`;
    }
    return exe;
  }
  // Shell wrappers and unknown executables never expose inline commands/args.
  return exe;
}

function sanitizePrivateText(raw: string, max = 500): string {
  const cleaned = raw.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

function sanitizeLine(raw: string): string {
  const cleaned = raw
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trimEnd();
  const trimmed = cleaned.trimStart();
  if (!trimmed) return "";
  return trimmed.length > MAX_LINE_CHARS ? `${trimmed.slice(0, MAX_LINE_CHARS)}…` : trimmed;
}

function pushLine(task: BackgroundTask, line: string): void {
  const clean = sanitizeLine(line.replace(/\r$/, ""));
  if (!clean) return;
  task.outputLineCount++;
  task.outputLines.push(clean);
  if (task.outputLines.length > MAX_TAIL_LINES) task.outputLines.splice(0, task.outputLines.length - MAX_TAIL_LINES);
}

function handleOutputChunk(task: BackgroundTask, chunk: unknown): void {
  if (typeof chunk !== "string" || chunk.length === 0) return;
  try { task.progressHandle?.output(); } catch { /* ignore */ }
  const text = chunk.length > MAX_CHUNK_CHARS ? chunk.slice(chunk.length - MAX_CHUNK_CHARS) : chunk;
  task.outputPartial += text;
  if (task.outputPartial.length > MAX_PARTIAL_CHARS) {
    task.outputPartial = task.outputPartial.slice(task.outputPartial.length - MAX_PARTIAL_CHARS);
  }
  let index: number;
  while ((index = task.outputPartial.indexOf("\n")) >= 0) {
    const line = task.outputPartial.slice(0, index);
    task.outputPartial = task.outputPartial.slice(index + 1);
    pushLine(task, line);
  }
}

function flushOutput(task: BackgroundTask): void {
  if (task.outputPartial) {
    pushLine(task, task.outputPartial);
    task.outputPartial = "";
  }
}

function approvalDetail(
  req: { command: string; cwd: string; seconds: number; callId: string },
  requester: BackgroundRequesterSnapshot,
): string {
  const initiator = requester.worker
    ? `${sanitizePrivateText(requester.workerType ?? "worker", 60)} (${sanitizePrivateText(requester.worker, 120)})`
    : "Main session";
  return [
    `Command: ${sanitizePrivateText(req.command, 4000)}`,
    `Directory: ${sanitizePrivateText(req.cwd, 500)}`,
    `Initiator: ${initiator}`,
    `Call: ${sanitizePrivateText(req.callId, 120)}`,
    `Budget: ${req.seconds}s (background tasks keep their budget)`,
    "",
    t(
      "Approving starts this exact command once in the background. It occupies one shared background slot and can be stopped from /agents → Runs → Background commands.",
      "同意后该命令将在后台启动一次，占用一个共享后台席位；可在 /agents → 运行管理 → 后台命令 中停止。",
    ),
  ].join("\n");
}

function authorizationFromRequester(
  ctx: ExtensionContext,
  worker: string | undefined,
  requester: BackgroundRequesterSnapshot,
): BackgroundAuthorizationInput {
  return {
    ctx,
    sessionId: requester.sessionId,
    project: requester.project,
    ...(worker ? { worker } : {}),
    ...(requester.workerType ? { workerType: requester.workerType } : {}),
    ...(requester.workerAttempt ? { workerAttempt: requester.workerAttempt } : {}),
    ...(requester.ancestorAttempts ? { ancestorAttempts: [...requester.ancestorAttempts] } : {}),
    ...(requester.roleEpoch !== undefined ? { roleEpoch: requester.roleEpoch } : {}),
    ancestors: [...requester.ancestors],
    ...(requester.roleFingerprint ? { roleFingerprint: requester.roleFingerprint } : {}),
    ...(requester.authDigest ? { authDigest: requester.authDigest } : {}),
  };
}

/**
 * Confirmation with an independent timeout and cancellation race: a
 * missing/unresponsive RPC UI resolves as "not approved" at the deadline, and
 * a late approval after timeout/cancel is ignored even if the UI ignores the
 * abort signal.
 */
async function confirmWithDeadline(
  ctx: ExtensionContext,
  req: BackgroundRequestContext,
  detail: string,
  cancelSignal?: AbortSignal,
): Promise<{ approved: boolean; timedOut: boolean; cancelled: boolean }> {
  if (!ctx || !ctx.hasUI || typeof ctx.ui?.confirm !== "function") {
    return { approved: false, timedOut: false, cancelled: false };
  }
  const isCancelled = () => Boolean(req.signal?.aborted || req.ownerSignal?.aborted || cancelSignal?.aborted);
  if (isCancelled()) return { approved: false, timedOut: false, cancelled: true };
  const dialog = new AbortController();
  return await new Promise(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
      req.ownerSignal?.removeEventListener("abort", onAbort);
      cancelSignal?.removeEventListener("abort", onAbort);
    };
    const finish = (result: { approved: boolean; timedOut: boolean; cancelled: boolean }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onAbort = () => {
      try { dialog.abort(); } catch { /* ignore */ }
      finish({ approved: false, timedOut: false, cancelled: true });
    };
    timer = setTimeout(() => {
      try { dialog.abort(); } catch { /* ignore */ }
      finish({ approved: false, timedOut: true, cancelled: isCancelled() });
    }, approvalTimeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    req.ownerSignal?.addEventListener("abort", onAbort, { once: true });
    cancelSignal?.addEventListener("abort", onAbort, { once: true });
    if (isCancelled()) {
      onAbort();
      return;
    }
    let pending: Promise<boolean>;
    try {
      pending = Promise.resolve(ctx.ui.confirm(
        t("Run build/test in background?", "在后台运行构建/测试？"),
        detail,
        { signal: dialog.signal },
      ));
    } catch {
      finish({ approved: false, timedOut: false, cancelled: isCancelled() });
      return;
    }
    // Late answers after timeout/cancel are ignored and never start anything.
    pending.then(value => {
      if (settled) return;
      if (isCancelled()) {
        try { dialog.abort(); } catch { /* ignore */ }
        finish({ approved: false, timedOut: false, cancelled: true });
        return;
      }
      finish({ approved: value === true, timedOut: false, cancelled: false });
    }, () => {
      finish({ approved: false, timedOut: false, cancelled: isCancelled() });
    });
  });
}

function notifyOnce(runtime: BackgroundRuntime, task: BackgroundTask): void {
  if (task.notified) return;
  task.notified = true;
  const view = viewOf(task);
  if (runtime.notify) {
    try { runtime.notify(task.id, view); } catch { /* notification must not throw */ }
    return;
  }
  // Only notify the currently active session context; never leak a task's
  // completion into another session after a switch. Before session_start (or
  // in focused tests) fall back to the requesting context.
  const candidates = runtime.activeCtx ? [runtime.activeCtx] : [task.ctx];
  for (const ctx of candidates) {
    try {
      if (sessionIdOf(ctx) !== task.sessionId) continue;
      if (canonicalProject(ctx) !== task.project) continue;
      const notify = ctx.ui?.notify;
      if (typeof notify !== "function") continue;
      const kind = task.status === "unknown" || task.status === "error" ? "warning" : "info";
      notify.call(ctx.ui, completionMessage(view), kind);
      return;
    } catch {
      // UI may be disconnected; at-most-once means we do not retry later.
      return;
    }
  }
}

function completionMessage(view: BackgroundTaskView): string {
  const parts = [
    t(`Background task #${view.id} finished`, `后台任务 #${view.id} 已结束`),
    `(${statusLabel(view)}, ${formatElapsed(view.elapsedMs)} / ${view.seconds}s`,
  ];
  if (view.exitCode !== undefined) parts.push(`, exit ${view.exitCode === null ? "?" : view.exitCode}`);
  parts.push(").");
  // Shared completion notices carry only safe status/identity, never raw
  // command arguments, environment or output content.
  return `${parts.join("")} ${t("View via /agents → Runs → Background commands.", "可在 /agents → 运行管理 → 后台命令 查看。")}`;
}

async function settle(
  runtime: BackgroundRuntime,
  task: BackgroundTask,
  handle: BackgroundLaunchHandle,
  progressHandle: { stop: () => void },
): Promise<void> {
  let outcome: { exitCode: number | null; reason?: string; unknown?: boolean } | undefined;
  let thrown: unknown;
  try {
    outcome = await handle.done;
  } catch (error) {
    thrown = error;
  }
  try {
    if (thrown !== undefined) {
      // Lost contact with the executor: never claim stopped.
      task.status = "unknown";
      task.reason = `executor lost contact: ${thrown instanceof Error ? thrown.message : String(thrown)}`;
      task.occupancyRetained = true;
    } else if (!outcome || typeof outcome !== "object") {
      task.status = "unknown";
      task.reason = "executor returned no outcome";
      task.occupancyRetained = true;
    } else {
      task.exitCode = outcome.exitCode;
      const timedOut = task.timedOut || outcome.reason === "timeout";
      if (outcome.unknown === true) {
        task.status = "unknown";
        task.reason = timedOut
          ? "timeout; stop not confirmed"
          : (task.stopReason ?? outcome.reason ?? "stop not confirmed");
        task.occupancyRetained = true;
      } else {
        task.occupancyRetained = false;
        if (timedOut) {
          task.status = "error";
          task.reason = "timeout";
        } else if (task.stopReason) {
          task.status = "stopped";
          task.reason = task.stopReason;
        } else if (outcome.reason === "cancelled") {
          task.status = "stopped";
          task.reason = "cancelled";
        } else if (outcome.reason === "failed") {
          task.status = "error";
          task.reason = "failed";
        } else if (outcome.reason) {
          task.status = "stopped";
          task.reason = outcome.reason;
        } else if (outcome.exitCode === 0) {
          task.status = "completed";
          task.reason = undefined;
        } else {
          task.status = "error";
          task.reason = undefined;
        }
        if (!task.seatReleased) {
          try { task.releaseSeat(); } catch { /* ignore */ }
          task.seatReleased = true;
        }
      }
    }
  } finally {
    task.endedAt = Date.now();
    flushOutput(task);
    clearTaskTimer(task);
    try { progressHandle.stop(); } catch { /* ignore */ }
    if (task.occupancyRetained) {
      // Unknown stop: retain the shared seat until verified or runtime teardown.
      if (runtime.disposed && !task.seatReleased) task.occupancyRetained = true;
    }
    const record = runtime.requests.get(task.requestId);
    if (record && record.taskId === task.id) record.state = "terminal";
    notifyOnce(runtime, task);
  }
}

function makeTaskId(runtime: BackgroundRuntime, callId: string): string {
  const safe = callId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 16) || "call";
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = `bg-${safe}-${randomUUID().slice(0, 8)}`;
    if (!runtime.tasks.has(id)) return id;
  }
  return `bg-${randomUUID()}`;
}

/**
 * Request a background build/test. The current user must approve the exact
 * command in this moment; one approval starts exactly one task (spec
 * 5.1/5.2). Throws when approval is missing, stale, capacity is exhausted, a
 * conflict exists or the executor fails to produce a real launch receipt.
 */
export async function requestBackground(ctx: ExtensionContext, req: BackgroundRequestContext): Promise<string> {
  if (!ctx || typeof ctx !== "object") throw new Error("Background commands are unavailable: missing extension context");
  const identity = identityOf(ctx);
  if (!identity) throw new Error("Background commands are unavailable: session or project identity is missing");
  const runtime = resolveRuntime(ctx, { claim: true });
  if (!runtime) throw new Error("Background commands are unavailable: runtime is not bound to this session");
  const manager = runtime.manager;

  if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") {
    throw new Error("Background execution requires interactive confirmation; no confirmation UI is available");
  }
  if (req.signal?.aborted || req.ownerSignal?.aborted) throw new Error("Call was cancelled before approval");
  if (typeof req.command !== "string" || !req.command.trim()) throw new Error("Background command is empty");
  if (typeof req.cwd !== "string" || !req.cwd.trim()) throw new Error("Background cwd is unavailable");
  if (typeof req.seconds !== "number" || !Number.isFinite(req.seconds) || req.seconds <= 0) {
    throw new Error("Background budget must be a positive number of seconds");
  }
  if (typeof req.launch !== "function") throw new Error("Background executor is unavailable");
  const callId = typeof req.id === "string" && req.id.trim() ? req.id.trim() : randomUUID();
  const worker = typeof req.worker === "string" && req.worker.trim() ? req.worker.trim() : undefined;
  let cwdCanonical: string;
  try {
    cwdCanonical = canonicalClaimPath(req.cwd);
  } catch (error) {
    throw new Error(`Background cwd is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
  const command = req.command;
  const cwd = req.cwd;
  const seconds = req.seconds;
  const envPrint = envDigest(req.env);
  const digest = requestDigest({
    ownerKey: identity.ownerKey,
    ...(worker ? { worker } : {}),
    command,
    cwdCanonical,
    seconds,
    env: envPrint,
  });

  // Duplicate/replay handling happens synchronously before any await. A live
  // duplicate is returned only if the exact approved attempt/role binding is
  // still valid; a resumed/replaced worker ID or revoked-and-restored role
  // must never revive the old approval or task.
  const existing = runtime.requests.get(callId);
  if (existing) {
    if (existing.ownerKey === identity.ownerKey && existing.worker === worker && existing.digest === digest) {
      if (existing.state === "live" || existing.state === "launching") {
        const task = runtime.tasks.get(existing.taskId);
        if (task && (task.status === "running" || task.status === "stopping")) {
          let check;
          try {
            check = manager.validateBackgroundAuthorization({ ...task.auth, requireActive: false });
          } catch (error) {
            check = { ok: false as const, code: "identity" as const, reason: error instanceof Error ? error.message : String(error) };
          }
          if (!check.ok) {
            if (task.status === "running") {
              requestTaskStop(runtime, task, `authorization revoked (${check.code}): ${check.reason}`);
            }
            throw new Error(`Background request ${callId} is no longer valid for the current worker attempt; replay rejected`);
          }
          return task.id;
        }
        if (existing.state === "launching") {
          throw new Error(`Background request ${callId} is already starting; duplicate start rejected`);
        }
      }
      if (existing.state === "pending" && existing.auth) {
        let check;
        try {
          check = manager.validateBackgroundAuthorization({ ...existing.auth, requireActive: true });
        } catch (error) {
          check = { ok: false as const, code: "identity" as const, reason: error instanceof Error ? error.message : String(error) };
        }
        if (!check.ok) {
          existing.cancelApproval?.(`authorization revoked (${check.code}): ${check.reason}`);
        }
      }
      throw new Error(`Background request ${callId} was already used; it will not start again`);
    }
    // Cross-session, cross-role, payload or environment replay: never launch.
    throw new Error("Background request id was already used by another call; replay rejected");
  }
  const approvalAbort = new AbortController();
  let record!: BackgroundRequestRecord;
  const cancelApproval = (reason: string): void => {
    if (!record || record.state !== "pending") return;
    record.rejectionReason = reason;
    record.state = "rejected";
    try { approvalAbort.abort(); } catch { /* ignore */ }
  };
  record = {
    taskId: "",
    ownerKey: identity.ownerKey,
    ...(worker ? { worker } : {}),
    digest,
    state: "pending",
    sessionId: identity.sessionId,
    project: identity.project,
    cancelApproval,
  };
  runtime.requests.set(callId, record);

  try {
    // Admission pass 1: identity/role/Bash permission, capacity, foreground
    // uncertainty and live claims — all before any user interaction.
    const admission = manager.admitBackgroundCommand({
      ctx,
      ...(worker ? { worker } : {}),
      cwd,
      requestId: callId,
    });
    if (!admission.ok) throw new Error(`Background denied (${admission.code}): ${admission.reason}`);
    const requester = admission.requester;
    admission.release();
    const authSnapshot = authorizationFromRequester(ctx, worker, requester);
    record.auth = authSnapshot;

    // Owner cancellation/resume while the confirmation is open cancels the
    // pending approval instead of letting a later click start anything.
    let detachPendingOwner: (() => void) | undefined;
    if (worker) {
      try {
        detachPendingOwner = manager.onOwnerStopped((ownerId, reason) => {
          if (record.state !== "pending") return;
          if (ownerId === worker || requester.ancestors.includes(ownerId)) {
            cancelApproval(`parent cancelled (${reason})`);
          }
        });
      } catch { /* listener is best-effort */ }
    }

    const askedAt = Date.now();
    let confirmation: { approved: boolean; timedOut: boolean; cancelled: boolean };
    try {
      confirmation = await confirmWithDeadline(
        ctx,
        req,
        approvalDetail({ command, cwd, seconds, callId }, requester),
        approvalAbort.signal,
      );
    } finally {
      try { detachPendingOwner?.(); } catch { /* ignore */ }
    }
    if (record.rejectionReason) {
      throw new Error(`Background execution was not started: ${record.rejectionReason}`);
    }
    if (!confirmation.approved || confirmation.timedOut || confirmation.cancelled || req.signal?.aborted || req.ownerSignal?.aborted) {
      record.state = "rejected";
      const why = confirmation.timedOut
        ? "confirmation expired"
        : confirmation.cancelled || req.signal?.aborted || req.ownerSignal?.aborted
          ? "call was cancelled"
          : "user rejected";
      throw new Error(`Background execution was not started: ${why}`);
    }
    if (Date.now() - askedAt > approvalTimeoutMs) {
      record.state = "rejected";
      throw new Error("Background execution was not started: approval expired");
    }

    // Admission pass 2 (atomic revalidation after approval): everything bound
    // to the approval must still match, then start exactly once.
    if (req.signal?.aborted || req.ownerSignal?.aborted) {
      record.state = "rejected";
      throw new Error("Background execution was not started: call was cancelled");
    }
    if (req.command !== command || req.cwd !== cwd || req.seconds !== seconds) {
      record.state = "rejected";
      throw new Error("Background execution was not started: request changed after approval");
    }
    if (envDigest(req.env) !== envPrint) {
      record.state = "rejected";
      throw new Error("Background execution was not started: environment changed after approval");
    }
    let cwdCanonicalNow: string;
    try {
      cwdCanonicalNow = canonicalClaimPath(req.cwd);
    } catch {
      record.state = "rejected";
      throw new Error("Background execution was not started: directory changed after approval");
    }
    if (cwdCanonicalNow !== cwdCanonical) {
      record.state = "rejected";
      throw new Error("Background execution was not started: directory changed after approval");
    }
    const liveIdentity = identityOf(ctx);
    if (!liveIdentity || liveIdentity.ownerKey !== identity.ownerKey) {
      record.state = "rejected";
      throw new Error("Background execution was not started: owning session or project changed");
    }
    const auth = manager.validateBackgroundAuthorization({ ...authSnapshot, requireActive: true });
    if (!auth.ok) {
      record.state = "rejected";
      throw new Error(`Background approval is no longer valid (${auth.code}): ${auth.reason}`);
    }
    const seat = manager.admitBackgroundCommand({
      ctx,
      ...(worker ? { worker } : {}),
      cwd,
      requestId: callId,
    });
    if (!seat.ok) {
      record.state = "rejected";
      throw new Error(`Background denied after approval (${seat.code}): ${seat.reason}`);
    }
    const taskRequester = seat.requester;
    const authInput = authorizationFromRequester(ctx, worker, taskRequester);
    const taskAuth = manager.validateBackgroundAuthorization({ ...authInput, requireActive: true });
    if (!taskAuth.ok) {
      try { seat.release(); } catch { /* ignore */ }
      record.state = "rejected";
      throw new Error(`Background approval is no longer valid (${taskAuth.code}): ${taskAuth.reason}`);
    }

    const taskId = makeTaskId(runtime, callId);
    record.taskId = taskId;
    record.state = "launching";
    const workerLabel = worker ? sanitizeProgressWorker(worker) : undefined;
    const task: BackgroundTask = {
      id: taskId,
      requestId: callId,
      command,
      commandSummary: summarizeCommand(command),
      cwd,
      cwdCanonical,
      project: taskRequester.project,
      seconds,
      startedAt: Date.now(),
      status: "running",
      ownerKey: identity.ownerKey,
      sessionId: identity.sessionId,
      ...(worker ? { worker } : {}),
      ...(workerLabel ? { workerLabel } : {}),
      ancestors: [...taskRequester.ancestors],
      auth: authInput,
      ctx,
      stop: new AbortController(),
      releaseSeat: seat.release,
      seatReleased: false,
      occupancyRetained: false,
      outputLines: [],
      outputPartial: "",
      outputLineCount: 0,
      timedOut: false,
      notified: false,
      detach: [],
    };

    const progressHandle = startProgress(ctx, {
      id: callId,
      kind: "build",
      seconds,
      ...(workerLabel ? { worker: workerLabel } : {}),
      scope: sanitizeProgressScope(cwd, ctx.cwd),
      background: true,
    });
    task.progressHandle = progressHandle;

    try {
      const timer = setTimeout(() => {
        task.timedOut = true;
        if (task.status === "running") requestTaskStop(runtime, task, "timeout", { clearTimer: false });
      }, Math.max(0, seconds * 1000));
      (timer as unknown as { unref?: () => void }).unref?.();
      task.timeoutTimer = timer;
    } catch { /* timer is best-effort */ }

    // Owner/parent cancellation is observed even while the executor is spawning.
    try {
      const detachOwner = manager.onOwnerStopped((ownerId, reason) => {
        if (!worker) return;
        if (ownerId === worker || task.ancestors.includes(ownerId)) {
          requestTaskStop(runtime, task, `parent cancelled (${reason})`);
        }
      });
      task.detach.push(detachOwner);
    } catch { /* listener is best-effort */ }
    if (req.ownerSignal) {
      const onOwnerAbort = () => requestTaskStop(runtime, task, "parent cancelled");
      if (req.ownerSignal.aborted) onOwnerAbort();
      else {
        req.ownerSignal.addEventListener("abort", onOwnerAbort, { once: true });
        task.detach.push(() => req.ownerSignal!.removeEventListener("abort", onOwnerAbort));
      }
    }

    try {
      const handle = await req.launch(task.stop.signal, chunk => handleOutputChunk(task, chunk));
      if (!handle || typeof handle.done?.then !== "function") {
        throw new Error("Executor did not return a real launch receipt");
      }
      // The exact attempt/role binding is rechecked once the real launch
      // receipt arrives; revocation during spawning stops the process rather
      // than leaving an unauthorized task running.
      let postLaunch: { ok: boolean; code?: string; reason?: string };
      try {
        postLaunch = manager.validateBackgroundAuthorization({ ...task.auth, requireActive: false });
      } catch (error) {
        postLaunch = { ok: false, code: "identity", reason: error instanceof Error ? error.message : String(error) };
      }
      if (!postLaunch.ok) {
        requestTaskStop(runtime, task, `authorization revoked (${postLaunch.code}): ${postLaunch.reason}`);
      }
      // The process really started: expose the real task id and return
      // immediately (never wait for completion here).
      runtime.tasks.set(task.id, task);
      task.done = settle(runtime, task, handle, progressHandle).finally(() => {
        task.detach.splice(0).forEach(detach => { try { detach(); } catch { /* ignore */ } });
      });
      record.state = "live";
      return task.id;
    } catch (error) {
      // Launch failed before a real start: release the seat unless a
      // foreground shell in the workspace is still unconfirmed.
      clearTaskTimer(task);
      task.detach.splice(0).forEach(detach => { try { detach(); } catch { /* ignore */ } });
      try { progressHandle.stop(); } catch { /* ignore */ }
      let unconfirmed = false;
      try { unconfirmed = hasUnconfirmedShell(cwd); } catch { unconfirmed = true; }
      if (unconfirmed) {
        task.status = "unknown";
        task.endedAt = Date.now();
        task.reason = "launch failed with unconfirmed foreground shell state";
        task.occupancyRetained = true;
        task.notified = true; // no launch receipt was returned; do not notify a ghost completion
        runtime.tasks.set(task.id, task);
        record.state = "terminal";
      } else {
        if (!task.seatReleased) {
          try { task.releaseSeat(); } catch { /* ignore */ }
          task.seatReleased = true;
        }
        record.state = "rejected";
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  } catch (error) {
    if (record.state === "pending" || record.state === "launching") record.state = "rejected";
    throw error;
  }
}

/** Await every live task's settlement (bounded by callers). */
export function backgroundCompletions(manager?: BackgroundManagerPort): Promise<unknown>[] {
  const targets = runtimesForManager(manager);
  return targets.flatMap(runtime => [...runtime.tasks.values()].map(task => task.done).filter((done): done is Promise<void> => Boolean(done)));
}

async function waitBounded(pending: Promise<unknown>[], ms: number): Promise<boolean> {
  if (pending.length === 0) return true;
  let cleanupTimer: (() => void) | undefined;
  try {
    const timeout = new Promise<false>(resolve => {
      const handle = setTimeout(() => resolve(false), ms);
      (handle as unknown as { unref?: () => void }).unref?.();
      cleanupTimer = () => clearTimeout(handle);
    });
    return await Promise.race([
      Promise.allSettled(pending).then(results => results.every(result => result.status === "fulfilled")),
      timeout,
    ]);
  } finally {
    cleanupTimer?.();
  }
}

async function shutdownRuntime(runtime: BackgroundRuntime, reason: string): Promise<void> {
  if (runtime.disposed) return;
  if (runtime.shuttingDown) return await runtime.shuttingDown;
  runtime.shuttingDown = (async () => {
    stopAllRuntimeTasks(runtime, reason);
    const pending = [...runtime.tasks.values()].map(task => task.done).filter((done): done is Promise<void> => Boolean(done));
    const settled = await waitBounded(pending, shutdownGraceMs);
    if (!settled) {
      for (const task of runtime.tasks.values()) {
        if (task.status === "running" || task.status === "stopping") {
          task.status = "unknown";
          task.endedAt ??= Date.now();
          task.reason ??= `shutdown did not confirm stop (${reason})`;
          task.occupancyRetained = true;
          clearTaskTimer(task);
          try { task.progressHandle?.stop(); } catch { /* ignore */ }
          notifyOnce(runtime, task);
        }
      }
    }
    // Dispose conservatively: settled tasks already released; unknown stops
    // retain their shared seats in the manager.
    runtime.dispose({ forceReleaseSeats: false });
  })();
  await runtime.shuttingDown;
}

/** Terminate and verify all tasks of the bound runtime on session shutdown. */
export async function shutdownBackground(manager: BackgroundManagerPort | undefined, reason: string): Promise<void> {
  for (const runtime of runtimesForManager(manager)) {
    await shutdownRuntime(runtime, reason);
  }
}
