/**
 * agent-manager.ts — Tracks agents, background execution, resume support.
 *
 * Background agents are subject to a configurable concurrency limit (default: 3).
 * Excess agents are queued and auto-started as running agents complete.
 * Foreground agents bypass the queue (they block the parent anyway).
 */
import { AsyncLocalStorage } from "node:async_hooks";
export declare const activeAgentStorage: AsyncLocalStorage<string>;
import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type ToolActivity } from "./agent-runner.js";
import { type RoleSnapshot } from "./forge/role-resolution.js";
import { ForgeLedger, type Claim } from "./forge/ledger.js";
import type { CoordinatorMessaging } from "./messaging/service.js";
import type { CompactionSnapshot } from "./compaction-snapshot.js";
import { type HookRegistry } from "./hooks.js";
import type { AgentInvocation, AgentRecord, IsolationMode, SubagentType, ThinkingLevel } from "./types.js";
import type { DesktopController } from "./forge/desktop/index.js";
import type { BackgroundAuthorizationInput, BackgroundAuthorizationResult, BackgroundCommandAdmission, BackgroundRequesterInspection } from "./forge/shell/background-contract.js";
export type { BackgroundAdmissionFailureCode, BackgroundAuthorizationInput, BackgroundAuthorizationResult, BackgroundCommandAdmission, BackgroundRequesterInspection, BackgroundRequesterSnapshot, } from "./forge/shell/background-contract.js";
export type OnAgentComplete = (record: AgentRecord) => void;
export type OnAgentStart = (record: AgentRecord) => void;
/** Observed upstream compaction metrics (Pi `compaction_end`). */
export type CompactionInfo = CompactionSnapshot;
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void;
export type BudgetWarningType = "agents_at_80" | "turns_at_80" | "agents_at_90" | "turns_at_90" | "spend_50" | "spend_80" | "spend_100";
export type OnBudgetWarning = (type: BudgetWarningType, usage: {
    spawnedAgents: number;
    totalTurns: number;
}, limits: {
    maxAgents: number;
    maxTurns: number;
}) => void;
export interface SessionLimits {
    maxAgentsPerSession?: number;
    maxTotalTurnsPerSession?: number;
}
export type SpawnOrigin = "agent" | "rpc" | "scheduler" | "workflow" | "unknown";
export type SpawnPolicyInfo = {
    ctx: ExtensionContext;
    type: SubagentType;
    options: SpawnOptions;
    roleSnapshot?: RoleSnapshot;
    parentRecord?: AgentRecord;
    verifiedReadOnly: boolean;
};
export type SpawnPolicyResult = {
    ok: boolean;
    reason?: string;
} | string | boolean | undefined;
export interface SpawnOptions {
    description: string;
    model?: Model<any>;
    /** Explicit task model input (raw provider/model or fuzzy query). */
    modelInput?: string;
    maxTurns?: number;
    /**
     * Per-run token cap (input + output). When exceeded the runner aborts the
     * agent gracefully — surfaced as aborted=true with a quota error.
     */
    maxSpendTokens?: number;
    isolated?: boolean;
    inheritContext?: boolean;
    thinkingLevel?: ThinkingLevel;
    isBackground?: boolean;
    /**
     * Skip the maxConcurrent queue check for this spawn — start immediately even
     * if the configured concurrency limit would otherwise queue it. Used by the
     * scheduler so a fired job can't be deferred past its trigger window.
     */
    bypassQueue?: boolean;
    /** Isolation mode — "worktree" creates a temp git worktree for the agent. */
    isolation?: IsolationMode;
    /** Resolved invocation snapshot captured for UI display. */
    invocation?: AgentInvocation;
    /** Parent abort signal — when aborted, the subagent is also stopped. */
    signal?: AbortSignal;
    /** Called on tool start/end with activity info (for streaming progress to UI). */
    onToolActivity?: (activity: ToolActivity) => void;
    /** Called on streaming text deltas from the assistant response. */
    onTextDelta?: (delta: string, fullText: string) => void;
    /** Called when the agent session is created (for accessing session stats). */
    onSessionCreated?: (session: AgentSession) => void;
    /** Called at the end of each agentic turn with the cumulative count. */
    onTurnEnd?: (turnCount: number) => void;
    /** Called once per assistant message_end with that message's usage delta. */
    onAssistantUsage?: (usage: {
        input: number;
        output: number;
        cacheWrite: number;
    }) => void;
    /** Called when the session successfully compacts. */
    onCompaction?: (info: CompactionInfo) => void;
    /** Nesting depth for this spawn (0 = root). Passed through to the agent record and runner. */
    currentLevel?: number;
    /**
     * Optional override for the auto-generated 8-hex-char correlation id.
     * When omitted, `AgentManager.spawn` calls `generateCorrelationId()` so
     * every record is guaranteed to have one. Pass a deterministic value in
     * tests to make span assertions stable.
     */
    correlationId?: string;
    /** Stable workflow identity and explicit resource declarations, when supplied by a scheduler. */
    taskId?: string;
    attempt?: number;
    dispatchId?: string;
    claims?: Claim[];
    /** Internal resume context: fork persisted child transcript under a new execution identity. */
    resumeSessionFile?: string;
    resumeFromId?: string;
    /** Internal trusted entry classification; never accepted from RPC/model input. */
    origin?: SpawnOrigin;
    /** Set only by the workflow reconciler for already-authorized internal refill. */
    authorizedWorkflow?: boolean;
    /**
     * Optional synchronous revalidation run at the actual start boundary
     * (immediate or dequeued). Returning a reason blocks the start without
     * creating an attempt or session.
     */
    preStartCheck?: () => string | void;
}
export type DispatchGuardResult = {
    ok: boolean;
    reason?: string;
} | string | undefined | boolean;
export declare class AgentManager {
    private agents;
    private dispatchEnabled;
    private persistenceRequired;
    private dispatchGuard?;
    private spawnPolicy?;
    private onPersistenceFailure?;
    /** Whether the current runtime gate currently permits new dispatch or intervention. */
    isDispatchAllowed(): boolean;
    /** Whether an agent record belongs to the given session/host context. */
    ownsAgent(id: string, ctx: ExtensionContext | undefined): boolean;
    /** Fence new work before aborting or tearing down the current runtime. */
    stopDispatch(): void;
    enableDispatch(): void;
    /** Forge mode requires a durable ledger before any spawn/start/resume. */
    setPersistenceRequired(required: boolean): void;
    setDispatchGuard(guard: (() => DispatchGuardResult) | undefined): void;
    setSpawnPolicy(policy: ((info: SpawnPolicyInfo) => SpawnPolicyResult) | undefined): void;
    setPersistenceFailureHandler(handler: ((error: unknown) => void) | undefined): void;
    private dispatchDeniedReason;
    private assertDispatchAllowed;
    private reportPersistenceFailure;
    private persistence?;
    private deliveries;
    /** Shared background capacity seats held by approved background commands. */
    private backgroundCommandSeats;
    private backgroundSeatSeq;
    /**
     * Active durable attempt claims tracked for conflict admission. Entries are
     * pruned when the attempt is confirmed stopped; unresolved observations keep
     * their protection.
     */
    private activeAttemptClaims;
    private ownerStopListeners;
    private unconfirmedShellProbe?;
    /** Per-record attempt tokens; a resumed/replaced worker ID gets a new token. */
    private attemptTokens;
    private attemptTokenSeq;
    /** Retained attempt identity even after completed records are cleaned up. */
    private attemptHistory;
    /** Last observed role authorization state and its monotonic generation. */
    private roleAuthObservations;
    private roleAuthEpochs;
    delivery(toolCallId: string, toolName: string, receiptId: string): {
        forgeReceipt: {
            token: string;
        };
    } | undefined;
    observeDelivery(message: {
        role: string;
        toolCallId?: string;
        toolName?: string;
        details?: any;
        isError?: boolean;
    }): void;
    private durable;
    private trackDurableTool;
    setPersistence(ledger: ForgeLedger, runId: string, generation: number): void;
    clearPersistence(): void;
    /** Inject the foreground shell uncertainty probe (owned by forge/shell/execution). */
    setUnconfirmedShellProbe(probe: ((cwd: string) => boolean) | undefined): void;
    /** Observe explicit/owner cancellation so dependent background commands can stop. */
    onOwnerStopped(listener: (ownerId: string, reason: string) => void): () => void;
    private notifyOwnerStopped;
    private backgroundOccupancy;
    /** Shared live background accounting (agents + approved background commands). */
    getBackgroundCapacity(): {
        active: number;
        max: number;
        running: number;
        starting: number;
        commands: number;
    };
    private static pathsOverlap;
    private static pathInside;
    /** Normalize declared claim paths for overlap checks; an invalid path must never bypass protection. */
    private static claimPathForOverlap;
    private newAttemptToken;
    private assignAttemptToken;
    private attemptTokenFor;
    private rotateAttemptToken;
    /** Current parent-ID chain for a worker attempt (record or retained history). */
    private currentAncestorIds;
    private syncAttemptHistory;
    private backgroundRoleState;
    /**
     * Observe role authorization state and advance its generation on any
     * revocation or reconfiguration. Once revoked, restoring the old role
     * configuration does not revive earlier approvals.
     */
    private observeRoleAuthorization;
    private backgroundAuthDigest;
    /** Revalidate requester identity, role and Bash permission without reserving anything. */
    inspectBackgroundRequester(ctx: ExtensionContext, worker?: string): BackgroundRequesterInspection;
    private backgroundConflict;
    /** Reverse admission: later protected/automatic claims must see running background commands. */
    private backgroundConflictForReservation;
    /**
     * Atomically revalidate requester, capacity, foreground uncertainty and
     * existing claims, then reserve one shared background command seat.
     */
    admitBackgroundCommand(input: {
        ctx: ExtensionContext;
        worker?: string;
        cwd: string;
        requestId: string;
    }): BackgroundCommandAdmission;
    /** Revalidate a background command's owner/role/attempt authorization after approval. */
    validateBackgroundAuthorization(input: BackgroundAuthorizationInput): BackgroundAuthorizationResult;
    recoveredResult(id: string): string | undefined;
    acknowledgeRecovered(id: string): void;
    acknowledgeResult(id: string): void;
    private finishDurable;
    private cleanupInterval;
    private onComplete?;
    private onStart?;
    private onCompact?;
    private maxConcurrent;
    private sessionLimits;
    private sessionUsage;
    private lastTurnCounts;
    /**
     * Once-per-threshold guards so budget warnings fire a single time each.
     * Cleared per threshold family when its limit changes (R3 re-arm) and in
     * full by `resetSessionUsage`.
     */
    private firedBudgetThresholds;
    /** Per-agent token cap for spend warnings (0 = off). */
    private perAgentTokenLimit;
    private sessionMaxSpawns;
    private sessionMaxTurns;
    hooks?: HookRegistry;
    onBudgetWarning?: OnBudgetWarning;
    /** Queue of background agents waiting to start. */
    private queue;
    /** Number of currently running background agents. */
    private runningBackground;
    /** Background starts that have reserved capacity but haven't reached running yet. */
    private startingBackground;
    /** Queued request intents that exist before any attempt/reservation is made. */
    private queuedRequests;
    /** Host context needed to resume a durable attempt after its original spawn returned. */
    private agentContexts;
    private agentOwners;
    private messaging?;
    private desktopController?;
    private desktopGetSessionMode?;
    private activeDesktopRuns;
    private desktopConfirmQueues;
    /** Attach the shared desktop controller and optional host mode lookup. */
    setDesktopController(controller: DesktopController | undefined, options?: {
        getSessionMode?: (sessionId: string) => string | undefined;
    }): void;
    /** Release a worker's desktop driver session without touching siblings or main. */
    private releaseWorkerDesktop;
    private mainContextFor;
    private workerDesktopEligibility;
    private createWorkerDesktopTools;
    private serializeDesktopConfirm;
    private confirmWorkerDesktop;
    /** Attach or detach the session-scoped coordinator messaging router. */
    setMessaging(messaging: CoordinatorMessaging | undefined): void;
    /** Stable owner identity: canonical project + host session id when present. Missing owners deny. */
    private ownerKey;
    /**
     * Spawn-time completion gates. Every record gets one promise before `spawn()`
     * returns; start/abort/startup-failure paths settle it exactly once.
     */
    private completionGates;
    /** Cleanup TTL: completed agents older than this are pruned periodically. */
    private cleanupTtlMs;
    constructor(onComplete?: OnAgentComplete, maxConcurrent?: number, onStart?: OnAgentStart, onCompact?: OnAgentCompact, 
    /**
     * Cleanup TTL in milliseconds: completed/stopped/errored agents older than
     * this are pruned from memory during periodic cleanup cycles.
     * Default: 60 seconds (down from 120s to reduce memory pressure during long sessions).
     */
    cleanupTtlMs?: number);
    /**
     * Set a new cleanup TTL. Completed/stopped/errored agents older than this
     * value will be pruned on the next periodic cleanup cycle.
     */
    setCleanupTtl(ms: number): void;
    /** Get the current cleanup TTL in milliseconds. */
    getCleanupTtl(): number;
    /** Update the max concurrent background agents limit. */
    setMaxConcurrent(n: number): void;
    getMaxConcurrent(): number;
    setSessionLimits(limits: SessionLimits): void;
    getSessionLimits(): SessionLimits;
    setSessionMaxSpawns(n: number): void;
    getSessionMaxSpawns(): number;
    setSessionMaxTurns(n: number): void;
    getSessionMaxTurns(): number;
    /**
     * Clear the fired state for the given threshold keys so crossing that
     * percentage again warns again (R3). Clearing only fires later — when a
     * check observes a crossing — so a raise never warns by itself.
     */
    private reArmBudgetThresholds;
    getSessionUsage(): {
        spawnedAgents: number;
        totalTurns: number;
    };
    resetSessionUsage(): void;
    setBudgetWarningHandler(handler: OnBudgetWarning): void;
    /** Set the per-agent token cap that arms spend warnings (0 = off). */
    setPerAgentTokenLimit(tokens: number): void;
    getPerAgentTokenLimit(): number;
    /** Get the ID of the agent executing in this async context. */
    getActiveAgentId(): string | undefined;
    private createCompletionGate;
    private resolveCompletion;
    private rejectCompletion;
    /**
     * Spawn an agent and return its ID immediately (for background use).
     * If the concurrency limit is reached, the agent is queued.
     * Every returned record exposes a stable completion promise immediately.
     */
    /** Whether the trusted role registry has been initialized (empty in isolated unit harnesses). */
    private roleRegistryReady;
    /** Validate role availability without breaking legacy harnesses that stub the registry. */
    private roleAvailable;
    /** Build the trusted role source buckets from the live trusted registry. */
    private trustedRoleSources;
    /** Resolve the effective role snapshot under trusted precedence and parent restrictions. */
    private roleSnapshotFor;
    /** Prove effective read-only capability from final role/config, never from role names or caller claims. */
    private verifiedReadOnlyCapability;
    private assertSpawnPolicy;
    spawn(pi: ExtensionAPI, ctx: ExtensionContext, type: SubagentType, prompt: string, options: SpawnOptions): string;
    private requestDigest;
    private persistQueueIntent;
    private releaseQueuedRequest;
    /** Reserve the attempt/claims only after capacity is held and the queue is revalidated. */
    private reserveDurable;
    /** Actually start an agent (called immediately or from queue drain). */
    private startAgent;
    /**
     * Shared cleanup for agent completion (success or error).
     * Handles status/error assignment, output flush, worktree cleanup,
     * and background queue drain. Called from both .then() and .catch() after
     * result-specific logic.
     */
    private finalizeAgent;
    /** Start queued agents up to the concurrency limit, revalidating each at dequeue. */
    private drainQueue;
    /**
     * Spawn an agent and wait for completion (foreground use).
     * Foreground agents bypass the concurrency queue.
     */
    spawnAndWait(pi: ExtensionAPI, ctx: ExtensionContext, type: SubagentType, prompt: string, options: Omit<SpawnOptions, "isBackground">): Promise<AgentRecord>;
    /**
     * Resume an existing agent session with a new prompt.
     */
    resume(id: string, prompt: string, signal?: AbortSignal): Promise<AgentRecord | undefined>;
    getRecord(id: string): AgentRecord | undefined;
    listAgents(): AgentRecord[];
    /**
     * Get the correlation id of a previously-spawned agent. Returns
     * `undefined` if the id is unknown or the record was created before
     * the `correlationId` field was added. Safe to call from the UI, log
     * helpers, and the `/agents health` report.
     */
    getCorrelationId(id: string): string | undefined;
    abort(id: string): boolean;
    /** Callback invoked when a record is removed from the agent map (cleanup). */
    onRecordRemoved?: (id: string) => void;
    /** Dispose a record's session and remove it from the map. */
    private removeRecord;
    private checkBudgetWarning;
    /**
     * Per-subagent spend warnings: fire once at 50/80/100% of the per-agent
     * token cap based on lifetime usage accumulated so far.
     */
    private checkAgentSpend;
    private cleanup;
    /**
     * Remove all completed/stopped/errored records immediately.
     * Called on session start/switch so tasks from a prior session don't persist.
     */
    clearCompleted(): void;
    /** Whether any agents are still running or queued. */
    hasRunning(): boolean;
    /** Snapshot in-flight completion gates before requesting cancellation. */
    pendingCompletions(): Promise<unknown>[];
    /** Abort all running and queued agents immediately. */
    abortAll(): number;
    /** Wait for all running and queued agents to complete (including queued ones). */
    waitForAll(): Promise<void>;
    dispose(): void;
}
