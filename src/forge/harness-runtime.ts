/**
 * Shared harness lifecycle core.
 *
 * Main sessions and Workers use the same core hooks and attempt lifetime
 * rules without sharing mutable session state. The core deliberately does not
 * import the main controller, UI, scheduler or tool registry: callers wire the
 * protections they own and pass the final report before dispatch.
 *
 * Binding identity is (runtime instance, attempt object, generation). A hook
 * registered for an attempt stays bound to that exact attempt: after the same
 * key is reopened (supersession/resume) the old callback cannot act on the
 * new attempt. Late sessions are explicitly disposed instead of being adopted
 * by a dead attempt; a bare `session.dispose()` does not emit
 * `session_shutdown`, so the core never relies on that event for cleanup.
 */
import diagnostics from "node:diagnostics_channel";
import type {
  ExtensionAPI,
  InlineExtension,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionBeforeCompactResult,
} from "@earendil-works/pi-coding-agent";
import { ForgeRuntime } from "./runtime.js";

export const HARNESS_CORE_EXTENSION_NAME = "forge-harness-core";
export const HARNESS_CORE_EXTENSION_PATH = `<inline:${HARNESS_CORE_EXTENSION_NAME}>`;
export const HARNESS_DIAGNOSTICS_CHANNEL = "pi-forge:runtime";
export const HARNESS_COMPACTION_HOOK = "session_before_compact";

const runtimeDiagnostics = diagnostics.channel(HARNESS_DIAGNOSTICS_CHANNEL);

export type HarnessSurface = "main" | "worker";

export interface HarnessRuntimeDiagnostic {
  surface: HarnessSurface;
  hook: typeof HARNESS_COMPACTION_HOOK;
}

export interface HarnessProtectionCheck {
  name: string;
  ok: boolean;
  reason?: string;
}

export interface HarnessProtectionReport {
  ok: boolean;
  checks: HarnessProtectionCheck[];
  failures: HarnessProtectionCheck[];
}

export type HarnessRuntimeErrorCode =
  | "disabled"
  | "released"
  | "stale"
  | "protection_missing"
  | "invalid_session"
  | "session_conflict";

export class HarnessRuntimeError extends Error {
  constructor(
    message: string,
    public readonly code: HarnessRuntimeErrorCode,
  ) {
    super(message);
    this.name = "HarnessRuntimeError";
  }
}

/** Build a normalized, fail-closed protection report. */
export function verifyHarnessProtections(
  checks: readonly HarnessProtectionCheck[],
): HarnessProtectionReport {
  const normalized = checks.map((check) => ({
    name: check.name,
    ok: check.ok === true && Boolean(check.name),
    ...(check.reason ? { reason: check.reason } : {}),
  }));
  const failures = normalized.filter((check) => !check.ok);
  return { ok: failures.length === 0, checks: normalized, failures };
}

export function assertHarnessProtections(
  report: HarnessProtectionReport,
  subject = "Forge harness",
): void {
  if (report.ok) return;
  const detail = report.failures
    .map((check) => check.reason ? `${check.name}: ${check.reason}` : check.name)
    .join("; ");
  throw new HarnessRuntimeError(
    `${subject} protection missing: ${detail || "unknown protection"}`,
    "protection_missing",
  );
}

/**
 * Read-only effective view of the runtime facts that govern an attempt.
 * The wiring layer fills this from its real sources (role resolution,
 * permission intersection, settings, model selection, session branch,
 * quotas, cancellation). The core only holds and exposes it — no parallel
 * semantics are invented here.
 */
export interface HarnessEffectiveView {
  /** Effective role name (e.g. "explore", "coder", "main"). */
  role: string;
  /** Final permitted tool names actually injected into the session. */
  permissions: readonly string[];
  /** Effective settings snapshot relevant to governance (read-only copy). */
  settings: Readonly<Record<string, string | number | boolean>>;
  /** Effective model reference (`provider/id`) selected for this attempt. */
  modelRef?: string;
  /** Session id this attempt is bound to (when known). */
  sessionId?: string;
  /** Short summary of the session branch (entry count) at attempt start. */
  sessionBranchSummary?: string;
  /** Remaining budget in the same unit the caller enforces (ms or tokens). */
  remainingBudget(): number | undefined;
  /** Whether the caller's cancellation signal has fired. */
  canceled(): boolean;
}

interface CompactionHooks {
  attach?: (pi: ExtensionAPI) => void;
  onCompaction?: (event: SessionBeforeCompactEvent, ctx: unknown, attempt: HarnessAttempt) => void;
  summarize?: (event: SessionBeforeCompactEvent, ctx: ExtensionContext, attempt: HarnessAttempt) => Promise<SessionBeforeCompactResult | undefined>;
}

export interface HarnessAttemptInit {
  /** Stable key used for same-ID supersession/resume (e.g. agent id or "main"). */
  key: string;
  /** Owner cancellation signal; combined with the core attempt signal. */
  signal?: AbortSignal;
  /** Absolute deadline on the `performance.now()` clock. */
  deadline?: number;
  /** Disposes a session that arrives after this attempt became stale. */
  disposeSession?: (session: unknown) => void;
  /** Read-only effective view filled by the wiring layer. */
  effective?: HarnessEffectiveView;
}

export interface HarnessSessionBinding {
  ok: boolean;
  sessionId?: string;
  disposed?: boolean;
  reason?: "stale" | "released" | "session_conflict";
}

export interface HarnessAttempt {
  readonly runtimeId: number;
  readonly key: string;
  readonly generation: number;
  readonly surface: HarnessSurface;
  readonly state: "active" | "released";
  /** Combined owner + core signal; aborted when the attempt is released. */
  readonly signal: AbortSignal;
  readonly deadline?: number;
  /** Read-only effective view for downstream consumers. */
  readonly effective: HarnessEffectiveView | undefined;
  readonly sessionId?: string;
  readonly session?: unknown;
  readonly compactionCount: number;
  readonly releaseReason?: string;
  isCurrent(): boolean;
  remainingMs(): number | undefined;
  /** Update the effective view / session id / deadline while still current. */
  update(update: {
    deadline?: number;
    sessionId?: string;
    effective?: HarnessEffectiveView;
  }): boolean;
}

function disposeLateSession(
  attemptDispose: ((session: unknown) => void) | undefined,
  session: unknown,
): boolean {
  try {
    if (attemptDispose) {
      attemptDispose(session);
    } else if (session && typeof (session as { dispose?: unknown }).dispose === "function") {
      (session as { dispose: () => unknown }).dispose();
    }
    return true;
  } catch {
    // Disposal must not turn a stale late arrival into new runtime work.
    return false;
  }
}

class HarnessAttemptImpl implements HarnessAttempt {
  readonly runtimeId: number;
  readonly key: string;
  readonly generation: number;
  readonly surface: HarnessSurface;

  private _state: "active" | "released" = "active";
  private _releaseReason?: string;
  private readonly controller = new AbortController();
  private ownerSignal?: AbortSignal;
  private _signal: AbortSignal;
  private _deadline?: number;
  private _effective?: HarnessEffectiveView;
  private _sessionId?: string;
  private _session?: unknown;
  private _compactionCount = 0;
  private readonly disposeSessionFn?: (session: unknown) => void;

  constructor(
    private readonly runtime: HarnessRuntime,
    init: HarnessAttemptInit,
    generation: number,
  ) {
    this.runtimeId = runtime.id;
    this.key = init.key;
    this.generation = generation;
    this.surface = runtime.surface;
    this.disposeSessionFn = init.disposeSession;
    this.ownerSignal = init.signal;
    this._signal = init.signal
      ? AbortSignal.any([init.signal, this.controller.signal])
      : this.controller.signal;
    this._deadline = init.deadline;
    this._effective = init.effective;
    this._sessionId = init.effective?.sessionId;
  }

  get state(): "active" | "released" {
    return this._state;
  }

  get signal(): AbortSignal {
    return this._signal;
  }

  get deadline(): number | undefined {
    return this._deadline;
  }

  get effective(): HarnessEffectiveView | undefined {
    return this._effective;
  }

  get sessionId(): string | undefined {
    return this._sessionId;
  }

  get session(): unknown {
    return this._session;
  }

  get compactionCount(): number {
    return this._compactionCount;
  }

  get releaseReason(): string | undefined {
    return this._releaseReason;
  }

  isCurrent(): boolean {
    return this._state === "active" && this.runtime.isCurrentAttempt(this);
  }

  remainingMs(): number | undefined {
    if (this._deadline === undefined) return undefined;
    return this._deadline - performance.now();
  }

  update(update: {
    deadline?: number;
    sessionId?: string;
    effective?: HarnessEffectiveView;
  }): boolean {
    if (!this.isCurrent()) return false;
    if ("deadline" in update) this._deadline = update.deadline;
    if ("effective" in update) this._effective = update.effective;
    if ("sessionId" in update && update.sessionId !== this._sessionId) {
      this._sessionId = update.sessionId;
    }
    return true;
  }

  /** Internal: bind a session after currentness has been checked. */
  _attachSession(session: unknown, sessionId?: string): void {
    this._session = session;
    if (sessionId !== undefined) this._sessionId = sessionId;
  }

  /** Internal: called only by the runtime-owned compaction handler. */
  _recordCompaction(): void {
    this._compactionCount++;
  }

  _disposeSession(session: unknown): boolean {
    return disposeLateSession(this.disposeSessionFn, session);
  }

  /** Internal: mark released and abort the core-owned signal branch. */
  _release(reason: string): void {
    if (this._state === "released") return;
    this._state = "released";
    this._releaseReason = reason;
    try { this.controller.abort(new HarnessRuntimeError(reason, "released")); } catch { /* already aborted */ }
  }
}

export interface HarnessRuntimeMetrics {
  runtimeId: number;
  surface: HarnessSurface;
  state: "active" | "released";
  activeAttempts: number;
  compactionHooks: number;
}

interface BoundHookEntry {
  unsub: () => void;
}

const boundHookEntries = new WeakMap<object, Map<HarnessRuntime, Map<string, BoundHookEntry>>>();

export class HarnessRuntime {
  private static nextId = 1;

  readonly id = HarnessRuntime.nextId++;
  readonly surface: HarnessSurface;

  private _state: "active" | "released" = "active";
  private generationSeq = 0;
  private compactionHooks = 0;
  private readonly attemptsByKey = new Map<string, HarnessAttemptImpl>();
  private readonly hookOwners = new Map<string, object>();
  private readonly hookUnsubscribers = new Set<() => void>();

  constructor(options: { surface: HarnessSurface }) {
    if (!ForgeRuntime.enabled()) {
      throw new HarnessRuntimeError(
        "Forge is disabled (PI_FORGE_ENABLED=0); no harness core instance was created",
        "disabled",
      );
    }
    this.surface = options.surface;
  }

  isActive(): boolean {
    return this._state === "active";
  }

  isCurrentAttempt(attempt: HarnessAttemptImpl): boolean {
    if (this._state !== "active") return false;
    if (attempt.state !== "active") return false;
    return this.attemptsByKey.get(attempt.key) === attempt;
  }

  currentAttempt(key: string): HarnessAttempt | undefined {
    if (this._state !== "active") return undefined;
    const attempt = this.attemptsByKey.get(key);
    return attempt && attempt.isCurrent() ? attempt : undefined;
  }

  attempts(): HarnessAttempt[] {
    return [...this.attemptsByKey.values()].filter((attempt) => attempt.isCurrent());
  }

  metrics(): HarnessRuntimeMetrics {
    return {
      runtimeId: this.id,
      surface: this.surface,
      state: this._state,
      activeAttempts: this.attempts().length,
      compactionHooks: this.compactionHooks,
    };
  }

  beginAttempt(init: HarnessAttemptInit): HarnessAttempt {
    if (this._state !== "active") {
      throw new HarnessRuntimeError(
        `Forge ${this.surface} harness runtime is released; no new work can start`,
        "released",
      );
    }
    const key = typeof init.key === "string" ? init.key.trim() : "";
    if (!key) {
      throw new HarnessRuntimeError("Harness attempt key is required", "invalid_session");
    }
    const previous = this.attemptsByKey.get(key);
    if (previous) this.releaseInternal(previous, "superseded");

    const generation = ++this.generationSeq;
    const attempt = new HarnessAttemptImpl(this, { ...init, key }, generation);
    this.attemptsByKey.set(key, attempt);
    return attempt;
  }

  /**
   * Bind a session to the current attempt. A stale/released attempt disposes
   * the late session and reports failure; a session already owned by another
   * live attempt is rejected without cross-wiring.
   */
  bindSession(
    attempt: HarnessAttempt,
    session: unknown,
    options: { sessionId?: string; disposeSession?: boolean } = {},
  ): HarnessSessionBinding {
    if (!(attempt instanceof HarnessAttemptImpl) || attempt.runtimeId !== this.id) {
      const disposed = disposeLateSession(undefined, session);
      return { ok: false, reason: "stale", disposed };
    }
    if (!this.isCurrentAttempt(attempt)) {
      const reason = attempt.state === "released" && attempt.releaseReason === "superseded"
        ? "stale"
        : "released";
      const disposed = options.disposeSession === false
        ? false
        : attempt._disposeSession(session);
      return { ok: false, reason, disposed };
    }
    if (!session || (typeof session !== "object" && typeof session !== "function")) {
      return { ok: false, reason: "session_conflict" };
    }
    const sessionObj = session as object;
    const sessionId = options.sessionId
      ?? (session as { sessionId?: string }).sessionId
      ?? attempt.sessionId;

    if (attempt.session === sessionObj) {
      // Idempotent duplicate binding for the same (runtime, attempt, session).
      return { ok: true, ...(sessionId ? { sessionId } : {}) };
    }

    this.attemptSessionOwnership(sessionObj, attempt);
    attempt._attachSession(sessionObj, sessionId);
    return { ok: true, ...(sessionId ? { sessionId } : {}) };
  }

  /**
   * One live attempt drives exactly one session object: a second object for
   * the same attempt, or a session owned by another live attempt, is a
   * conflict rather than a silent re-wire.
   */
  private attemptSessionOwnership(sessionObj: object, attempt: HarnessAttemptImpl): void {
    if (attempt.session !== undefined && attempt.session !== sessionObj) {
      throw new HarnessRuntimeError(
        "attempt already drives a different live session",
        "session_conflict",
      );
    }
    for (const other of this.attemptsByKey.values()) {
      if (other !== attempt && other.session === sessionObj && other.isCurrent()) {
        throw new HarnessRuntimeError(
          "session is already bound to another live attempt",
          "session_conflict",
        );
      }
    }
  }

  releaseAttempt(
    attempt: HarnessAttempt,
    options: string | { reason?: string; disposeSession?: boolean } = {},
  ): boolean {
    if (!(attempt instanceof HarnessAttemptImpl) || attempt.runtimeId !== this.id) return false;
    const reason = typeof options === "string" ? options : options.reason ?? "released";
    const disposeSession = typeof options === "string" ? false : options.disposeSession === true;
    return this.releaseInternal(attempt, reason, disposeSession);
  }

  releaseAttemptByKey(key: string, reason = "released", options: { disposeSession?: boolean } = {}): boolean {
    const attempt = this.attemptsByKey.get(key);
    return attempt ? this.releaseAttempt(attempt, { reason, disposeSession: options.disposeSession }) : false;
  }

  releaseSession(session: unknown, reason = "released", options: { disposeSession?: boolean } = {}): boolean {
    if (!session || (typeof session !== "object" && typeof session !== "function")) return false;
    for (const attempt of this.attemptsByKey.values()) {
      if (attempt.session === session) {
        return this.releaseAttempt(attempt, { reason, disposeSession: options.disposeSession });
      }
    }
    return false;
  }

  /** Explicit release/destruction. Idempotent; blocks all subsequent work. */
  dispose(reason = "released", options: { disposeSessions?: boolean } = {}): void {
    if (this._state === "released") return;
    this._state = "released";
    for (const attempt of [...this.attemptsByKey.values()]) {
      this.releaseInternal(attempt, reason, options.disposeSessions === true);
    }
    this.attemptsByKey.clear();
    for (const unsub of [...this.hookUnsubscribers]) {
      try { unsub(); } catch { /* stale extension APIs may already be invalidated */ }
    }
    this.hookUnsubscribers.clear();
    this.hookOwners.clear();
  }

  /**
   * Register the core's stable per-session event entry for one attempt key.
   * The handler closes over (runtime, key) — NOT a single attempt object.
   * Each incoming event captures the CURRENT attempt for that key and checks
   * it: superseded/released attempts are never hit (object identity), while a
   * same-key resume re-arms the same stable entry for the new generation
   * without reloading factories. Repeated registration for the same
   * (pi, key) pair is idempotent.
   */
  registerHooks(
    pi: ExtensionAPI,
    key: string,
    options: CompactionHooks = {},
  ): () => void {
    if (this._state !== "active") return () => {};
    const normalizedKey = typeof key === "string" ? key.trim() : "";
    if (!normalizedKey) return () => {};

    const piKey = pi as unknown as object;
    let perRuntime = boundHookEntries.get(piKey);
    if (!perRuntime) {
      perRuntime = new Map();
      boundHookEntries.set(piKey, perRuntime);
    }
    const existing = perRuntime.get(this)?.get(normalizedKey);
    if (existing) return existing.unsub;

    this.hookOwners.set(normalizedKey, piKey);
    const listener = options.onCompaction;
    const rawUnsub = pi.on(
      "session_before_compact",
      (event: SessionBeforeCompactEvent, _ctx) => {
        if (this._state !== "active" || this.hookOwners.get(normalizedKey) !== piKey) return undefined;
        // Capture the attempt AT EVENT TIME by object identity: only the
        // current generation under this key acts; stale captures cannot
        // revive work after supersession or release.
        const attempt = this.currentAttempt(normalizedKey) as HarnessAttemptImpl | undefined;
        if (!attempt || !attempt.isCurrent()) return undefined;

        attempt._recordCompaction();
        this.compactionHooks++;
        publishHarnessDiagnostic({ surface: this.surface, hook: HARNESS_COMPACTION_HOOK });
        try { listener?.(event, _ctx, attempt); } catch { /* observers must not break compaction */ }
        if (options.summarize) {
          return Promise.resolve().then(() => attempt.isCurrent() ? options.summarize!(event, _ctx, attempt) : { cancel: true })
            .then(result => attempt.isCurrent() && !event.signal.aborted ? result : { cancel: true })
            .catch(() => ({ cancel: true }));
        }
        return undefined;
      },
    );

    const unsub = typeof rawUnsub === "function" ? rawUnsub : () => {};
    let perKey = perRuntime.get(this);
    if (!perKey) {
      perKey = new Map();
      perRuntime.set(this, perKey);
    }
    perKey.set(normalizedKey, { unsub });
    this.hookUnsubscribers.add(unsub);
    return unsub;
  }

  private releaseInternal(attempt: HarnessAttemptImpl, reason: string, disposeSession = false): boolean {
    if (attempt.state !== "active") return false;
    attempt._release(reason);
    if (this.attemptsByKey.get(attempt.key) === attempt) {
      this.attemptsByKey.delete(attempt.key);
    }
    if (disposeSession && attempt.session !== undefined) {
      attempt._disposeSession(attempt.session);
    }
    return true;
  }
}

function publishHarnessDiagnostic(event: HarnessRuntimeDiagnostic): void {
  if (!runtimeDiagnostics.hasSubscribers) return;
  try {
    runtimeDiagnostics.publish({ surface: event.surface, hook: event.hook });
  } catch {
    // Diagnostics observers are test-side instrumentation and must not affect
    // extension execution.
  }
}

/**
 * Build the inline extension factory that installs the shared core event
 * entry for one attempt key. Injected into Worker loaders (and usable by any
 * host that loads Forge as an explicit extension) with `noExtensions: true`,
 * so no external discovery happens: only this factory and explicit factories
 * run. The entry stays stable across same-key resume generations.
 */
export function createHarnessExtension(
  runtime: HarnessRuntime,
  key: string,
  options: CompactionHooks = {},
): InlineExtension {
  return {
    name: HARNESS_CORE_EXTENSION_NAME,
    factory: (pi: ExtensionAPI) => {
      options.attach?.(pi);
      runtime.registerHooks(pi, key, options);
    },
  };
}

/** Inspect a real resource-loader result and verify the shared core hook is present once. */
export function verifyHarnessExtensionLoaded(
  result: {
    extensions?: ReadonlyArray<{ path?: string; handlers?: Map<string, unknown[]> }>;
    errors?: ReadonlyArray<{ path?: string; error?: string }>;
  } | undefined,
  expectedHookCount = 1,
  allowedSources?: readonly string[],
): HarnessProtectionCheck {
  if (!result || !Array.isArray(result.extensions)) {
    return {
      name: "core",
      ok: false,
      reason: "extension load result is unavailable; shared core hook cannot be verified",
    };
  }
  const cores = result.extensions.filter(ext => ext.path === HARNESS_CORE_EXTENSION_PATH);
  if (cores.length > 1) return { name: "core", ok: false, reason: "duplicate shared core" };
  const coreExtension = cores[0];
  if (!coreExtension) {
    const errors = (result.errors ?? []).map((error) => `${error.path ?? "<unknown>"}: ${error.error ?? "load failed"}`);
    return {
      name: "core",
      ok: false,
      reason: `shared core extension is not loaded with session_before_compact hook${errors.length ? ` (${errors.join("; ")})` : ""}`,
    };
  }
  const handlers = coreExtension.handlers?.get(HARNESS_COMPACTION_HOOK) ?? [];
  if (handlers.length !== expectedHookCount) {
    return {
      name: "core",
      ok: false,
      reason: `shared core session_before_compact hook count is ${handlers.length}, expected ${expectedHookCount}`,
    };
  }
  const others = result.extensions.filter(ext => ext !== coreExtension);
  const sources = new Set(others.map(ext => ext.path));
  if (others.some(ext => ext.handlers?.has(HARNESS_COMPACTION_HOOK)) ||
      (allowedSources && (sources.size !== others.length || sources.size !== allowedSources.length ||
        allowedSources.some(path => !sources.has(path)) || others.some(ext => ext.handlers?.size)))) {
    return { name: "core", ok: false, reason: "unexpected Worker extension or event registration" };
  }
  const coreErrors = result.errors ?? [];
  if (coreErrors.length > 0) {
    return {
      name: "core",
      ok: false,
      reason: `shared core extension failed to initialize: ${coreErrors.map((error) => error.error ?? "unknown error").join("; ")}`,
    };
  }
  return { name: "core", ok: true };
}
