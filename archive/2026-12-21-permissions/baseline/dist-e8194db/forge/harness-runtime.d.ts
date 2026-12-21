import type { ExtensionAPI, InlineExtension, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
export declare const HARNESS_CORE_EXTENSION_NAME = "forge-harness-core";
export declare const HARNESS_CORE_EXTENSION_PATH = "<inline:forge-harness-core>";
export declare const HARNESS_DIAGNOSTICS_CHANNEL = "pi-forge:runtime";
export declare const HARNESS_COMPACTION_HOOK = "session_before_compact";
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
export type HarnessRuntimeErrorCode = "disabled" | "released" | "stale" | "protection_missing" | "invalid_session" | "session_conflict";
export declare class HarnessRuntimeError extends Error {
    readonly code: HarnessRuntimeErrorCode;
    constructor(message: string, code: HarnessRuntimeErrorCode);
}
/** Build a normalized, fail-closed protection report. */
export declare function verifyHarnessProtections(checks: readonly HarnessProtectionCheck[]): HarnessProtectionReport;
export declare function assertHarnessProtections(report: HarnessProtectionReport, subject?: string): void;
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
declare class HarnessAttemptImpl implements HarnessAttempt {
    private readonly runtime;
    readonly runtimeId: number;
    readonly key: string;
    readonly generation: number;
    readonly surface: HarnessSurface;
    private _state;
    private _releaseReason?;
    private readonly controller;
    private ownerSignal?;
    private _signal;
    private _deadline?;
    private _effective?;
    private _sessionId?;
    private _session?;
    private _compactionCount;
    private readonly disposeSessionFn?;
    constructor(runtime: HarnessRuntime, init: HarnessAttemptInit, generation: number);
    get state(): "active" | "released";
    get signal(): AbortSignal;
    get deadline(): number | undefined;
    get effective(): HarnessEffectiveView | undefined;
    get sessionId(): string | undefined;
    get session(): unknown;
    get compactionCount(): number;
    get releaseReason(): string | undefined;
    isCurrent(): boolean;
    remainingMs(): number | undefined;
    update(update: {
        deadline?: number;
        sessionId?: string;
        effective?: HarnessEffectiveView;
    }): boolean;
    /** Internal: bind a session after currentness has been checked. */
    _attachSession(session: unknown, sessionId?: string): void;
    /** Internal: called only by the runtime-owned compaction handler. */
    _recordCompaction(): void;
    _disposeSession(session: unknown): boolean;
    /** Internal: mark released and abort the core-owned signal branch. */
    _release(reason: string): void;
}
export interface HarnessRuntimeMetrics {
    runtimeId: number;
    surface: HarnessSurface;
    state: "active" | "released";
    activeAttempts: number;
    compactionHooks: number;
}
export declare class HarnessRuntime {
    private static nextId;
    readonly id: number;
    readonly surface: HarnessSurface;
    private _state;
    private generationSeq;
    private compactionHooks;
    private readonly attemptsByKey;
    private readonly hookOwners;
    private readonly hookUnsubscribers;
    constructor(options: {
        surface: HarnessSurface;
    });
    isActive(): boolean;
    isCurrentAttempt(attempt: HarnessAttemptImpl): boolean;
    currentAttempt(key: string): HarnessAttempt | undefined;
    attempts(): HarnessAttempt[];
    metrics(): HarnessRuntimeMetrics;
    beginAttempt(init: HarnessAttemptInit): HarnessAttempt;
    /**
     * Bind a session to the current attempt. A stale/released attempt disposes
     * the late session and reports failure; a session already owned by another
     * live attempt is rejected without cross-wiring.
     */
    bindSession(attempt: HarnessAttempt, session: unknown, options?: {
        sessionId?: string;
        disposeSession?: boolean;
    }): HarnessSessionBinding;
    /**
     * One live attempt drives exactly one session object: a second object for
     * the same attempt, or a session owned by another live attempt, is a
     * conflict rather than a silent re-wire.
     */
    private attemptSessionOwnership;
    releaseAttempt(attempt: HarnessAttempt, options?: string | {
        reason?: string;
        disposeSession?: boolean;
    }): boolean;
    releaseAttemptByKey(key: string, reason?: string, options?: {
        disposeSession?: boolean;
    }): boolean;
    releaseSession(session: unknown, reason?: string, options?: {
        disposeSession?: boolean;
    }): boolean;
    /** Explicit release/destruction. Idempotent; blocks all subsequent work. */
    dispose(reason?: string, options?: {
        disposeSessions?: boolean;
    }): void;
    /**
     * Register the core's stable per-session event entry for one attempt key.
     * The handler closes over (runtime, key) — NOT a single attempt object.
     * Each incoming event captures the CURRENT attempt for that key and checks
     * it: superseded/released attempts are never hit (object identity), while a
     * same-key resume re-arms the same stable entry for the new generation
     * without reloading factories. Repeated registration for the same
     * (pi, key) pair is idempotent.
     */
    registerHooks(pi: ExtensionAPI, key: string, options?: {
        onCompaction?: (event: SessionBeforeCompactEvent, ctx: unknown, attempt: HarnessAttempt) => void;
    }): () => void;
    private releaseInternal;
}
/**
 * Build the inline extension factory that installs the shared core event
 * entry for one attempt key. Injected into Worker loaders (and usable by any
 * host that loads Forge as an explicit extension) with `noExtensions: true`,
 * so no external discovery happens: only this factory and explicit factories
 * run. The entry stays stable across same-key resume generations.
 */
export declare function createHarnessExtension(runtime: HarnessRuntime, key: string, options?: {
    onCompaction?: (event: SessionBeforeCompactEvent, ctx: unknown, attempt: HarnessAttempt) => void;
}): InlineExtension;
/** Inspect a real resource-loader result and verify the shared core hook is present once. */
export declare function verifyHarnessExtensionLoaded(result: {
    extensions?: ReadonlyArray<{
        path?: string;
        handlers?: Map<string, unknown[]>;
    }>;
    errors?: ReadonlyArray<{
        path?: string;
        error?: string;
    }>;
} | undefined, expectedHookCount?: number, allowedSources?: readonly string[]): HarnessProtectionCheck;
export {};
