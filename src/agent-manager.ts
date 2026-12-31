import { validLimit, workflowKind, type ConcurrencyKind, type ConcurrencyLimit, type ConcurrencyResolver, type ConcurrencyResolution } from "./forge/concurrency.js";
import { readyChildren } from "./forge/workflows/dynamic/dispatch.js";
import type { DynamicRoot } from "./forge/workflows/dynamic/checkpoint-types.js";
import type { EngineState } from "./forge/workflows/dynamic/engine.js";
import type { SwarmLedger } from "./forge/workflows/swarm-scheduler.js";
import { logger } from "./logger.js";
/**
 * agent-manager.ts — Tracks agents, background execution, resume support.
 *
 * Background agents are subject to a configurable concurrency limit (default: 3).
 * Excess agents are queued and auto-started as running agents complete.
 * Foreground agents bypass the queue (they block the parent anyway).
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { isAbsolute, parse, relative, resolve, sep } from "node:path";

export const activeAgentStorage = new AsyncLocalStorage<string>();

import type { Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AgentRunnerError, resumeAgent, runAgent, type ToolActivity } from "./agent-runner.js";
import type { TrustedBackgroundTaskEvent, TrustedForegroundBashSettlement } from "./forge/shell/tool.js";
import { searchPrompt } from "./forge/permission-policy.js";
import { resolveInvocationPermission, type InvocationPermission } from "./forge/permission-invocation.js";
import { permissionEpoch, resolvePermission } from "./forge/permission-mode.js";
import { currentTrust } from "./current-trust.js";
import { getAllTypes, getAgentConfig, getConfig, isValidType } from "./agent-types.js";
import {
  revalidateRoleSnapshot,
  resolveRole,
  RoleResolutionError,
  type ParentRestrictions,
  type RoleSnapshot,
} from "./forge/role-resolution.js";
import { ForgeLedger, canonicalClaimPath, type Claim } from "./forge/ledger.js";
import type { CoordinatorMessaging, ReplyEligibility } from "./messaging/service.js";
import { prepareScopedFiles } from "./forge/scoped-files.js";
import type { CompactionSnapshot } from "./compaction-snapshot.js";
import { type HookRegistry } from "./hooks.js";
import { outcomeFromRunnerErrorCode, totalTokens } from "./spend.js";
import type { AgentInvocation, AgentRecord, IsolationMode, SubagentType, ThinkingLevel } from "./types.js";
import { addUsage } from "./usage.js";
import { cleanupWorktree, createWorktree, pruneWorktrees, } from "./worktree.js";
import type { DesktopBinding, DesktopConfirmRequest, DesktopController } from "./forge/desktop/index.js";
import { desktopServerDisabled } from "./forge/desktop/index.js";
import { isComputerUseEnabled } from "./agent-registry.js";
import { captureDispatchBudget } from "./dispatch-budget.js";
import { SETTINGS_DEFAULTS } from "./settings-defaults.js";
import { loadSettings } from "./settings.js";
import { findAvailableExact, modelRefOf } from "./model-resolver.js";
import { selectWorkerDesktopTools } from "./forge/desktop/worker-policy.js";
import type {
  BackgroundAuthorizationInput,
  BackgroundAuthorizationResult,
  BackgroundCommandAdmission,
  BackgroundRequesterInspection,
  BackgroundRequesterSnapshot,
} from "./forge/shell/background-contract.js";
export type {
  BackgroundAdmissionFailureCode,
  BackgroundAuthorizationInput,
  BackgroundAuthorizationResult,
  BackgroundCommandAdmission,
  BackgroundRequesterInspection,
  BackgroundRequesterSnapshot,
} from "./forge/shell/background-contract.js";

export type OnAgentComplete = (record: AgentRecord) => void;
export type OnAgentStart = (record: AgentRecord) => void;
/** Observed upstream compaction metrics (Pi `compaction_end`). */
export type CompactionInfo = CompactionSnapshot;
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void;

export type BudgetWarningType = "agents_at_80" | "turns_at_80" | "agents_at_90" | "turns_at_90" | "spend_50" | "spend_80" | "spend_100";
export type OnBudgetWarning = (type: BudgetWarningType, usage: { spawnedAgents: number; totalTurns: number }, limits: { maxAgents: number; maxTurns: number }) => void;

/**
 * Fired-threshold keys per limit family (matching the keys used by
 * `checkBudgetWarning`). When a limit changes, its family's keys are cleared
 * so a later crossing warns again (R3 re-arm).
 */
const AGENT_THRESHOLD_KEYS: readonly string[] = ["agents_80", "agents_90"];
const TURN_THRESHOLD_KEYS: readonly string[] = ["turns_80", "turns_90"];

/**
 * Prefix of the structured error the session turn-budget gate records on the
 * record before aborting through the parent signal. The completion handler
 * re-labels that abort as a budget cut with this message (R4) — the runner
 * only sees a plain external stop.
 */
const SESSION_TURN_LIMIT_PREFIX = "Session turn limit reached";

function generateCorrelationId(): string {
  return randomUUID().replace(/-/g, "").slice(0, 8);
}

export interface SessionLimits {
  maxAgentsPerSession?: number;
  maxTotalTurnsPerSession?: number;
}

interface SpawnArgs {
  dispatchBudget: ReturnType<typeof captureDispatchBudget>;
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  type: SubagentType;
  prompt: string;
  options: SpawnOptions;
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
export type SpawnPolicyResult = { ok: boolean; reason?: string } | string | boolean | undefined;

export type WorkflowStartBatch = { ledger: ForgeLedger; reserved: number; starts: Array<() => void> };
export type WorkflowAdmissionRequest = {
  dynamic?: import("./forge/ledger.js").DynamicReservation;
  rootId: string;
  objectId: string;
  workflowTaskId: string;
  ownerEpoch: number;
  definitionDigest: string;
  expectedRoleDigest: string;
  decisionId?: string;
  modelBinding?: { provider?: string; modelId?: string; source: string };
  expectedWorkflowState: string;
  nextWorkflowState: string;
  validateBeforeAdmission: () => string | undefined;
  validateBeforePrompt: () => string | undefined;
};

export interface SpawnOptions {
  /** Internal Dynamic lane. Acquired only after the normal durable reservation. */
  workerLease?: { pool: import("./forge/workflows/dynamic/dispatch.js").WorkerLeasePool;
    channel: string; lane: number; max: number };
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
  /** @deprecated Ignored: scheduled work uses ordinary background admission. */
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
  onSessionCreated?: (session: AgentSession) => void | Promise<void>;
  /** Called at the end of each agentic turn with the cumulative count. */
  onTurnEnd?: (turnCount: number) => void;
  /** Called once per assistant message_end with that message's usage delta. */
  onAssistantUsage?: (usage: { input: number; output: number; cacheWrite: number }) => void;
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
  /** Ordinary cooperation association resolved from the current session branch. */
  cooperation?: AgentRecord["cooperation"];
  /** Internal trusted entry classification; never accepted from RPC/model input. */
  origin?: SpawnOrigin;
  /** Set only by the workflow reconciler for already-authorized internal refill. */
  authorizedWorkflow?: boolean;
  /** One-shot workflow admission supplied by the active reconciler; never accepted from model or RPC input. */
  workflowAdmission?: WorkflowAdmissionRequest;
  /**
   * Optional synchronous revalidation run at the actual start boundary
   * (immediate or dequeued). Returning a reason blocks the start without
   * creating an attempt or session.
   */
  preStartCheck?: () => string | void;
  /** Bind an interactive selection to each registry snapshot, independent of task overrides. */
  expectedRoleIdentity?: { source: RoleSnapshot["source"]; configDigest: string };
}

interface CompletionGate {
  promise: Promise<string>;
  resolve: (value: string) => void;
  reject: (reason?: unknown) => void;
  settled: boolean;
}

interface WorkerDesktopRun {
  token: string;
  driverSessionId: string;
  mainSessionId: string;
  spawnCtx: ExtensionContext;
  mainCtx: ExtensionContext;
  ownerKey: string;
  mainOwnerKey: string;
  label: string;
  toolInput: {
    agentId: string;
    type: SubagentType;
    toolNames: string[];
    isReadOnly: boolean;
    toolsSpecified: boolean;
    scopedFiles: boolean;
  };
  released: boolean;
}

function currentDesktopTools(
  input: Pick<WorkerDesktopRun["toolInput"], "toolNames" | "toolsSpecified" | "isReadOnly" | "scopedFiles">,
  role: NonNullable<ReturnType<typeof getAgentConfig>>,
  disallowedTools: string[],
): string[] {
  const explicit = role.toolsSpecified ?? role.builtinToolNames !== undefined;
  const toolNames = explicit ? input.toolNames.filter(name => role.builtinToolNames?.includes(name)) : input.toolNames;
  // Match the runner's read-only floor after fresh denials; never widen the captured scope.
  const isReadOnly = input.isReadOnly || toolNames.every(name =>
    disallowedTools.includes(name) || ["read", "grep", "find", "ls", "session_search"].includes(name),
  );
  return selectWorkerDesktopTools({
    computerUse: role.computerUse !== false,
    toolNames,
    toolsSpecified: input.toolsSpecified || explicit,
    disallowedTools,
    isReadOnly,
    scopedFiles: input.scopedFiles,
  }).filter(name => (!desktopServerDisabled() && isComputerUseEnabled()) || name === "computer_status");
}

export type DispatchGuardResult = { ok: boolean; reason?: string } | string | undefined | boolean;

interface BackgroundAttemptHistory {
  token: string;
  attemptNumber: number;
  status: string;
  type: SubagentType;
  ownerKey?: string;
  parentId?: string;
  snapshotDigest?: string;
  updatedAt: number;
}

interface BackgroundRoleObservation {
  configRef?: unknown;
  ok: boolean;
  fingerprint?: string;
  bashAllowed: boolean;
  reason?: string;
}

interface DurableAttemptState {
  ledger: ForgeLedger;
  runId: string;
  generation: number;
  childId?: string;
  workerSessionId?: string;
  started: boolean;
  readOnly: boolean;
  background: boolean;
  active: Map<string, string>;
  uncertainty?: string;
  resolved: boolean;
  roleSnapshot?: RoleSnapshot;
  /** Internal per-attempt identity bound to trusted foreground Bash settlement. */
  trustedAttemptId: string;
  /** Every started toolCallId in this attempt; reuse is permanently ambiguous. */
  seenToolCallIds: Set<string>;
  /** toolCallIds of active Bash calls with verified Forge foreground settlement. */
  trustedBashSettlements: Set<string>;
  /** Exact trusted root-exit evidence for each Bash call, persisted only after matched end. */
  bashSettlementEvidence: Map<string, TrustedForegroundBashSettlement>;
  /** Background Bash tasks started from this attempt, keyed by toolCallId. */
  backgroundBashTasks: Map<string, { taskId: string; status: string; reason?: string; stopRequested?: boolean; rootExitObserved?: boolean }>;
  /** True while uncertainty came only from terminal lost/unknown background task states. */
  terminalBackgroundUncertaintyOnly: boolean;
  settled: boolean;
}

type LivePermissionOwner = {
  mainMode?: ExtensionContext["mode"];
  sessionId?: string;
  project?: string;
  projectTrusted?: boolean;
  isProjectTrusted?: () => boolean;
};

interface QueuedPermissionSnapshot {
  ownerKey?: string;
  sessionId: string;
  project: string;
  projectTrusted: boolean;
  epoch?: symbol;
  permission: InvocationPermission;
}

export class AgentManager {
  private agents = new Map<string, AgentRecord>();
  private dispatchEnabled = true;
  private persistenceRequired = false;
  private dispatchGuard?: () => DispatchGuardResult;
  private spawnPolicy?: (info: SpawnPolicyInfo) => SpawnPolicyResult;
  private onPersistenceFailure?: (error: unknown) => void;

  /** Whether the current runtime gate currently permits new dispatch or intervention. */
  isDispatchAllowed(): boolean { return this.dispatchDeniedReason() === undefined; }

  /** Whether an agent record belongs to the given session/host context. */
  ownsAgent(id: string, ctx: ExtensionContext | undefined): boolean {
    const owner = this.agentOwners.get(id);
    if (!owner) return false;
    const key = this.ownerKey(ctx);
    return Boolean(key && key === owner);
  }

  /** Fence new work before aborting or tearing down the current runtime. */
  stopDispatch(): void { this.dispatchEnabled = false; }
  enableDispatch(): void { this.dispatchEnabled = true; this.drainQueue(); }

  /** Forge mode requires a durable ledger before any spawn/start/resume. */
  setPersistenceRequired(required: boolean): void { this.persistenceRequired = required; }
  setDispatchGuard(guard: (() => DispatchGuardResult) | undefined): void { this.dispatchGuard = guard; }
  setSpawnPolicy(policy: ((info: SpawnPolicyInfo) => SpawnPolicyResult) | undefined): void { this.spawnPolicy = policy; }
  setPersistenceFailureHandler(handler: ((error: unknown) => void) | undefined): void { this.onPersistenceFailure = handler; }

  private dispatchDeniedReason(): string | undefined {
    if (!this.dispatchEnabled) return "Dispatch is disabled";
    if (this.persistenceRequired && !this.persistence) return "durable ledger is unavailable";
    if (this.dispatchGuard) {
      const result = this.dispatchGuard();
      if (result === false) return "runtime gate rejected dispatch";
      if (typeof result === "string") { if (result) return result; }
      else if (result && typeof result === "object" && !result.ok) return result.reason ?? "runtime gate rejected dispatch";
    }
    return undefined;
  }

  private turnBudgetError(): string | undefined {
    const max = this.sessionLimits.maxTotalTurnsPerSession;
    if (max !== undefined && this.sessionUsage.totalTurns >= max) {
      return `${SESSION_TURN_LIMIT_PREFIX} (${this.sessionUsage.totalTurns}/${max})`;
    }
  }

  private assertTurnBudget(): void {
    const reason = this.turnBudgetError();
    if (reason) throw new Error(reason);
  }

  private assertDispatchAllowed(): void {
    const reason = this.dispatchDeniedReason();
    if (reason) throw new Error(`Forge runtime not ready: ${reason}`);
  }

  private reportPersistenceFailure(error: unknown): void {
    try { this.onPersistenceFailure?.(error); } catch { /* degrade callback must not throw */ }
  }

  private persistence?: { ledger: ForgeLedger; runId: string; generation: number };
  private deliveries = new Map<string, { runId: string; receiptId: string; toolName: string; token: string }>();
  /** Permission/owner snapshot captured when a background Worker is queued. */
  private queuedPermissions = new Map<string, QueuedPermissionSnapshot>();
  /** Shared background capacity seats held by approved background commands. */
  private backgroundCommandSeats = new Map<string, { kind?: ConcurrencyKind; root?: string; requestId: string; worker?: string; cwd?: string }>();
  private backgroundSeatSeq = 0;
  /**
   * Active durable attempt claims tracked for conflict admission. Entries are
   * pruned when the attempt is confirmed stopped; unresolved observations keep
   * their protection.
   */
  private activeAttemptClaims = new Map<string, {
    ledger: ForgeLedger;
    claims: Claim[];
    scopeRoot?: string;
    unknownWrite: boolean;
    autoTask: boolean;
  }>();
  private ownerStopListeners = new Set<(ownerId: string, reason: string) => void>();
  /** Per-record attempt tokens; a resumed/replaced worker ID gets a new token. */
  private attemptTokens = new WeakMap<object, string>();
  private attemptTokenSeq = 0;
  /** Retained attempt identity even after completed records are cleaned up. */
  private attemptHistory = new Map<string, BackgroundAttemptHistory>();
  /** Last observed role authorization state and its monotonic generation. */
  private roleAuthObservations = new Map<string, BackgroundRoleObservation>();
  private roleAuthEpochs = new Map<string, number>();

  delivery(toolCallId: string, toolName: string, receiptId: string): { forgeReceipt: { token: string } } | undefined {
    const p = this.persistence;
    if (!p || p.ledger.pendingReceipt(p.runId, receiptId) === undefined) return undefined;
    const token = crypto.randomUUID();
    this.deliveries.set(toolCallId, { runId: p.runId, receiptId, toolName, token });
    return { forgeReceipt: { token } };
  }

  observeDelivery(message: { role: string; toolCallId?: string; toolName?: string; details?: any; isError?: boolean }): void {
    if (message.role !== "toolResult" || message.isError || !message.toolCallId) return;
    const delivery = this.deliveries.get(message.toolCallId);
    const p = this.persistence;
    if (!delivery || !p || p.runId !== delivery.runId || message.toolName !== delivery.toolName || message.details?.forgeReceipt?.token !== delivery.token) return;
    p.ledger.ack(delivery.receiptId, delivery.runId);
    this.deliveries.delete(message.toolCallId);
  }
  private durable = new Map<string, DurableAttemptState>();

  private noteUncertainty(d: DurableAttemptState, message: string): void {
    d.uncertainty ??= message;
    d.terminalBackgroundUncertaintyOnly = false;
  }

  private noteTerminalBackgroundUncertainty(d: DurableAttemptState, message: string): void {
    if (d.uncertainty !== undefined) return;
    d.uncertainty = message;
    d.terminalBackgroundUncertaintyOnly = true;
  }

  private trackDurableTool(id: string, activity: ToolActivity): void {
    const d = this.durable.get(id);
    if (!d) return;
    // In-process messaging cannot leave an external writer. Still require paired
    // lifecycle events: answering a question alone never proves a Worker stopped.
    const safe = ["read", "grep", "find", "ls", "write", "edit"].includes(activity.toolName) ||
      (activity.coordinatorPort === true && ["respond_to_coordinator", "ask_coordinator"].includes(activity.toolName));
    const bash = activity.toolName === "bash";
    if (!safe && !bash) this.noteUncertainty(d, `Unbounded or external tool observed: ${activity.toolName}`);
    if (!activity.toolCallId) { this.noteUncertainty(d, `Tool event lacks call identity: ${activity.toolName}`); return; }
    if (activity.type === "start") {
      if (bash) {
        try { d.ledger.recordBashLifecycle(id, { toolCallId: activity.toolCallId, phase: "started", status: "running" }); }
        catch { /* lifecycle diagnostics must not block tool execution */ }
      }
      if (d.seenToolCallIds.has(activity.toolCallId)) {
        this.noteUncertainty(d, `Duplicate tool call identity in attempt: ${activity.toolCallId}`);
      } else {
        d.seenToolCallIds.add(activity.toolCallId);
      }
      if (d.active.has(activity.toolCallId)) this.noteUncertainty(d, "Duplicate tool start event");
      d.active.set(activity.toolCallId, activity.toolName);
    } else {
      const activeName = d.active.get(activity.toolCallId);
      if (activeName !== activity.toolName) {
        // The SDK can emit an error end without an execution-start when a
        // tool_call gate explicitly blocked it. It is a no-launch observation,
        // not evidence of an external writer; unmarked/missing ends stay unknown.
        if (!(bash && activity.error === true && activeName === undefined)) {
          this.noteUncertainty(d, "Unmatched tool end event");
        } else {
          try {
            d.ledger.recordBashLifecycle(id, {
              toolCallId: activity.toolCallId,
              phase: "settled",
              status: "rejected",
              rootExitObserved: false,
              reason: "tool call ended with SDK error before execution-start",
            });
          } catch { /* diagnostic only */ }
        }
      } else {
        d.active.delete(activity.toolCallId);
        // A tool end notification alone never proves a Bash call stopped
        // writing. A Forge-owned foreground root exit settlement or a tracked
        // background-task lifecycle receipt accounts for this exact call.
        if (bash) {
          const evidence = d.bashSettlementEvidence.get(activity.toolCallId);
          if (evidence) {
            d.bashSettlementEvidence.delete(activity.toolCallId);
            try {
              d.ledger.recordBashLifecycle(id, {
                toolCallId: activity.toolCallId,
                phase: "settled",
                status: evidence.toolError ? "failed" : "completed",
                exitCode: evidence.exitCode,
                rootExitObserved: true,
                reason: evidence.stopRequested ? "stop requested; root exit observed" : undefined,
              });
            } catch { /* diagnostic only; attempt settlement remains authoritative */ }
          } else if (!d.backgroundBashTasks.has(activity.toolCallId)) {
            this.noteUncertainty(d, `Unbounded or external tool observed: ${activity.toolName}`);
          }
        }
      }
    }
  }

  private observeTrustedBashSettlement(id: string, d: DurableAttemptState, evidence: TrustedForegroundBashSettlement): void {
    if (this.durable.get(id) !== d || d.settled) return;
    if (!evidence || typeof evidence !== "object" || evidence.attemptId !== d.trustedAttemptId) {
      this.noteUncertainty(d, "Trusted foreground Bash settlement does not match the current attempt");
      return;
    }
    if (
      evidence.owner !== "forge" ||
      evidence.foreground !== true ||
      evidence.bounded !== true ||
      evidence.terminal !== "settled" ||
      evidence.unknown !== false ||
      evidence.rootExitObserved !== true ||
      typeof evidence.degraded !== "boolean" ||
      (evidence.treeProof !== "none" && evidence.treeProof !== "enforced-boundary") ||
      typeof evidence.treeReclaimed !== "boolean" ||
      (evidence.treeProof === "enforced-boundary" && evidence.treeReclaimed !== true) ||
      (evidence.treeProof === "none" && evidence.treeReclaimed === true) ||
      typeof evidence.exitCode !== "number" ||
      !Number.isInteger(evidence.exitCode) ||
      typeof evidence.toolError !== "boolean"
    ) {
      this.noteUncertainty(d, "Untrusted foreground Bash settlement evidence");
      return;
    }
    if (typeof evidence.toolCallId !== "string" || !evidence.toolCallId) {
      this.noteUncertainty(d, "Trusted foreground Bash settlement lacks tool call identity");
      return;
    }
    // A replayed/terminated call identity, even if reused after an end event,
    // can never become trusted again in this attempt.
    if (d.active.get(evidence.toolCallId) !== "bash") {
      this.noteUncertainty(d, "Trusted foreground Bash settlement did not match an active Bash call");
      return;
    }
    if (d.trustedBashSettlements.has(evidence.toolCallId)) {
      this.noteUncertainty(d, "Duplicate trusted foreground Bash settlement");
      return;
    }
    d.trustedBashSettlements.add(evidence.toolCallId);
    d.bashSettlementEvidence.set(evidence.toolCallId, structuredClone(evidence));
  }

  private observeBackgroundTask(id: string, d: DurableAttemptState, event: TrustedBackgroundTaskEvent): void {
    if (this.durable.get(id) !== d) return;
    if (!event || typeof event !== "object" ||
        typeof event.toolCallId !== "string" || !event.toolCallId ||
        typeof event.taskId !== "string" || !event.taskId ||
        typeof event.status !== "string") {
      this.noteUncertainty(d, "Untrusted background Bash lifecycle evidence");
      return;
    }
    if (event.phase === "started") {
      if (d.backgroundBashTasks.has(event.toolCallId)) {
        this.noteUncertainty(d, `Duplicate trusted background Bash task identity: ${event.toolCallId}`);
        return;
      }
      if (d.settled || d.active.get(event.toolCallId) !== "bash") {
        this.noteUncertainty(d, "Trusted background Bash task start did not match an active Bash call");
        return;
      }
      d.backgroundBashTasks.set(event.toolCallId, {
        taskId: event.taskId,
        status: event.status,
      });
      return;
    }
    if (event.phase !== "settled") {
      this.noteUncertainty(d, "Untrusted background Bash lifecycle phase");
      return;
    }
    const tracked = d.backgroundBashTasks.get(event.toolCallId);
    if (!tracked || tracked.taskId !== event.taskId) {
      // A stale/foreign terminal event is diagnosed for this attempt only and
      // never attributed to another call.
      this.noteUncertainty(d, "Background Bash task settlement did not match a tracked task");
      return;
    }
    const alreadyTerminal = tracked.status !== "running" && tracked.status !== "stopping";
    if (alreadyTerminal) {
      this.noteUncertainty(d, `Duplicate background Bash task settlement: ${event.taskId}`);
      return;
    }
    tracked.status = event.status;
    tracked.reason = event.reason;
    tracked.stopRequested = event.stopRequested;
    tracked.rootExitObserved = event.rootExitObserved;
    if (event.status === "lost" || event.status === "unknown") {
      this.noteTerminalBackgroundUncertainty(d, `Background Bash task ${event.taskId} ${event.status}${event.reason ? `: ${event.reason}` : ""}`);
    }
    // A Worker may finish before an independently running background task.
    // Reconcile its durable attempt once the observed lifecycle becomes
    // terminal, without re-dispatching or claiming whole-tree quiescence.
    if (d.settled) this.reconcileSettledBackgroundTasks(id, d);
  }

  private terminalBackgroundEvidence(tasks: Array<{ taskId: string; status: string; reason?: string }>): string {
    return tasks.map(task =>
      `Background Bash task ${task.taskId} ${task.status}${task.reason ? `: ${task.reason}` : ""}`).join("; ") +
      "; affected task was not reported completed; recovery: inspect the child session, processes and claimed paths before retrying; no whole-tree stop proof claimed";
  }

  private reconcileSettledBackgroundTasks(id: string, d: DurableAttemptState): void {
    const tasks = [...d.backgroundBashTasks.values()];
    const active = tasks.filter(task => task.status === "running" || task.status === "stopping");
    const uncertain = tasks.filter(task => task.status === "lost" || task.status === "unknown");
    if (active.length > 0) {
      try {
        d.ledger.retainForObservation(id, `Background Bash task(s) still running: ${active.map(task => task.taskId).join(", ")}`);
      } catch { /* persistence failure already handled elsewhere */ }
      return;
    }
    if (uncertain.length > 0) {
      if (d.terminalBackgroundUncertaintyOnly && d.active.size === 0) {
        try {
          d.ledger.releaseClaims(id, this.terminalBackgroundEvidence(uncertain));
          this.activeAttemptClaims.delete(id);
        } catch { /* unresolved durable state stays visible for reconciliation */ }
      } else {
        try {
          d.ledger.retainForObservation(id, d.uncertainty ?? uncertain.map(task =>
            `Background Bash task ${task.taskId} ${task.status}${task.reason ? `: ${task.reason}` : ""}`).join("; "));
        } catch { /* visible diagnostic is retained */ }
      }
      return;
    }
    if (!d.uncertainty && d.active.size === 0) {
      try {
        d.ledger.confirmStopped(id, "Background Bash task lifecycle settled; root task states observed, no whole-tree stop proof claimed");
        this.activeAttemptClaims.delete(id);
      } catch { /* unresolved durable state stays for reconciliation */ }
    }
  }

  setPersistence(ledger: ForgeLedger, runId: string, generation: number): void {
    this.persistence = { ledger, runId, generation };
  }
  clearPersistence(): void { this.persistence = undefined; this.deliveries.clear(); }

  /**
   * Compatibility no-op: the legacy sticky foreground-shell workspace lock
   * was removed. Foreground root exit settles precisely; background stop/cancel
   * reports observed state through task lifecycle instead of a permanent probe.
   */
  setUnconfirmedShellProbe(_probe: ((cwd: string) => boolean) | undefined): void {}

  /** Observe explicit/owner cancellation so dependent background commands can stop. */
  onOwnerStopped(listener: (ownerId: string, reason: string) => void): () => void {
    this.ownerStopListeners.add(listener);
    return () => this.ownerStopListeners.delete(listener);
  }

  private notifyOwnerStopped(ownerId: string, reason: string): void {
    for (const listener of [...this.ownerStopListeners]) {
      try { listener(ownerId, reason); } catch { /* listeners must not break cancellation */ }
    }
  }

  private seatListener?: () => void;
  setBackgroundSeatListener(listener: () => void) { this.seatListener = listener; }
  private backgroundSeatReleased(kind: ConcurrencyKind = "agent") {
    this.drainQueue();
    if (!this.getConcurrency(kind).full) this.seatListener?.();
    for (const notify of [...this.concurrencyListeners]) notify();
  }

  private resolver?: ConcurrencyResolver;
  private readonly concurrencyListeners = new Set<() => void>();
  onConcurrencyChanged(listener: () => void) {
    this.concurrencyListeners.add(listener);
    return () => this.concurrencyListeners.delete(listener);
  }
  private readonly liveSeats = new Map<string, { kind: ConcurrencyKind; root?: string; running: boolean }>();

  /** The extension binds this synchronous resolver to the current session. */
  setConcurrencyResolver(resolve?: ConcurrencyResolver) {
    this.resolver = resolve;
    this.refreshConcurrency();
  }

  refreshConcurrency() {
    this.drainQueue();
    this.seatListener?.();
    for (const notify of [...this.concurrencyListeners]) notify();
  }

  private category(options: SpawnOptions): ConcurrencyKind {
    const a = options.workflowAdmission;
    if (!a) return options.cooperation?.method ?? "agent";
    return a.dynamic ? "dynamic" : workflowKind(JSON.parse(a.expectedWorkflowState));
  }

  workerSeatHeld(id: string, kind: ConcurrencyKind): boolean {
    return this.liveSeats.has(id) || Boolean(this.persistence?.ledger.activeSeats(this.persistence.runId, kind).some(row => row.id === id));
  }

  getConcurrency(kind: ConcurrencyKind, root?: string) {
    const p = this.persistence;
    const session = p && root ? p.ledger.runInfo(p.runId)?.parent_session : undefined;
    const override = p && session && root ? p.ledger.runConcurrency(p.runId, session, root) : undefined;
    const resolved: ConcurrencyResolution = this.resolver?.(kind, override) ?? (override !== undefined
      ? { value: override, source: "run" } : { value: this.maxConcurrent, source: "builtin" });
    if (!validLimit(resolved.value)) throw new Error("invalid concurrency limit");
    // Union by dispatch ID: a staged batch is already in SQLite before publication.
    const ids = new Map<string, string | undefined>();
    if (p) for (const row of p.ledger.activeSeats(p.runId, kind)) ids.set(row.id, row.root);
    let starting = 0, running = 0, commands = 0;
    for (const [id, seat] of this.liveSeats) if (seat.kind === kind) {
      ids.set(id, seat.root);
      if (seat.running) running++; else starting++;
    }
    for (const [id, seat] of this.backgroundCommandSeats) if ((seat.kind ?? "agent") === kind) {
      ids.set(seat.root ? seat.requestId : id, seat.root);
      commands++;
    }
    const active = ids.size;
    const local = root ? [...ids.values()].filter(r => r === root).length : active;
    const full = resolved.value !== "unlimited" && active >= resolved.value;
    return { kind, root, ...resolved, active, local, starting, running, commands, full,
      waitReason: full ? `capacity limit reached (${active}/${resolved.value} active)` : undefined };
  }

  getRunConcurrency(session: string, root: string) {
    const p = this.persistence;
    if (!p) throw new Error("missing concurrency owner");
    const state = p.ledger.concurrencyOwner(p.runId, session, root);
    const kind = workflowKind(state);
    const capacity = this.getConcurrency(kind, root);
    // Dynamic's outer swarm is a template, not its runtime queue. A stage
    // can be in flight, not yet expanded, or instantiated more than once.
    if (kind === "dynamic") {
      const checkpoint = p.ledger.dynamicCheckpoint(p.runId, root);
      if (!checkpoint) throw new Error("missing Dynamic checkpoint");
      const { snapshot } = JSON.parse(checkpoint.checkpoint) as { snapshot: DynamicRoot<{ engine: EngineState; children: Record<string, SwarmLedger> }> };
      const { state: live, definition: { preview } } = snapshot;
      const waiting = Object.values(live.engine.instances).flatMap(instance => {
        const intent = instance.intent;
        if (instance.state !== "pending" || intent?.step.op !== "stage") return [];
        const child = live.children[intent.key];
        if (!child) return [];
        return readyChildren(preview.bindings.groups[intent.step.group], child).map(task => ({
          id: `${intent.key}:${task.id}`, reason: task.waitReason ?? capacity.waitReason,
        }));
      });
      return { ...capacity, session, programSeats: preview.program.limits.parallel, waiting };
    }
    const waiting = state.swarm?.tasks.filter(t => t.state === "ready" || t.waitReason).map(t => ({ id: t.id, reason: t.waitReason })) ?? [];
    return { ...capacity, session, programSeats: state.swarm?.seats, waiting };
  }

  setRunConcurrency(session: string, root: string, value?: ConcurrencyLimit) {
    const p = this.persistence;
    if (!p || this.getActiveAgentId()) throw new Error("missing concurrency owner");
    p.ledger.setRunConcurrency(p.runId, p.generation, session, root, value);
    this.refreshConcurrency();
    return this.getRunConcurrency(session, root);
  }

  /** Compatibility view for ordinary background commands. */
  getBackgroundCapacity() {
    const { active, value: max, running, starting, commands } = this.getConcurrency("agent");
    return { active, max, running, starting, commands };
  }

  private static pathsOverlap(a: string, b: string): boolean {
    return a === b
      || a.startsWith(b.endsWith("/") ? b : `${b}/`)
      || b.startsWith(a.endsWith("/") ? a : `${a}/`);
  }

  private static pathInside(child: string, root: string): boolean {
    return child === root || child.startsWith(root.endsWith("/") ? root : `${root}/`);
  }

  /** Normalize declared claim paths for overlap checks; an invalid path must never bypass protection. */
  private static claimPathForOverlap(input: string): string {
    try {
      return canonicalClaimPath(input);
    } catch {
      return input.replace(/\\/g, "/").replace(/\/$/, "") || "/";
    }
  }

  private newAttemptToken(): string {
    this.attemptTokenSeq++;
    return `attempt-${this.attemptTokenSeq}-${randomUUID().slice(0, 8)}`;
  }

  private assignAttemptToken(record: AgentRecord, statusOverride?: string): string {
    const prior = this.attemptHistory.get(record.id);
    const token = this.newAttemptToken();
    this.attemptTokens.set(record as object, token);
    const owner = this.agentOwners.get(record.id);
    this.attemptHistory.set(record.id, {
      token,
      attemptNumber: (prior?.attemptNumber ?? 0) + 1,
      status: statusOverride ?? record.status,
      type: record.type,
      ...(owner ? { ownerKey: owner } : {}),
      ...(record.parentId ? { parentId: record.parentId } : {}),
      ...(record.roleSnapshot?.digest ? { snapshotDigest: record.roleSnapshot.digest } : {}),
      updatedAt: Date.now(),
    });
    return token;
  }

  private attemptTokenFor(record: AgentRecord): string {
    return this.attemptTokens.get(record as object) ?? this.assignAttemptToken(record);
  }

  private rotateAttemptToken(record: AgentRecord, statusOverride?: string): string {
    return this.assignAttemptToken(record, statusOverride);
  }

  /** Current parent-ID chain for a worker attempt (record or retained history). */
  private currentAncestorIds(workerId: string): string[] {
    const record = this.agents.get(workerId);
    const history = this.attemptHistory.get(workerId);
    let cursor = record?.parentId ?? history?.parentId;
    const result: string[] = [];
    const seen = new Set<string>([workerId]);
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      result.push(cursor);
      const parent = this.agents.get(cursor);
      const parentHistory = this.attemptHistory.get(cursor);
      cursor = parent?.parentId ?? parentHistory?.parentId;
    }
    return result;
  }

  private syncAttemptHistory(record: AgentRecord, statusOverride?: string): void {
    const token = this.attemptTokens.get(record as object);
    if (!token) {
      this.assignAttemptToken(record, statusOverride);
      return;
    }
    const prior = this.attemptHistory.get(record.id);
    // A stale record must never overwrite a newer attempt that reused its ID.
    if (prior && prior.token !== token) return;
    const owner = this.agentOwners.get(record.id);
    const preservedStatus = prior && prior.token === token && prior.status === "superseded"
      ? "superseded"
      : undefined;
    this.attemptHistory.set(record.id, {
      token,
      attemptNumber: prior?.attemptNumber ?? 1,
      status: statusOverride ?? preservedStatus ?? record.status,
      type: record.type,
      ...(owner ? { ownerKey: owner } : {}),
      ...(record.parentId ? { parentId: record.parentId } : {}),
      ...(record.roleSnapshot?.digest ? { snapshotDigest: record.roleSnapshot.digest } : {}),
      updatedAt: Date.now(),
    });
  }

  private backgroundRoleState(type: string): BackgroundRoleObservation {
    try {
      const cfg = getAgentConfig(type);
      if (!cfg) return { ok: false, bashAllowed: false, reason: `role "${type}" is unavailable` };
      if (cfg.enabled === false) return { ok: false, bashAllowed: false, reason: `role "${type}" is disabled`, configRef: cfg };
      if (this.roleRegistryReady() && !this.roleAvailable(type)) {
        return { ok: false, bashAllowed: false, reason: `role "${type}" is unavailable or disabled`, configRef: cfg };
      }
      const base = getConfig(type);
      const rawTools = cfg.builtinToolNames ?? base.builtinToolNames ?? [];
      const disallowed = new Set(cfg.disallowedTools ?? []);
      const tools = [...new Set(rawTools.filter(name => !disallowed.has(name)))].sort();
      const payload = {
        name: cfg.name,
        enabled: cfg.enabled ?? true,
        tools,
        extensions: cfg.extensions ?? null,
        skills: cfg.skills ?? null,
        model: cfg.model ?? null,
        thinking: cfg.thinking ?? null,
        maxTurns: cfg.maxTurns ?? null,
        isolation: cfg.isolation ?? null,
        promptMode: cfg.promptMode,
        systemPrompt: cfg.systemPrompt ?? "",
      };
      return {
        ok: true,
        fingerprint: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        bashAllowed: tools.includes("bash"),
        configRef: cfg,
      };
    } catch (error) {
      return { ok: false, bashAllowed: false, reason: `role "${type}" could not be verified: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  /**
   * Observe role authorization state and advance its generation on any
   * revocation or reconfiguration. Once revoked, restoring the old role
   * configuration does not revive earlier approvals.
   */
  private observeRoleAuthorization(type: string): BackgroundRoleObservation & { epoch: number } {
    const current = this.backgroundRoleState(type);
    const prev = this.roleAuthObservations.get(type);
    let epoch = this.roleAuthEpochs.get(type) ?? 0;
    if (prev) {
      const changed = prev.configRef !== current.configRef
        || prev.ok !== current.ok
        || prev.fingerprint !== current.fingerprint
        || prev.bashAllowed !== current.bashAllowed;
      if (changed) epoch++;
    }
    this.roleAuthEpochs.set(type, epoch);
    this.roleAuthObservations.set(type, current);
    return { ...current, epoch };
  }

  private backgroundAuthDigest(parts: {
    project: string;
    sessionId: string;
    worker?: string;
    workerType?: string;
    workerAttempt?: string;
    ancestors: string[];
    ancestorAttempts: string[];
    roleFingerprint?: string;
    roleEpoch?: number;
    snapshotDigest?: string;
  }): string {
    return createHash("sha256").update(JSON.stringify({
      project: parts.project,
      sessionId: parts.sessionId,
      worker: parts.worker ?? null,
      workerType: parts.workerType ?? null,
      workerAttempt: parts.workerAttempt ?? null,
      ancestors: parts.ancestors,
      ancestorAttempts: parts.ancestorAttempts,
      roleFingerprint: parts.roleFingerprint ?? null,
      roleEpoch: parts.roleEpoch ?? null,
      snapshotDigest: parts.snapshotDigest ?? null,
      generation: this.persistence?.generation ?? null,
    })).digest("hex");
  }

  /**
   * Live owning permission owner for a background request. Worker requests
   * walk to the root main context so trust comes from that owner, not the
   * Worker execution/worktree cwd; main requests use the supplied context.
   */
  resolveBackgroundPermissionOwner(input: { ctx: ExtensionContext; worker?: string }): LivePermissionOwner {
    if (input.worker) {
      const record = this.agents.get(input.worker);
      if (!record) return {};
      return this.permissionOwnerFor(record, input.ctx);
    }
    return this.permissionOwnerFor({ id: "" } as AgentRecord, input.ctx);
  }

  /** Revalidate requester identity, role and Bash permission without reserving anything. */
  inspectBackgroundRequester(ctx: ExtensionContext, worker?: string): BackgroundRequesterInspection {
    try {
      const denied = this.dispatchDeniedReason();
      if (denied) return { ok: false, code: "dispatch", reason: `Forge runtime not ready: ${denied}` };
      const sessionId = ctx?.sessionManager?.getSessionId?.();
      if (typeof sessionId !== "string" || !sessionId.trim()) {
        return { ok: false, code: "identity", reason: "session identity unavailable" };
      }
      if (!ctx || typeof ctx.cwd !== "string" || !ctx.cwd.trim()) {
        return { ok: false, code: "identity", reason: "project directory unavailable" };
      }
      const project = canonicalClaimPath(ctx.cwd);
      let workerType: string | undefined;
      let workerAttempt: string | undefined;
      let ancestors: string[] = [];
      let ancestorAttempts: string[] = [];
      let roleFingerprint: string | undefined;
      let roleEpoch: number | undefined;
      let snapshotDigest: string | undefined;
      if (worker !== undefined && worker !== null && worker !== "") {
        const record = this.agents.get(worker);
        if (!record) return { ok: false, code: "identity", reason: "worker attempt is unavailable" };
        if (record.status !== "running") return { ok: false, code: "identity", reason: `worker is not running (${record.status})` };
        const owner = this.agentOwners.get(worker);
        const expectedOwner = this.ownerKey(ctx);
        if (!expectedOwner || !owner || owner !== expectedOwner) {
          return { ok: false, code: "identity", reason: "worker ownership changed" };
        }
        const role = this.observeRoleAuthorization(record.type);
        if (!role.ok) return { ok: false, code: "role", reason: role.reason ?? `role "${record.type}" is unavailable` };
        if (!role.bashAllowed) return { ok: false, code: "permission", reason: `role "${record.type}" is not allowed to run Bash` };
        const snapshot = record.roleSnapshot;
        if (snapshot) {
          if (snapshot.enabled === false) return { ok: false, code: "role", reason: `role "${record.type}" is disabled in its captured snapshot` };
          if (snapshot.tools && snapshot.tools.length > 0 && !snapshot.tools.includes("bash")) {
            return { ok: false, code: "permission", reason: `role "${record.type}" snapshot does not allow Bash` };
          }
          if (snapshot.deniedTools?.includes("bash")) {
            return { ok: false, code: "permission", reason: `role "${record.type}" snapshot denies Bash` };
          }
          snapshotDigest = snapshot.digest;
        }
        workerType = record.type;
        workerAttempt = this.attemptTokenFor(record);
        roleFingerprint = role.fingerprint;
        roleEpoch = role.epoch;
        let cursor = record.parentId;
        const seen = new Set<string>([record.id]);
        while (cursor && !seen.has(cursor)) {
          seen.add(cursor);
          const parentRecord = this.agents.get(cursor);
          const parentHistory = this.attemptHistory.get(cursor);
          const parentToken = parentRecord ? this.attemptTokenFor(parentRecord) : parentHistory?.token;
          if (!parentToken) {
            return { ok: false, code: "identity", reason: `parent attempt identity unavailable (${cursor})` };
          }
          ancestors.push(cursor);
          ancestorAttempts.push(parentToken);
          cursor = parentRecord?.parentId ?? parentHistory?.parentId;
        }
      }
      const authDigest = this.backgroundAuthDigest({
        project,
        sessionId,
        worker,
        workerType,
        workerAttempt,
        ancestors,
        ancestorAttempts,
        roleFingerprint,
        roleEpoch,
        snapshotDigest,
      });
      return {
        ok: true,
        value: {
          sessionId,
          project,
          ...(worker ? { worker } : {}),
          ...(workerType ? { workerType } : {}),
          ...(workerAttempt ? { workerAttempt } : {}),
          ...(ancestorAttempts.length ? { ancestorAttempts } : {}),
          ...(roleEpoch !== undefined ? { roleEpoch } : {}),
          ancestors,
          ...(roleFingerprint ? { roleFingerprint } : {}),
          authDigest,
        },
      };
    } catch (error) {
      return { ok: false, code: "identity", reason: `requester identity could not be verified: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private backgroundConflict(cwdCanonical: string, requesterWorker?: string): string | undefined {
    for (const [dispatchId, entry] of [...this.activeAttemptClaims]) {
      // The requesting attempt's own claims are the scope it already owns; it
      // may start a build there. Conflicts with any other active attempt stay.
      if (requesterWorker && dispatchId === requesterWorker) continue;
      let stopped = 0;
      try { stopped = Number(entry.ledger.getAttempt(dispatchId).stopped ?? 0); } catch { stopped = 0; }
      if (stopped === 1) {
        this.activeAttemptClaims.delete(dispatchId);
        continue;
      }
      const otherWrites = entry.claims.filter(c => c.mode !== "read");
      if (otherWrites.some(c => AgentManager.pathsOverlap(cwdCanonical, AgentManager.claimPathForOverlap(c.path)))) {
        return `resource conflict with active attempt ${dispatchId}`;
      }
      // Unknown-write automatic tasks protect their whole workspace root;
      // overlap (parent/child), not string equality, decides the conflict.
      if (entry.unknownWrite && entry.autoTask && entry.scopeRoot && AgentManager.pathsOverlap(cwdCanonical, entry.scopeRoot)) {
        return `resource conflict with active automatic task ${dispatchId}`;
      }
    }
    return undefined;
  }

  /** Reverse admission: later protected/automatic claims must see running background commands. */
  private backgroundConflictForReservation(
    claims: Claim[],
    scopeRoot: string | undefined,
    unknownWrite: boolean,
    autoTask: boolean,
  ): string | undefined {
    const newWrites = claims.filter(c => c.mode !== "read");
    if (newWrites.length === 0 && !(unknownWrite && autoTask)) return undefined;
    const scopeCanonical = scopeRoot ? AgentManager.claimPathForOverlap(scopeRoot) : undefined;
    for (const [seatId, seat] of [...this.backgroundCommandSeats]) {
      if (!seat.cwd) continue;
      if (newWrites.some(c => AgentManager.pathsOverlap(AgentManager.claimPathForOverlap(c.path), seat.cwd!))) {
        return `resource conflict with background command ${seatId}`;
      }
      // Unknown-write automatic tasks must not overlap an approved background
      // command's workspace (parent/child), not just an exact match.
      if (unknownWrite && autoTask && scopeCanonical && AgentManager.pathsOverlap(scopeCanonical, seat.cwd)) {
        return `resource conflict with background command ${seatId}`;
      }
    }
    return undefined;
  }

  /**
   * Atomically revalidate requester, capacity, foreground uncertainty and
   * existing claims, then reserve one shared background command seat.
   */
  admitBackgroundCommand(input: { dynamicRoot?: string; ctx: ExtensionContext; worker?: string; cwd: string; requestId: string }): BackgroundCommandAdmission {
    const inspect = this.inspectBackgroundRequester(input.ctx, input.worker);
    if (!inspect.ok) return inspect;
    const requester = inspect.value;
    let cwdCanonical: string;
    try {
      cwdCanonical = canonicalClaimPath(input.cwd);
    } catch (error) {
      return { ok: false, code: "identity", reason: `background cwd is invalid: ${error instanceof Error ? error.message : String(error)}` };
    }
    // Protected marks placed under this project must match the requester's
    // project; an isolated worker may also build inside its own worktree.
    let cwdAllowed = AgentManager.pathInside(cwdCanonical, requester.project);
    if (!cwdAllowed && input.worker) {
      const worktree = this.agents.get(input.worker)?.worktree?.path;
      if (worktree) {
        try {
          const worktreeCanonical = canonicalClaimPath(worktree);
          cwdAllowed = AgentManager.pathInside(cwdCanonical, worktreeCanonical);
        } catch { /* invalid worktree path cannot authorize a cwd */ }
      }
    }
    if (!cwdAllowed) {
      return { ok: false, code: "identity", reason: "background cwd is outside the owning project" };
    }
    const capacity = this.getConcurrency(input.dynamicRoot ? "dynamic" : "agent", input.dynamicRoot);
    if (capacity.full) {
      return {
        ok: false,
        code: "capacity",
        reason: capacity.waitReason!,
      };
    }
    const conflict = this.backgroundConflict(cwdCanonical, input.worker);
    if (conflict) return { ok: false, code: "conflict", reason: conflict };
    const seatId = `bg-seat-${++this.backgroundSeatSeq}`;
    this.backgroundCommandSeats.set(seatId, {
      requestId: input.requestId,
      ...(input.dynamicRoot ? { kind: "dynamic" as const, root: input.dynamicRoot } : {}),
      ...(input.worker ? { worker: input.worker } : {}),
      cwd: cwdCanonical,
    });
    let released = false;
    const release = () => {
      if (released) return false;
      released = true;
      const removed = this.backgroundCommandSeats.delete(seatId);
      if (removed) this.backgroundSeatReleased(input.dynamicRoot ? "dynamic" : "agent");
      return removed;
    };
    return { ok: true, seatId, requester, release };
  }

  /**
   * Adopt an already-running foreground command that reached its wait deadline.
   * It reserves a shared seat for conflict/visibility but does not re-run the
   * approval dialog or treat capacity as a reason to kill already-running work.
   */
  adoptBackgroundCommand(input: { ctx: ExtensionContext; worker?: string; cwd: string; requestId: string }): BackgroundCommandAdmission {
    const inspect = this.inspectBackgroundRequester(input.ctx, input.worker);
    if (!inspect.ok) return inspect;
    const requester = inspect.value;
    let cwdCanonical: string;
    try {
      cwdCanonical = canonicalClaimPath(input.cwd);
    } catch (error) {
      return { ok: false, code: "identity", reason: `background cwd is invalid: ${error instanceof Error ? error.message : String(error)}` };
    }
    let cwdAllowed = AgentManager.pathInside(cwdCanonical, requester.project);
    if (!cwdAllowed && input.worker) {
      const worktree = this.agents.get(input.worker)?.worktree?.path;
      if (worktree) {
        try {
          const worktreeCanonical = canonicalClaimPath(worktree);
          cwdAllowed = AgentManager.pathInside(cwdCanonical, worktreeCanonical);
        } catch { /* invalid worktree path cannot authorize a cwd */ }
      }
    }
    if (!cwdAllowed) {
      return { ok: false, code: "identity", reason: "background cwd is outside the owning project" };
    }
    const seatId = `bg-seat-${++this.backgroundSeatSeq}`;
    this.backgroundCommandSeats.set(seatId, {
      requestId: input.requestId,
      ...(input.worker ? { worker: input.worker } : {}),
      cwd: cwdCanonical,
    });
    let released = false;
    const release = () => {
      if (released) return false;
      released = true;
      const removed = this.backgroundCommandSeats.delete(seatId);
      if (removed) this.backgroundSeatReleased();
      return removed;
    };
    return { ok: true, seatId, requester, release };
  }

  /** Revalidate a background command's owner/role/attempt authorization after approval. */
  validateBackgroundAuthorization(input: BackgroundAuthorizationInput): BackgroundAuthorizationResult {
    try {
      const denied = this.dispatchDeniedReason();
      if (denied) return { ok: false, code: "dispatch", reason: `Forge runtime not ready: ${denied}` };
      const sessionId = input.ctx?.sessionManager?.getSessionId?.();
      if (typeof sessionId !== "string" || sessionId !== input.sessionId) {
        return { ok: false, code: "identity", reason: "owning session changed or is unavailable" };
      }
      if (typeof input.ctx?.cwd !== "string" || !input.ctx.cwd.trim()) {
        return { ok: false, code: "identity", reason: "project directory is unavailable" };
      }
      const project = canonicalClaimPath(input.ctx.cwd);
      if (project !== input.project) {
        return { ok: false, code: "identity", reason: "project directory changed" };
      }
      if (input.worker) {
        const record = this.agents.get(input.worker);
        const history = this.attemptHistory.get(input.worker);
        if (!record && !history) {
          return { ok: false, code: "revoked", reason: "worker attempt is no longer available" };
        }
        const currentToken = record ? this.attemptTokenFor(record) : history!.token;
        const currentHistory = this.attemptHistory.get(input.worker) ?? history;
        const attemptNumber = currentHistory?.token === currentToken
          ? currentHistory.attemptNumber
          : (currentHistory?.attemptNumber ?? 1);
        const status = (currentHistory?.token === currentToken ? currentHistory.status : undefined)
          ?? record?.status
          ?? history?.status
          ?? "unknown";
        if (input.workerAttempt !== undefined) {
          if (input.workerAttempt !== currentToken) {
            return { ok: false, code: "revoked", reason: "worker attempt changed after approval" };
          }
        } else if (attemptNumber > 1) {
          return { ok: false, code: "revoked", reason: "worker attempt identity is missing after the worker was resumed or replaced" };
        }
        if (["stopped", "aborted", "error", "superseded"].includes(status)) {
          return { ok: false, code: "revoked", reason: `worker is ${status}` };
        }
        if (input.requireActive && status !== "running") {
          return { ok: false, code: "revoked", reason: `worker attempt is no longer running (${status})` };
        }
        const expectedOwner = this.ownerKey(input.ctx);
        if (record) {
          const owner = this.agentOwners.get(input.worker);
          if (owner && expectedOwner && owner !== expectedOwner) {
            return { ok: false, code: "revoked", reason: "worker ownership changed" };
          }
        } else if (history?.ownerKey && expectedOwner && history.ownerKey !== expectedOwner) {
          return { ok: false, code: "revoked", reason: "worker ownership changed" };
        }
        const effectiveType = input.workerType ?? record?.type ?? history?.type;
        let liveRole: (BackgroundRoleObservation & { epoch: number }) | undefined;
        if (effectiveType) {
          liveRole = this.observeRoleAuthorization(effectiveType);
          if (!liveRole.ok) {
            return { ok: false, code: "revoked", reason: liveRole.reason ?? `role "${effectiveType}" is unavailable or disabled` };
          }
          if (!liveRole.bashAllowed) {
            return { ok: false, code: "revoked", reason: `role "${effectiveType}" is no longer allowed to run Bash` };
          }
          if (input.roleFingerprint && liveRole.fingerprint !== input.roleFingerprint) {
            return { ok: false, code: "revoked", reason: `role "${effectiveType}" changed after approval` };
          }
          if (input.roleEpoch !== undefined) {
            if (input.roleEpoch !== liveRole.epoch) {
              return { ok: false, code: "revoked", reason: "authorization generation changed after approval" };
            }
          } else if (liveRole.epoch > 0) {
            return { ok: false, code: "revoked", reason: "authorization was revoked or changed after approval" };
          }
        }
        const ancestors = input.ancestors ?? [];
        const expectedAncestors = this.currentAncestorIds(input.worker);
        if (expectedAncestors.length !== ancestors.length
          || expectedAncestors.some((id, index) => id !== ancestors[index])) {
          return { ok: false, code: "revoked", reason: "worker ancestry changed after approval" };
        }
        const ancestorTokens: string[] = [];
        for (let i = 0; i < ancestors.length; i++) {
          const ancestorId = ancestors[i];
          const parent = this.agents.get(ancestorId);
          const parentHistory = this.attemptHistory.get(ancestorId);
          const capturedToken = input.ancestorAttempts?.[i];
          if (!parent && !parentHistory) {
            return { ok: false, code: "revoked", reason: `parent attempt ${ancestorId} is no longer available` };
          }
          const parentToken = parent ? this.attemptTokenFor(parent) : parentHistory!.token;
          const currentParentHistory = this.attemptHistory.get(ancestorId) ?? parentHistory;
          const parentAttemptNumber = currentParentHistory?.token === parentToken
            ? currentParentHistory.attemptNumber
            : (currentParentHistory?.attemptNumber ?? 1);
          if (capturedToken !== undefined) {
            if (capturedToken !== parentToken) {
              return { ok: false, code: "revoked", reason: `parent attempt ${ancestorId} changed after approval` };
            }
          } else if (parentAttemptNumber > 1) {
            return { ok: false, code: "revoked", reason: `parent attempt ${ancestorId} identity is missing after reuse` };
          }
          const parentStatus = parent?.status ?? parentHistory?.status ?? "unknown";
          if (["stopped", "aborted", "error", "superseded"].includes(parentStatus)) {
            return { ok: false, code: "revoked", reason: `parent attempt ${ancestorId} is ${parentStatus}` };
          }
          ancestorTokens.push(parentToken);
        }
        if (input.authDigest) {
          const digest = this.backgroundAuthDigest({
            project,
            sessionId,
            worker: input.worker,
            workerType: effectiveType,
            workerAttempt: currentToken,
            ancestors,
            ancestorAttempts: ancestorTokens,
            roleFingerprint: liveRole?.fingerprint,
            roleEpoch: liveRole?.epoch,
            snapshotDigest: record?.roleSnapshot?.digest ?? history?.snapshotDigest,
          });
          if (digest !== input.authDigest) {
            return { ok: false, code: "revoked", reason: "approval binding changed after approval" };
          }
        }
      } else if (input.authDigest) {
        const digest = this.backgroundAuthDigest({
          project,
          sessionId,
          ancestors: [],
          ancestorAttempts: [],
        });
        if (digest !== input.authDigest) {
          return { ok: false, code: "revoked", reason: "approval binding changed after approval" };
        }
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, code: "identity", reason: `authorization could not be verified: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  recoveredResult(id: string): string | undefined {
    return this.persistence?.ledger.pendingReceipt(this.persistence.runId, id);
  }
  acknowledgeRecovered(id: string): void {
    if (this.persistence) this.persistence.ledger.ack(id, this.persistence.runId);
  }
  acknowledgeResult(id: string): void {
    const d = this.durable.get(id);
    if (d) d.ledger.ack(id, d.runId);
  }
  private finishDurable(record: AgentRecord): void {
    const d = this.durable.get(record.id);
    if (!d) return;
    d.settled = true;
    try {
      if (!d.started) {
        const state = d.ledger.getAttempt(record.id).state;
        if (state === "not-started") return;
        d.ledger.notStarted(record.id, d.generation);
        return;
      }
      d.ledger.recordResult(record.id, d.generation, d.childId!, record.id, JSON.stringify({ id: record.id, workerSessionId: d.workerSessionId, type: record.type, description: record.description, status: record.status, result: record.result, error: record.error, outcome: record.outcome, outcomeReason: record.outcomeReason, background: d.background }));
      const backgroundActive = [...d.backgroundBashTasks.values()]
        .filter(task => task.status === "running" || task.status === "stopping");
      const reason = !d.resolved
        ? "Runner did not resolve normally"
        : record.abortController?.signal.aborted || record.status === "aborted" || record.status === "stopped"
          ? "Worker was cancelled or interrupted"
          : d.uncertainty
            ?? (backgroundActive.length
              ? `Background Bash task(s) still running: ${backgroundActive.map(task => task.taskId).join(", ")}`
              : d.active.size ? `Tool calls still active: ${[...d.active.keys()].join(", ")}` : undefined);
      if (reason) {
        const terminalBackground = [...d.backgroundBashTasks.values()]
          .filter(task => task.status === "lost" || task.status === "unknown");
        if (d.terminalBackgroundUncertaintyOnly && terminalBackground.length > 0 &&
            backgroundActive.length === 0 && d.active.size === 0) {
          // The background task is visibly lost/unknown and was not reported
          // completed. Release its resource claims, but keep the attempt
          // unknown so acceptance/rework/automatic redispatch stays denied.
          d.ledger.releaseClaims(record.id, this.terminalBackgroundEvidence(terminalBackground));
          this.activeAttemptClaims.delete(record.id);
        } else {
          d.ledger.retainForObservation(record.id, reason);
        }
      } else {
        const evidence = record.status === "error" ? "Pi idle and not retrying after provider error; " : "";
        d.ledger.confirmStopped(record.id, `${evidence}Runner resolved without cancellation; root Bash exits and background task lifecycles observed, no whole-tree stop proof claimed`);
        this.activeAttemptClaims.delete(record.id);
      }
    } catch (error) {
      // Persistence failure must never look like a normal completion. Retain
      // the durable attempt for reconciliation and degrade the runtime.
      this.reportPersistenceFailure(error);
      throw error;
    }
  }
  private cleanupInterval: ReturnType<typeof setInterval>;
  private onComplete?: OnAgentComplete;
  private onStart?: OnAgentStart;
  private onCompact?: OnAgentCompact;
  private maxConcurrent: number;
  private sessionLimits: SessionLimits = {};
  private sessionUsage = { spawnedAgents: 0, totalTurns: 0 };
  private lastTurnCounts = new Map<string, number>();
  /**
   * Once-per-threshold guards so budget warnings fire a single time each.
   * Cleared per threshold family when its limit changes (R3 re-arm) and in
   * full by `resetSessionUsage`.
   */
  private firedBudgetThresholds = new Set<string>();
  /** Per-agent token cap for spend warnings (0 = off). */
  private perAgentTokenLimit: number = SETTINGS_DEFAULTS.perAgentTokenLimit;
  private sessionMaxSpawns: number = SETTINGS_DEFAULTS.maxAgentsPerSession;
  private sessionMaxTurns: number = SETTINGS_DEFAULTS.maxTotalTurnsPerSession;
  hooks?: HookRegistry;
  onBudgetWarning?: OnBudgetWarning;

  /** Queue of background agents waiting to start. */
  private queue: { id: string; args: SpawnArgs }[] = [];
  /** Queued request intents that exist before any attempt/reservation is made. */
  private queuedRequests = new Map<string, { ledger: ForgeLedger; runId: string; generation: number; requestId: string }>();
  /** Host context needed to resume a durable attempt after its original spawn returned. */
  private agentContexts = new Map<string, { pi: ExtensionAPI; ctx: ExtensionContext; constraints: SpawnOptions }>();
  private agentOwners = new Map<string, string>();
  private messaging?: CoordinatorMessaging;
  private desktopController?: DesktopController;
  private desktopGetSessionMode?: (sessionId: string) => string | undefined;
  private activeDesktopRuns = new Map<string, WorkerDesktopRun>();
  private desktopConfirmQueues = new Map<string, Promise<void>>();

  /** Attach the shared desktop controller and optional host mode lookup. */
  setDesktopController(
    controller: DesktopController | undefined,
    options: { getSessionMode?: (sessionId: string) => string | undefined } = {},
  ): void {
    this.desktopController = controller;
    this.desktopGetSessionMode = options.getSessionMode;
  }

  /** Release a worker's desktop driver session without touching siblings or main. */
  private releaseWorkerDesktop(id: string): void {
    const run = this.activeDesktopRuns.get(id);
    if (!run) return;
    this.activeDesktopRuns.delete(id);
    run.released = true;
    try { this.desktopController?.releaseDriverSession(run.driverSessionId); } catch { /* best-effort */ }
  }

  private rootPermissionContext(record: Pick<AgentRecord, "id" | "parentId">, fallback: ExtensionContext): ExtensionContext | undefined {
    let current: Pick<AgentRecord, "id" | "parentId"> | undefined = record;
    let ownerCtx: ExtensionContext | undefined = fallback;
    const visited = new Set<string>();
    while (current?.parentId && !visited.has(current.id)) {
      visited.add(current.id);
      const parent = this.agents.get(current.parentId);
      const parentCtx = this.agentContexts.get(current.parentId)?.ctx;
      if (!parent || !parentCtx) return undefined;
      ownerCtx = parentCtx;
      current = parent;
    }
    return current?.parentId ? undefined : ownerCtx;
  }

  /**
   * Owning main session/project for a Worker's permission resolution. Walk the
   * parent chain to the root; an incomplete chain returns an empty owner
   * (global rules only) rather than ever adopting the Worker's own transient
   * session id.
   */
  private permissionOwnerFor(record: Pick<AgentRecord, "id" | "parentId">, fallback: ExtensionContext): LivePermissionOwner {
    const ownerCtx = this.rootPermissionContext(record, fallback);
    if (!ownerCtx) return {};
    let sessionId: string | undefined;
    try {
      const id = ownerCtx?.sessionManager?.getSessionId?.();
      if (typeof id === "string" && id.length > 0) sessionId = id;
    } catch {
      /* missing owner session identity leaves only persisted scopes */
    }
    const project = typeof ownerCtx?.cwd === "string" && ownerCtx.cwd.length > 0 ? ownerCtx.cwd : undefined;
    if (!project) return { ...(sessionId ? { sessionId } : {}) };
    // Preserve the root owner's live project-trust signal; never use the
    // Worker/execution cwd (or a worktree) as the policy project.
    return {
      ...(sessionId ? { sessionId } : {}),
      project,
      mainMode: ownerCtx.mode,
      projectTrusted: currentTrust(ownerCtx),
      isProjectTrusted: () => ownerCtx.cwd === project && currentTrust(ownerCtx),
    };
  }

  private permissionSnapshotFor(record: AgentRecord, fallback: ExtensionContext): QueuedPermissionSnapshot {
    const owner = this.permissionOwnerFor(record, fallback);
    const sessionId = owner.sessionId ?? "";
    const project = owner.project ?? "";
    // Bind both the decision and its epoch to the same live owner project.
    // A worktree's settings source is not a permission owner.
    const projectTrusted = owner.isProjectTrusted?.() === true;
    const permission = resolveInvocationPermission(resolvePermission({ sessionId, project, projectTrusted }), owner.mainMode);
    return {
      ownerKey: this.ownerKey(fallback),
      sessionId,
      project,
      projectTrusted,
      ...(sessionId ? { epoch: permissionEpoch(sessionId, project, projectTrusted) } : {}),
      permission,
    };
  }

  private queuedPermissionError(id: string, fallback: ExtensionContext): string | undefined {
    const snapshot = this.queuedPermissions.get(id);
    if (!snapshot) return undefined;
    const record = this.agents.get(id);
    if (!record) return "queued Worker record is no longer available";
    const currentOwnerKey = this.ownerKey(fallback);
    const storedOwnerKey = this.agentOwners.get(id);
    if (!currentOwnerKey || !storedOwnerKey || currentOwnerKey !== storedOwnerKey || currentOwnerKey !== snapshot.ownerKey) {
      return "Worker owner changed after queueing; queued request will not start";
    }
    const current = this.permissionOwnerFor(record, fallback);
    if ((current.sessionId ?? "") !== snapshot.sessionId || (current.project ?? "") !== snapshot.project) {
      return "permission owner session or project changed after queueing; queued request will not start";
    }
    const liveTrust = current.isProjectTrusted ? current.isProjectTrusted() === true : current.projectTrusted === true;
    if ((current.projectTrusted === true) !== snapshot.projectTrusted || liveTrust !== snapshot.projectTrusted) {
      return "project trust changed after queueing; queued request will not start";
    }
    if (snapshot.sessionId && permissionEpoch(snapshot.sessionId, snapshot.project) !== snapshot.epoch) {
      return "permission authorization epoch changed after queueing; queued request will not start";
    }
    const resolved = resolveInvocationPermission(resolvePermission({
      sessionId: snapshot.sessionId,
      project: snapshot.project,
      projectTrusted: snapshot.projectTrusted,
    }), current.mainMode);
    if (resolved.mode !== snapshot.permission.mode ||
        resolved.source !== snapshot.permission.source ||
        resolved.legacy !== snapshot.permission.legacy) {
      return "permission mode changed after queueing; queued request will not start";
    }
    return undefined;
  }

  private workerDesktopEligibility(
    record: AgentRecord,
    run: WorkerDesktopRun,
    fallback: { agentId?: string; type: string; toolNames: string[]; isReadOnly: boolean; toolsSpecified: boolean; scopedFiles: boolean },
  ): { ok: true; tools: string[] } | { ok: false; reason: string } {
    try {
      if (!this.desktopController) return { ok: false, reason: "desktop controller unavailable" };
      if (!run || run.released || this.activeDesktopRuns.get(record.id) !== run) return { ok: false, reason: "Worker desktop run is no longer active" };
      if (this.agents.get(record.id) !== record) return { ok: false, reason: "Worker is no longer tracked" };
      if (record.status !== "running") return { ok: false, reason: "Worker is not running" };
      if (this.agentOwners.get(record.id) !== run.ownerKey) return { ok: false, reason: "Worker ownership changed" };
      const stored = this.agentContexts.get(record.id);
      if (!stored || stored.ctx !== run.spawnCtx) return { ok: false, reason: "Worker host context is unavailable" };
      const denied = this.dispatchDeniedReason();
      if (denied) return { ok: false, reason: `Forge runtime not ready: ${denied}` };
      if (!isComputerUseEnabled()) return { ok: false, reason: "computer use is disabled in settings; enable it in /agents -> Settings -> Computer use" };
      const main = run.mainCtx;
      if (!main || this.rootPermissionContext(record, run.spawnCtx) !== main) return { ok: false, reason: "owning main session is unavailable" };
      let mainSessionId = "";
      try { mainSessionId = main.sessionManager.getSessionId(); } catch { /* fail closed */ }
      if (!run.mainSessionId || mainSessionId !== run.mainSessionId) return { ok: false, reason: "owning main session changed" };
      if (this.ownerKey(main) !== run.mainOwnerKey) return { ok: false, reason: "owning main session ownership changed" };
      const mode = this.desktopGetSessionMode?.(mainSessionId);
      if (mode === "plan" || mode === "corrupt") return { ok: false, reason: `desktop is not allowed while the session mode is ${mode}` };
      const freshConfig = typeof getAgentConfig === "function" ? getAgentConfig(record.type) : undefined;
      if (!freshConfig || freshConfig.enabled === false) return { ok: false, reason: `role "${record.type}" is unavailable` };
      if (record.roleSnapshot?.computerUse === false) return { ok: false, reason: `role "${record.type}" disables desktop tools` };
      const parent = record.parentId ? this.agents.get(record.parentId) : undefined;
      const parentConfig = parent && typeof getAgentConfig === "function" ? getAgentConfig(parent.type) : undefined;
      if (parentConfig?.enabled === false || parentConfig?.computerUse === false) return { ok: false, reason: "parent role forbids desktop tools" };
      const disallowed = [
        ...(record.roleSnapshot?.deniedTools ?? []),
        ...(freshConfig.disallowedTools ?? []),
        ...(parentConfig?.disallowedTools ?? []),
      ];
      const tools = currentDesktopTools(fallback, freshConfig, disallowed);
      if (!tools.includes("computer")) return { ok: false, reason: `role "${record.type}" or its tool restrictions do not allow computer use` };
      return { ok: true, tools };
    } catch {
      return { ok: false, reason: "Worker desktop eligibility could not be verified" };
    }
  }

  private createWorkerDesktopTools(
    id: string,
    record: AgentRecord,
    ctx: ExtensionContext,
    input: { agentId?: string; type: string; toolNames: string[]; isReadOnly: boolean; toolsSpecified: boolean; scopedFiles: boolean; agentConfig?: { computerUse?: boolean; disallowedTools?: readonly string[] } },
  ): Array<{ name: string; tool: any }> | undefined {
    const controller = this.desktopController;
    if (!controller || input.agentId !== id) return undefined;
    if (this.agents.get(id) !== record || record.status !== "running") return undefined;
    const freshConfig = typeof getAgentConfig === "function" ? getAgentConfig(input.type) : undefined;
    if (!freshConfig || freshConfig.enabled === false) return undefined;
    if (input.agentConfig?.computerUse === false || freshConfig.computerUse === false || record.roleSnapshot?.computerUse === false) return undefined;
    const parent = record.parentId ? this.agents.get(record.parentId) : undefined;
    const parentConfig = parent && typeof getAgentConfig === "function" ? getAgentConfig(parent.type) : undefined;
    if (parentConfig?.enabled === false || parentConfig?.computerUse === false) return undefined;
    const disallowed = [
      ...(record.roleSnapshot?.deniedTools ?? []),
      ...(input.agentConfig?.disallowedTools ?? []),
      ...(freshConfig.disallowedTools ?? []),
      ...(parentConfig?.disallowedTools ?? []),
    ];
    const selected = currentDesktopTools(input, freshConfig, disallowed);
    if (selected.length === 0) return undefined;
    const mainCtx = this.rootPermissionContext(record, ctx);
    if (!mainCtx) return undefined;
    const mode = this.desktopGetSessionMode?.(mainCtx.sessionManager?.getSessionId?.() ?? "");
    if (mode === "plan" || mode === "corrupt") return undefined;
    let mainSessionId = "";
    try { mainSessionId = mainCtx.sessionManager.getSessionId(); } catch { return undefined; }
    if (!mainSessionId) return undefined;
    const ownerKey = this.ownerKey(ctx);
    if (!ownerKey) return undefined;
    const mainOwnerKey = this.ownerKey(mainCtx);
    if (!mainOwnerKey) return undefined;
    const token = randomUUID().slice(0, 8);
    const driverSessionId = `worker:${mainSessionId}:${id}:${token}`;
    const run: WorkerDesktopRun = {
      token,
      driverSessionId,
      mainSessionId,
      spawnCtx: ctx,
      mainCtx,
      ownerKey,
      mainOwnerKey,
      label: `worker ${input.type} #${id.slice(0, 8)}`,
      toolInput: {
        agentId: id,
        type: input.type,
        toolNames: [...input.toolNames],
        isReadOnly: input.isReadOnly,
        toolsSpecified: input.toolsSpecified,
        scopedFiles: input.scopedFiles,
      },
      released: false,
    };
    const binding: DesktopBinding = {
      kind: "worker",
      mainSessionId,
      driverSessionId,
      root: typeof mainCtx.cwd === "string" ? mainCtx.cwd : undefined,
      label: run.label,
      checkEligible: () => {
        const result = this.workerDesktopEligibility(record, run, run.toolInput);
        return result.ok ? { ok: true } : { ok: false, reason: result.reason };
      },
      confirm: (request) => this.confirmWorkerDesktop(record, run, request),
    };
    let toolSet;
    try {
      toolSet = controller.createToolsForBinding(binding);
    } catch {
      return undefined;
    }
    this.activeDesktopRuns.set(id, run);
    const result: Array<{ name: string; tool: any }> = [];
    if (selected.includes("computer")) result.push({ name: "computer", tool: toolSet.computer });
    if (selected.includes("computer_status")) result.push({ name: "computer_status", tool: toolSet.computer_status });
    return result.length > 0 ? result : undefined;
  }

  private serializeDesktopConfirm(ownerKey: string, task: () => Promise<boolean>): Promise<boolean> {
    const previous = this.desktopConfirmQueues.get(ownerKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    const queued = previous.catch(() => {}).then(() => gate);
    this.desktopConfirmQueues.set(ownerKey, queued);
    return (async () => {
      await previous.catch(() => {});
      try {
        return await task();
      } finally {
        release();
        if (this.desktopConfirmQueues.get(ownerKey) === queued) this.desktopConfirmQueues.delete(ownerKey);
      }
    })();
  }

  private async confirmWorkerDesktop(record: AgentRecord, run: WorkerDesktopRun, request: DesktopConfirmRequest): Promise<boolean> {
    const main = run.mainCtx;
    const initial = this.workerDesktopEligibility(record, run, run.toolInput);
    if (!initial.ok) return false;
    // Capture the request identity before it waits in the owner's confirmation queue.
    const operation = request.kind === "permission" && request.permission !== "desktop:driver-path";
    const deadline = Date.now() + Math.max(1, request.timeoutMs);
    const cancellation = new AbortController();
    const forwardAbort = (source: AbortSignal | undefined) => {
      if (!source) return () => {};
      if (source.aborted) { cancellation.abort(); return () => {}; }
      const onAbort = () => cancellation.abort();
      source.addEventListener("abort", onAbort, { once: true });
      return () => source.removeEventListener("abort", onAbort);
    };
    const detachRequest = forwardAbort(request.signal);
    const detachRecord = forwardAbort(record.abortController?.signal);
    const signal = cancellation.signal;
    const race = <T>(promise: Promise<T>, fallback: T) => new Promise<T>((resolveRace) => {
      if (signal.aborted || Date.now() >= deadline) { resolveRace(fallback); return; }
      let settled = false;
      const done = (value: T) => { if (settled) return; settled = true; clearTimeout(timer); signal.removeEventListener("abort", onAbort); resolveRace(value); };
      const onAbort = () => done(fallback);
      const timer = setTimeout(() => done(fallback), Math.max(1, deadline - Date.now()));
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then((value) => done(value), () => done(fallback));
    });
    const task = async (): Promise<boolean> => {
      if (signal.aborted || Date.now() >= deadline) return false;
      const eligible = this.workerDesktopEligibility(record, run, run.toolInput);
      if (!eligible.ok) return false;
      try {
        // Match the controller even when its owner lookup fell back to standard
        // after a canceled switch: YOLO never authorizes a new executable.
        const resolved = resolveInvocationPermission(resolvePermission({
          sessionId: run.mainSessionId,
          project: typeof main.cwd === "string" && main.cwd.trim() ? main.cwd : undefined,
          projectTrusted: currentTrust(main),
        }), main.mode);
        if (resolved.mode === "yolo" && !resolved.legacy) {
          return operation && !signal.aborted && Date.now() <= deadline &&
            this.workerDesktopEligibility(record, run, run.toolInput).ok;
        }
        if (main.hasUI !== true || typeof main.ui?.confirm !== "function") return false;
        const remaining = Math.max(1, deadline - Date.now());
        const pending = main.ui.confirm(request.title, request.detail, { timeout: remaining, signal });
        const approved = await race(Promise.resolve(pending), false);
        if (!approved || signal.aborted || Date.now() > deadline) return false;
        return this.workerDesktopEligibility(record, run, run.toolInput).ok;
      } catch {
        return false;
      }
    };
    try {
      return await race(this.serializeDesktopConfirm(run.mainOwnerKey, task), false);
    } finally {
      detachRequest();
      detachRecord();
    }
  }

  /** Attach or detach the session-scoped coordinator messaging router. */
  setMessaging(messaging: CoordinatorMessaging | undefined): void { this.messaging = messaging; }

  /** Stable owner identity: canonical project + host session id when present. Missing owners deny. */
  private ownerKey(ctx: ExtensionContext | undefined): string | undefined {
    if (!ctx || typeof (ctx as any).cwd !== "string") return undefined;
    let project: string;
    try { project = canonicalClaimPath((ctx as any).cwd); } catch { return undefined; }
    const sid = (ctx as any).sessionManager?.getSessionId?.();
    return `${project}|${typeof sid === "string" ? sid : ""}`;
  }
  /**
   * Spawn-time completion gates. Every record gets one promise before `spawn()`
   * returns; start/abort/startup-failure paths settle it exactly once.
   */
  private completionGates = new Map<string, CompletionGate>();

  /** Cleanup TTL: completed agents older than this are pruned periodically. */
  private cleanupTtlMs: number;

  constructor(
    onComplete?: OnAgentComplete,
    maxConcurrent: number = SETTINGS_DEFAULTS.maxConcurrent,
    onStart?: OnAgentStart,
    onCompact?: OnAgentCompact,
    /**
     * Cleanup TTL in milliseconds: completed/stopped/errored agents older than
     * this are pruned from memory during periodic cleanup cycles.
     * Default: 60 seconds (down from 120s to reduce memory pressure during long sessions).
     */
    cleanupTtlMs = 60_000,
  ) {
    this.onComplete = onComplete;
    this.onStart = onStart;
    this.onCompact = onCompact;
    this.maxConcurrent = maxConcurrent;
    this.cleanupTtlMs = cleanupTtlMs;
    const CLEANUP_INTERVAL_MS = 30_000;
    this.cleanupInterval = setInterval(() => this.cleanup(), CLEANUP_INTERVAL_MS);
    this.cleanupInterval.unref();
  }

  /**
   * Set a new cleanup TTL. Completed/stopped/errored agents older than this
   * value will be pruned on the next periodic cleanup cycle.
   */
  setCleanupTtl(ms: number): void {
    this.cleanupTtlMs = Math.max(10_000, ms);
  }

  /** Get the current cleanup TTL in milliseconds. */
  getCleanupTtl(): number {
    return this.cleanupTtlMs;
  }

  /** Update the max concurrent background agents limit. */
  setMaxConcurrent(n: number) {
    this.maxConcurrent = Math.max(1, n);
    this.refreshConcurrency();
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  setSessionLimits(limits: SessionLimits): void {
    const agents = limits.maxAgentsPerSession;
    const turns = limits.maxTotalTurnsPerSession;
    // A partial edit omits the sibling; full loads always supply both keys.
    if (Object.hasOwn(limits, "maxAgentsPerSession")) this.setSessionMaxSpawns(
      agents !== undefined && Number.isInteger(agents) && agents > 0 ? agents : 0,
    );
    if (Object.hasOwn(limits, "maxTotalTurnsPerSession")) this.setSessionMaxTurns(
      turns !== undefined && Number.isInteger(turns) && turns > 0 ? turns : 0,
    );
  }

  getSessionLimits(): SessionLimits {
    return { ...this.sessionLimits };
  }

  setSessionMaxSpawns(n: number): void {
    const normalized = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
    if (normalized !== this.sessionMaxSpawns) {
      // R3 re-arm: a changed agent limit re-arms the agent-budget thresholds
      // so a later crossing warns again. Only the agent keys are cleared —
      // the turn threshold stays fired unless the turn limit changes too.
      this.reArmBudgetThresholds(AGENT_THRESHOLD_KEYS);
    }
    this.sessionMaxSpawns = normalized;
    this.sessionLimits.maxAgentsPerSession = normalized > 0 ? normalized : undefined;
  }

  getSessionMaxSpawns(): number {
    return this.sessionMaxSpawns;
  }

  setSessionMaxTurns(n: number): void {
    const normalized = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
    if (normalized !== this.sessionMaxTurns) {
      // R3 re-arm: mirror of setSessionMaxSpawns for the turn thresholds.
      this.reArmBudgetThresholds(TURN_THRESHOLD_KEYS);
    }
    this.sessionMaxTurns = normalized;
    this.sessionLimits.maxTotalTurnsPerSession = normalized > 0 ? normalized : undefined;
  }

  getSessionMaxTurns(): number {
    return this.sessionMaxTurns;
  }

  /**
   * Clear the fired state for the given threshold keys so crossing that
   * percentage again warns again (R3). Clearing only fires later — when a
   * check observes a crossing — so a raise never warns by itself.
   */
  private reArmBudgetThresholds(keys: readonly string[]): void {
    for (const key of keys) this.firedBudgetThresholds.delete(key);
  }
  getSessionUsage(): { spawnedAgents: number; totalTurns: number } {
    return { ...this.sessionUsage };
  }

  resetSessionUsage(): void {
    this.sessionUsage = { spawnedAgents: 0, totalTurns: 0 };
    this.lastTurnCounts.clear();
    this.firedBudgetThresholds.clear();
  }

  setBudgetWarningHandler(handler: OnBudgetWarning): void {
    this.onBudgetWarning = handler;
  }

  /** Set the per-agent token cap that arms spend warnings (0 = off). */
  setPerAgentTokenLimit(tokens: number): void {
    this.perAgentTokenLimit = Math.max(0, Math.floor(tokens));
  }

  getPerAgentTokenLimit(): number {
    return this.perAgentTokenLimit;
  }

  /** Exact, terminal top-level delegation only; never recover results by name. */
  dynamicCandidate(id: string, version: number, session: string, project: string): string {
    const record = this.agents.get(id), owner = this.agentContexts.get(id)?.ctx;
    if (!record || record.parentId || record.status !== "completed" || record.outcome !== "executed" ||
        record.completedAt !== version || !record.result || !owner || owner.cwd !== project ||
        owner.sessionManager?.getSessionId?.() !== session || this.getActiveAgentId()) throw new Error("Stale or foreign delegation");
    return record.result;
  }

  /** Get the ID of the agent executing in this async context. */
  getActiveAgentId(): string | undefined {
    return activeAgentStorage.getStore();
  }

  private createCompletionGate(id: string): Promise<string> {
    const gate: CompletionGate = {
      promise: undefined as unknown as Promise<string>,
      resolve: () => {},
      reject: () => {},
      settled: false,
    };
    gate.promise = new Promise<string>((resolve, reject) => {
      gate.resolve = (value) => {
        if (gate.settled) return;
        gate.settled = true;
        this.completionGates.delete(id);
        resolve(value);
      };
      gate.reject = (reason) => {
        if (gate.settled) return;
        gate.settled = true;
        this.completionGates.delete(id);
        reject(reason);
      };
    });
    // Callers may spawn-and-forget (or only inspect listAgents). Attach a
    // rejection handler so startup failures do not become unhandledRejections
    // while still rejecting for any later awaiter of record.promise.
    void gate.promise.catch(() => {});
    this.completionGates.set(id, gate);
    return gate.promise;
  }

  private resolveCompletion(id: string, value: string): void {
    this.completionGates.get(id)?.resolve(value);
  }

  private rejectCompletion(id: string, reason: unknown): void {
    this.completionGates.get(id)?.reject(reason);
  }

  /**
   * Spawn an agent and return its ID immediately (for background use).
   * If the concurrency limit is reached, the agent is queued.
   * Every returned record exposes a stable completion promise immediately.
   */
  /** Whether the trusted role registry has been initialized (empty in isolated unit harnesses). */
  private roleRegistryReady(): boolean {
    try {
      return typeof getAllTypes === "function" && getAllTypes().length > 0;
    } catch {
      return false;
    }
  }

  /** Validate role availability without breaking legacy harnesses that stub the registry. */
  private roleAvailable(type: SubagentType): boolean {
    try {
      if (typeof isValidType === "function") return isValidType(type);
      return true;
    } catch {
      return true;
    }
  }

  /** Build the trusted role source buckets from the live trusted registry. */
  private trustedRoleSources(): { builtin: import("./types.js").AgentConfig[]; global: import("./types.js").AgentConfig[]; project: import("./types.js").AgentConfig[] } {
    const builtin: import("./types.js").AgentConfig[] = [];
    const global: import("./types.js").AgentConfig[] = [];
    const project: import("./types.js").AgentConfig[] = [];
    try {
      if (typeof getAllTypes !== "function" || typeof getAgentConfig !== "function") return { builtin, global, project };
      for (const name of getAllTypes()) {
        const config = getAgentConfig(name);
        if (!config) continue;
        const source = config.source;
        if (source === "project") project.push(config);
        else if (source === "global") global.push(config);
        else builtin.push(config);
      }
    } catch {
      return { builtin: [], global: [], project: [] };
    }
    return { builtin, global, project };
  }

  /** Resolve the effective role snapshot under trusted precedence and parent restrictions. */
  workflowRoleDigest(type: string, pi: ExtensionAPI, ctx: ExtensionContext): string | undefined {
    return this.roleSnapshotFor(type, { description: "Workflow role verification" }, undefined, { pi, ctx })?.digest;
  }

  private roleSnapshotFor(
    type: SubagentType,
    options: SpawnOptions,
    parentRecord?: AgentRecord,
    runtime?: { pi?: ExtensionAPI; ctx?: ExtensionContext },
  ): RoleSnapshot | undefined {
    const expected = options.expectedRoleIdentity;
    if (!this.roleRegistryReady()) {
      if (expected) throw new Error(`role registry unavailable for "${type}"`);
      return undefined;
    }
    let parent: ParentRestrictions | undefined;
    if (parentRecord) {
      let pconfig: import("./types.js").AgentConfig | undefined;
      try { pconfig = typeof getAgentConfig === "function" ? getAgentConfig(parentRecord.type) : undefined; } catch { pconfig = undefined; }
      const deniedTools = [...new Set([...(parentRecord.roleSnapshot?.deniedTools ?? []), ...(pconfig?.disallowedTools ?? [])])];
      parent = {
        allowedTools: parentRecord.roleSnapshot?.tools.filter(name =>
          !pconfig?.builtinToolNames || pconfig.builtinToolNames.includes("*") || pconfig.builtinToolNames.includes(name),
        ) ?? pconfig?.builtinToolNames,
        ...(deniedTools.length ? { deniedTools } : {}),
        ...(pconfig?.extensions !== undefined ? { extensions: pconfig.extensions } : {}),
        ...(pconfig?.skills !== undefined ? { skills: pconfig.skills } : {}),
        ...(pconfig?.maxTurns !== undefined ? { maxTurns: pconfig.maxTurns } : {}),
      };
    }
    const ctx = runtime?.ctx as (ExtensionContext & { getThinkingLevel?: () => string | undefined }) | undefined;
    const pi = runtime?.pi as (ExtensionAPI & { getThinkingLevel?: () => string | undefined }) | undefined;
    const parentModel = ctx?.model ? modelRefOf(ctx.model) : undefined;
    let parentThinking: string | undefined;
    try {
      parentThinking = (ctx?.thinkingLevel as string | undefined)
        ?? (typeof pi?.getThinkingLevel === "function" ? pi.getThinkingLevel() : undefined)
        ?? (typeof ctx?.getThinkingLevel === "function" ? ctx.getThinkingLevel() : undefined);
    } catch { parentThinking = undefined; }
    parent = {
      ...(parent ?? {}),
      ...(parentModel ? { model: parentModel } : {}),
      ...(parentThinking ? { reasoning: parentThinking } : {}),
    };
    const parentOut = Object.keys(parent).length ? parent : undefined;

    // Role visibility and model settings share the same root permission owner.
    const owner = ctx ? this.permissionOwnerFor({ id: "", parentId: parentRecord?.id }, ctx) : undefined;
    const projectTrusted = owner?.projectTrusted === true;
    let hostModelOverride: string | undefined;
    try {
      if (owner) hostModelOverride = loadSettings(owner.project, { projectTrusted }).subagentModel;
    } catch { hostModelOverride = undefined; }
    const registry = ctx?.modelRegistry;
    const availableModels = registry
      ? (model: string) => findAvailableExact(model, registry).ok
      : undefined;
    const host = hostModelOverride !== undefined || availableModels
      ? {
          ...(hostModelOverride !== undefined ? { modelOverride: hostModelOverride } : {}),
          ...(availableModels ? { availableModels } : {}),
        }
      : undefined;

    const explicitModel = options.modelInput
      ?? (typeof options.model === "string" ? options.model : options.model ? modelRefOf(options.model) : undefined);
    const task = {
      ...(explicitModel ? { model: explicitModel } : {}),
      ...(options.thinkingLevel ? { reasoning: options.thinkingLevel } : {}),
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
    };
    try {
      const snapshot = resolveRole({
        role: type,
        sources: { ...this.trustedRoleSources(), projectTrusted },
        ...(parentOut ? { parent: parentOut } : {}),
        ...(host ? { host } : {}),
        ...(Object.keys(task).length ? { task } : {}),
      });
      if (expected && (snapshot.source !== expected.source || !snapshot.configDigest || snapshot.configDigest !== expected.configDigest)) {
        throw new Error(`role identity changed for "${type}"; run /agent again to reselect`);
      }
      return snapshot;
    } catch (error) {
      if (error instanceof RoleResolutionError) throw new Error(error.message);
      throw error;
    }
  }

  /** Prove effective read-only capability from final role/config, never from role names or caller claims. */
  private verifiedReadOnlyCapability(type: SubagentType, options: SpawnOptions, roleSnapshot?: RoleSnapshot): boolean {
    if (options.isolation === "worktree" || options.resumeSessionFile || (options as any).schedule !== undefined) return false;
    try {
      const config = getConfig(type);
      const denied = new Set(getAgentConfig(type)?.disallowedTools ?? []);
      const effective = config.builtinToolNames.filter(t => !denied.has(t));
      const readOnly = new Set(["read", "grep", "find", "ls"]);
      if (config.extensions !== false || effective.length === 0 || !effective.every(t => readOnly.has(t))) return false;
      if (roleSnapshot) {
        if (roleSnapshot.extensions !== false) return false;
        if (!Array.isArray(roleSnapshot.tools) || roleSnapshot.tools.length === 0) return false;
        if (!roleSnapshot.tools.every(t => readOnly.has(t))) return false;
        if (roleSnapshot.deniedTools.length && effective.some(t => !roleSnapshot.tools.includes(t) && !roleSnapshot.deniedTools.includes(t))) return false;
      }
      return true;
    } catch { return false; }
  }

  private assertSpawnPolicy(info: SpawnPolicyInfo): void {
    if (!this.spawnPolicy) return;
    const result = this.spawnPolicy(info);
    if (result === false) throw new Error("Spawn blocked by session policy");
    if (typeof result === "string") { if (result) throw new Error(result); }
    else if (result && typeof result === "object" && !result.ok) throw new Error(result.reason ?? "Spawn blocked by session policy");
  }

  spawn(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: SpawnOptions,
    batch?: WorkflowStartBatch,
  ): string {
    this.assertDispatchAllowed();
    this.assertTurnBudget();
    if (options.workerLease && (!batch || !options.workflowAdmission?.dynamic || !options.dispatchId ||
        options.inheritContext || options.resumeSessionFile || options.isolation)) throw new Error("Invalid Worker lease admission");
    const staged = batch?.reserved ?? 0;
    if (batch && this.getActiveAgentId()) throw new Error("workflow launch requires a top-level owner");
    const maxAgents = this.sessionLimits.maxAgentsPerSession;
    if (maxAgents !== undefined && this.sessionUsage.spawnedAgents + staged >= maxAgents) {
      throw new Error(`Session agent limit reached (${this.sessionUsage.spawnedAgents}/${maxAgents})`);
    }

    // --- Budget / depth enforcement & inheritance ---
    const parentId = this.getActiveAgentId() || undefined;
    const parentRecord = parentId ? this.agents.get(parentId) : undefined;

    if (parentRecord) {
      const taskBudget = parentRecord.invocation?.taskBudget;
      if (taskBudget != null && parentRecord.totalSpawned >= taskBudget) {
        throw new Error(
          `Task budget exhausted (${parentRecord.totalSpawned}/${taskBudget})`,
        );
      }
      const levelLimit = parentRecord.invocation?.levelLimit ?? 5;
      const childLevel = (parentRecord.currentLevel ?? 0) + 1;
      if (childLevel > levelLimit) {
        throw new Error(
          `Max agent depth reached (${childLevel}/${levelLimit})`,
        );
      }
      parentRecord.totalSpawned++;
    }

    const childLevel = parentRecord
      ? (parentRecord.currentLevel ?? 0) + 1
      : (options.currentLevel ?? 0);

    // Inherit taskBudget/levelLimit from parent unless explicitly overridden
    const childInvocation: AgentInvocation = structuredClone(options.invocation ?? {});
    if (parentRecord?.invocation) {
      if (childInvocation.taskBudget === undefined) {
        childInvocation.taskBudget = parentRecord.invocation.taskBudget;
      }
      if (childInvocation.levelLimit === undefined) {
        childInvocation.levelLimit = parentRecord.invocation.levelLimit;
      }
    }

    const id = options.dispatchId ?? randomUUID().slice(0, 17);
    if (options.workflowAdmission && JSON.stringify([options.workflowAdmission.objectId, options.workflowAdmission.workflowTaskId]) !== options.taskId) throw new Error("workflow admission task identity mismatch");
    if (this.agents.has(id)) throw new Error("Duplicate dispatch identity");
    if (this.roleRegistryReady() && !this.roleAvailable(type)) throw new Error(`role "${type}" is unavailable or disabled`);
    const roleSnapshot = this.roleSnapshotFor(type, options, parentRecord, { pi, ctx });
    this.assertSpawnPolicy({
      ctx, type, options, ...(roleSnapshot ? { roleSnapshot } : {}),
      ...(parentRecord ? { parentRecord } : {}),
      verifiedReadOnly: this.verifiedReadOnlyCapability(type, options, roleSnapshot),
    });
    const capacity = options.isBackground || options.cooperation ? this.getConcurrency(this.category(options), options.workflowAdmission?.rootId) : undefined;
    const atCapacity = !!capacity?.full;
    if (atCapacity && (options.workflowAdmission || !options.isBackground)) {
      const reason = capacity!.waitReason!;
      // No reservation has been committed. Leave this task ready for the next seat release.
      throw new Error(reason);
    }
    const willQueue = atCapacity;
    if (willQueue) {
      this.persistQueueIntent(id, type, prompt, options, capacity!.waitReason!);
    }
    // Honor a caller-supplied correlation id (used by tests and by
    // any future code path that wants a deterministic id) but always
    // fall back to a fresh one so the record is never missing one.
    const correlationId = options.correlationId ?? generateCorrelationId();
    const abortController = new AbortController();

    const record: AgentRecord = {
      id,
      type,
      description: options.description,
      status: options.isBackground ? "queued" : "running",
      toolUses: 0,
      spawnedAt: Date.now(),
      startedAt: Date.now(),
      abortController,

      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
      compactionCount: 0,
      invocation: Object.keys(childInvocation).length > 0 ? childInvocation : undefined,
      activePartition: childInvocation.partitions?.[0],
      currentLevel: childLevel,
      totalSpawned: 0,
      parentId,
      contextInputs: { inheritContext: options.inheritContext ?? false },
      correlationId,
      ...(options.cooperation ? { cooperation: { ...options.cooperation } } : {}),
      ...(roleSnapshot ? { roleSnapshot } : {}),
    };
    const args: SpawnArgs = { pi, ctx, type, prompt, options, dispatchBudget: captureDispatchBudget() };
    // A launch reserves the full first batch before publishing any record,
    // messaging event, hook, or Worker. Nothing in this phase awaits I/O.
    if (batch) {
      if (!options.workflowAdmission || !options.isBackground || options.isolation === "worktree" || this.persistence?.ledger !== batch.ledger)
        throw new Error("atomic workflow reservation unavailable for this execution");
      const prepared = this.reserveDurable(id, type, prompt, options, ctx.cwd, { pi, ctx }, record);
      batch.reserved++;
      batch.starts.push(() => this.publishSpawn(id, record, args, false, prepared));
    } else this.publishSpawn(id, record, args, willQueue);
    return id;
  }

  private publishSpawn(id: string, record: AgentRecord, args: SpawnArgs, willQueue: boolean,
    prepared?: { scopedFiles?: ReturnType<typeof prepareScopedFiles>; publish?: () => void }): void {
    const { pi, ctx, type, prompt, options } = args;
    prepared?.publish?.();
    record.promise = this.createCompletionGate(id);
    this.agents.set(id, record);
    this.agentContexts.set(id, { pi, ctx, constraints: {
      description: options.description, isolated: options.isolated, isolation: options.isolation, cooperation: record.cooperation,
      claims: options.claims?.map(claim => ({ ...claim })), invocation: record.invocation,
      model: options.model, modelInput: options.modelInput, thinkingLevel: options.thinkingLevel,
      maxTurns: options.maxTurns, maxSpendTokens: options.maxSpendTokens,
    } });
    const owner = this.ownerKey(ctx);
    if (owner) this.agentOwners.set(id, owner);
    this.assignAttemptToken(record);
    if (!options.workerLease) this.messaging?.registerSpawn(record, options as Record<string, any>, prompt);
    this.sessionUsage.spawnedAgents++;

    // Dispatch subagent:spawn hook (non-blocking, fire-and-forget)
    this.hooks
      ?.dispatch("subagent:spawn", id, {
        type,
        description: options.description,
        isBackground: options.isBackground ?? false,
      })
      .catch((err) => {
        logger.warn(`Hook dispatch failed:`, { error: err instanceof Error ? err.message : String(err) });
      });



    if (willQueue) {
      record.status = "queued";
      record.waitReason = this.getConcurrency(this.category(options)).waitReason;
      this.queuedPermissions.set(id, this.permissionSnapshotFor(record, ctx));
      this.queue.push({ id, args });
      return;
    }

    // Reserve a capacity seat synchronously before any async worktree setup so
    // concurrent spawns can never over-admit past maxConcurrent.
    const slot = { held: options.isBackground === true || !!options.cooperation };
    if (slot.held) this.liveSeats.set(id, { kind: this.category(options), root: options.workflowAdmission?.rootId, running: false });
    // startAgent is async (worktree creation is non-blocking) — catch
    // late startup failures and clean up the record.
    this.startAgent(id, record, args, slot, prepared).catch((err) => {
      this.liveSeats.delete(id);
      // Clean up orphaned record on startup failure (e.g. worktree creation).
      this.sessionUsage.spawnedAgents--;
      record.status = "error";
      record.error = err instanceof Error ? err.message : String(err);
      record.completedAt = Date.now();
      this.releaseQueuedRequest(id, "rejected", record.error);
      try { this.finishDurable(record); } catch { /* retain unresolved reservation for reconciliation */ }
      try { this.messaging?.onFinalized(record.id, record); } catch { /* preserve startup failure */ }
      try { this.onComplete?.(record); } catch { /* preserve startup failure */ }
      this.rejectCompletion(id, err instanceof Error ? err : new Error(String(err)));
      this.removeRecord(id, record);
      this.drainQueue();
    });
  }

  private requestDigest(type: SubagentType, prompt: string, options: SpawnOptions): string {
    return createHash("sha256").update(JSON.stringify({
      type, prompt, description: options.description, claims: options.claims ?? [],
      attempt: options.attempt ?? 1, taskId: options.taskId ?? null, isolation: options.isolation ?? null,
    })).digest("hex");
  }

  private persistQueueIntent(id: string, type: SubagentType, prompt: string, options: SpawnOptions, reason: string): void {
    const d = this.persistence;
    if (!d) return;
    const taskId = options.taskId ?? id;
    const digest = this.requestDigest(type, prompt, options);
    d.ledger.queueRequest(d.runId, d.generation, { requestId: id, digest, taskId, reason });
    this.queuedRequests.set(id, { ledger: d.ledger, runId: d.runId, generation: d.generation, requestId: id });
  }

  private releaseQueuedRequest(id: string, state: string, reason: string): void {
    this.queuedPermissions.delete(id);
    const q = this.queuedRequests.get(id);
    if (!q) return;
    this.queuedRequests.delete(id);
    try { q.ledger.transitionRequest(q.runId, q.generation, q.requestId, state, reason); } catch { /* attempt state remains authoritative */ }
  }

  /** Reserve the attempt/claims only after capacity is held and the queue is revalidated. */
  private reserveDurable(
    id: string, type: SubagentType, prompt: string, options: SpawnOptions, effectiveCwd: string,
    runtime?: { pi?: ExtensionAPI; ctx?: ExtensionContext },
    stagedRecord?: AgentRecord,
  ): { scopedFiles?: ReturnType<typeof prepareScopedFiles>; publish?: () => void } {
    const record = stagedRecord ?? this.agents.get(id);
    const parentRecord = record?.parentId ? this.agents.get(record.parentId) : undefined;
    const freshRole = this.roleSnapshotFor(type, options, parentRecord, runtime);
    if (record?.roleSnapshot && freshRole) {
      const revalidated = revalidateRoleSnapshot(record.roleSnapshot as RoleSnapshot, freshRole);
      if (!revalidated.ok) throw new Error(revalidated.reason ?? "role snapshot changed after queueing");
      record.roleSnapshot = revalidated.snapshot ?? freshRole;
    } else if (record && freshRole) {
      record.roleSnapshot = freshRole;
    }
    const roleSnapshot = record?.roleSnapshot;
    const d = this.persistence;
    if (!d && options.workflowAdmission) throw new Error("workflow admission requires current durable ledger control");
    if (!d) return {};
    const config = getConfig(type);
    const disallowed = new Set(getAgentConfig(type)?.disallowedTools ?? []);
    const effectiveTools = new Set(config.builtinToolNames.filter(t => !disallowed.has(t)));
    const rawClaims = options.claims ?? [];
    if (!Array.isArray(rawClaims)) throw new Error("invalid claims");
    const declared: Claim[] = rawClaims.map(c => {
      if (!c || !["read", "write", "exclusive"].includes(c.mode)) throw new Error("invalid claim mode");
      return { path: isAbsolute(c.path) ? c.path : resolve(effectiveCwd, c.path), mode: c.mode };
    });
    const claimsReadOnly = declared.length > 0 && declared.every(c => c.mode === "read");
    const readOnlyTools = new Set(["read", "grep", "find", "ls"]);
    const readOnly = claimsReadOnly || (
      config.extensions === false && [...effectiveTools].every(t => readOnlyTools.has(t))
    );
    const safeFileTools = new Set([...readOnlyTools, "write", "edit"]);
    const externalTools = [...effectiveTools].filter(t => !safeFileTools.has(t));
    // Explicit claims with strict file-only tools use the narrow file wrapper.
    // Any directory or missing read target is blocked explicitly; a missing
    // write target is a valid new-file creation claim.
    let scopedFiles: ReturnType<typeof prepareScopedFiles> | undefined;
    if (declared.length > 0 && externalTools.length === 0 && options.isolation !== "worktree") {
      scopedFiles = prepareScopedFiles(effectiveCwd, declared);
    } else {
      for (const claim of declared) {
        const target = claim.path;
        if (!existsSync(target)) {
          if (claim.mode === "read") throw new Error(`Read claim target does not exist: ${target}`);
          continue;
        }
        const stat = lstatSync(target);
        if (stat.isSymbolicLink()) throw new Error(`Claim target cannot be a symlink: ${target}`);
        if (stat.isDirectory()) throw new Error(`Directory claims are not supported by strict file limits: ${target}`);
      }
    }
    const unknownWrite = !readOnly && (externalTools.length > 0 || declared.length === 0);
    const autoTask = Boolean(options.taskId);
    const ledgerClaims: Claim[] = scopedFiles
      ? scopedFiles.claims.map(({ path: p, mode }) => ({ path: p, mode }))
      : declared;
    // Protected and automatic tasks must also see already-approved background
    // commands; fail the admission before any ledger write when they overlap.
    const reverseConflict = this.backgroundConflictForReservation(ledgerClaims, effectiveCwd, unknownWrite, autoTask);
    if (reverseConflict) throw new Error(reverseConflict);
    const taskId = options.taskId ?? id;
      const taskDefinition = JSON.stringify({
        type, prompt, description: options.description, claims: ledgerClaims,
        ...(roleSnapshot ? {
          role: {
            roleName: roleSnapshot.roleName, source: roleSnapshot.source, model: roleSnapshot.model ?? null,
            modelMode: roleSnapshot.modelMode, provider: roleSnapshot.provider ?? null,
            modelId: roleSnapshot.modelId ?? null, reasoning: roleSnapshot.reasoning ?? null,
            tools: roleSnapshot.tools, skills: roleSnapshot.skills, extensions: roleSnapshot.extensions,
            digest: roleSnapshot.digest,
          },
        } : {}),
      });
      if (options.workflowAdmission) {
        if (options.origin !== "workflow" || options.authorizedWorkflow !== true || !options.dispatchId || options.dispatchId !== id
          || JSON.stringify([options.workflowAdmission.objectId, options.workflowAdmission.workflowTaskId]) !== taskId) throw new Error("workflow admission identity mismatch");
        const preflight = options.workflowAdmission.validateBeforeAdmission();
        if (preflight) throw new Error(preflight);
        const dState = this.persistence;
        if (!dState) throw new Error("workflow admission requires current durable ledger control");
        const admitted = options.workflowAdmission;
        if (!admitted.expectedRoleDigest || roleSnapshot?.digest !== admitted.expectedRoleDigest) throw new Error("workflow role binding changed before admission");
        const committed = dState.ledger.admit(dState.runId, dState.generation, {
          session: dState.ledger.runInfo(dState.runId)?.parent_session ?? "",
          objectId: admitted.objectId,
          sessionCapacity: this.getConcurrency(this.category(options), admitted.rootId).value,
          ...(admitted.dynamic ? { dynamic: admitted.dynamic } : {}),
          rootId: admitted.rootId,
          taskId,
          workflowTaskId: admitted.workflowTaskId,
          taskDefinition,
          attemptId: id,
          ownerEpoch: admitted.ownerEpoch,
          expectedWorkflowState: admitted.expectedWorkflowState,
          nextWorkflowState: admitted.nextWorkflowState,
          attempt: options.attempt ?? 1,
          claims: ledgerClaims,
          workspaceRoot: effectiveCwd,
          unknownWrite,
          autoTask,
          decisionId: admitted.decisionId,
          requestId: id,
          definitionDigest: admitted.definitionDigest,
          role: type,
          roleDigest: admitted.expectedRoleDigest,
          modelBinding: roleSnapshot ? { provider: roleSnapshot.provider, modelId: roleSnapshot.modelId, source: roleSnapshot.modelMode } : admitted.modelBinding,
        });
        if (!committed.admitted) throw new Error("workflow transactional admission refused");
      } else {
        d.ledger.defineTask(d.runId, d.generation, taskId, taskDefinition);
        d.ledger.reserve(
          { runId: d.runId, taskId, attempt: options.attempt ?? 1, dispatchId: id, generation: d.generation, requestId: id, requestDigest: this.requestDigest(type, prompt, options) },
          ledgerClaims,
          { workspaceRoot: effectiveCwd, unknownWrite, autoTask,
            ...((options.isBackground || options.cooperation) && { seat: { kind: this.category(options), limit: this.getConcurrency(this.category(options)).value } }) },
        );
      }

    const publish = () => {
      this.queuedRequests.delete(id);
      if (!options.workflowAdmission) d.ledger.checkpoint(d.runId, d.generation, taskId, `reserved:${id}`, JSON.stringify({ dispatchId: id, attempt: options.attempt ?? 1 }));
      this.durable.set(id, {
        ...d, started: false, readOnly, background: options.isBackground === true, active: new Map(),
        resolved: false, uncertainty: undefined, trustedAttemptId: randomUUID(),
        seenToolCallIds: new Set(), trustedBashSettlements: new Set(), bashSettlementEvidence: new Map(), backgroundBashTasks: new Map(),
        terminalBackgroundUncertaintyOnly: false, settled: false,
        ...(roleSnapshot ? { roleSnapshot: roleSnapshot as RoleSnapshot } : {}),
      });
      // Track live claims for background-command admission (spec: bound-shell —
      // 冲突准入双向复核). The entry is removed when the attempt is confirmed
      // stopped; unresolved observations keep their protection.
      this.activeAttemptClaims.set(id, { ledger: d.ledger, claims: ledgerClaims, ...(effectiveCwd ? { scopeRoot: (() => { try { return canonicalClaimPath(effectiveCwd); } catch { return undefined; } })() } : {}), unknownWrite, autoTask });
    };
    if (stagedRecord) return { scopedFiles, publish };
    publish();
    return { scopedFiles };
  }

  /** Actually start an agent (called immediately or from queue drain). */
  private async startAgent(id: string, record: AgentRecord, { pi, ctx, type, prompt, options, dispatchBudget }: SpawnArgs, slot?: { held: boolean }, reserved?: { scopedFiles?: ReturnType<typeof prepareScopedFiles> }) {
    // Re-check the runtime gate at the actual start boundary: queued or
    // worktree-deferred agents must not slip past a degrade/control loss.
    this.assertDispatchAllowed();
    this.assertTurnBudget();
    // Release a pre-reserved capacity seat if startup abandons before running.
    const releaseSlot = () => {
      if (slot?.held) { slot.held = false; this.liveSeats.delete(id); }
    };
    // Caller-supplied final admission check at the real start boundary.
    const checkBeforeStart = reserved ? options.workflowAdmission?.validateBeforePrompt : options.workflowAdmission?.validateBeforeAdmission ?? options.preStartCheck;
    if (checkBeforeStart) {
      let blocked: string | void;
      try { blocked = checkBeforeStart(); }
      catch (error) { blocked = error instanceof Error ? error.message : String(error); }
      if (blocked) { releaseSlot(); throw new Error(blocked); }
    }
    // Wire parent abort before any await so Esc during worktree setup is observed.
    let detachParentSignal: (() => void) | undefined;
    if (options.signal) {
      const onParentAbort = () => this.abort(id);
      if (options.signal.aborted) {
        onParentAbort();
      } else {
        options.signal.addEventListener("abort", onParentAbort, { once: true });
        detachParentSignal = () => options.signal!.removeEventListener("abort", onParentAbort);
      }
    }
    const detach = () => {
      detachParentSignal?.();
      detachParentSignal = undefined;
    };

    const abandonStartup = async (result = ""): Promise<void> => {
      detach();
      if (record.worktree) {
        try {
          await cleanupWorktree(ctx.cwd, record.worktree, options.description);
        } catch {
          /* ignore cleanup errors */
        }
      }
      this.finishDurable(record);
      this.resolveCompletion(id, result);
    };

    // Worktree isolation: try to create a temporary git worktree. Strict —
    // fail loud if not possible (no silent fallback to main tree). Done
    // BEFORE state mutation so a throw doesn't leave the record half-running.
    // Now async to avoid blocking the spawn pipeline during `git worktree add`.
    let worktreeCwd: string | undefined;
    let worktreeSourceRoot: string | undefined;
    if (options.isolation === "worktree") {
      let wt: Awaited<ReturnType<typeof createWorktree>>;
      try { wt = await createWorktree(ctx.cwd, id); }
      catch (error) {
        detach(); releaseSlot();
        throw error instanceof Error ? error : new Error(String(error));
      }
      if (!wt) {
        detach(); releaseSlot();
        throw new Error(
          'Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. ' +
          'Initialize git and commit at least once, or omit `isolation`.',
        );
      }
      record.worktree = wt;
      worktreeCwd = wt.path;
      worktreeSourceRoot = wt.sourceRoot;
    }

    // Abort may have won during worktree setup (status stopped / signal aborted).
    if (record.status === "stopped" || options.signal?.aborted || record.abortController?.signal.aborted) {
      if (record.status !== "stopped") {
        record.status = "stopped";
        record.completedAt ??= Date.now();
      }
      await abandonStartup();
      releaseSlot();
      this.drainQueue();
      return;
    }

    // Scope/admission is acquired only now, after capacity and isolation are
    // established. Queued items never hold files; role/claims are revalidated here.
    let prepared: { scopedFiles?: ReturnType<typeof prepareScopedFiles> };
    try {
      // Worktree creation yields after dequeue. Recheck the caller's live
      // authorization before acquiring claims or starting the Worker.
      if (record.worktree) {
        const blocked = options.workflowAdmission?.validateBeforeAdmission() ?? options.preStartCheck?.();
        if (blocked) throw new Error(blocked);
      }
      prepared = reserved ?? this.reserveDurable(id, type, prompt, options, worktreeCwd ?? ctx.cwd, { pi, ctx });
    } catch (error) {
      detach(); releaseSlot();
      this.releaseQueuedRequest(id, "rejected", error instanceof Error ? error.message : String(error));
      if (record.worktree) {
        try { await cleanupWorktree(ctx.cwd, record.worktree, options.description); }
        catch { /* preserve the admission error */ }
      }
      throw error;
    }
    const scopedFiles = prepared.scopedFiles;

    record.status = "running";
    record.waitReason = undefined;
    record.startedAt = Date.now();
    this.syncAttemptHistory(record);
    if (options.isBackground || options.cooperation) {
      if (slot) slot.held = false;
      const seat = this.liveSeats.get(id);
      if (seat) seat.running = true;
    }
    this.onStart?.(record);

    // The parent is captured when spawn() is called. Queued agents may start
    // after their caller has finished, so consulting ambient state here would
    // lose or misattribute the relationship.
    const parentRecord = record.parentId ? this.agents.get(record.parentId) : undefined;
    const rawParent = parentRecord ? getConfig(parentRecord.type) : undefined;
    const inherited = parentRecord?.roleSnapshot?.tools;
    const parentConfig = rawParent && inherited ? {
      ...rawParent,
      builtinToolNames: rawParent.builtinToolNames.filter(name => inherited.includes(name)),
    } : rawParent;

    // Resolve partitions from child record for partitioned state
    const childPartitions = record.invocation?.partitions;

    let finalizing = false;
    const promise = activeAgentStorage.run(id, async () => {
      const lane = options.workerLease;
      const admission = options.workflowAdmission;
      const continuation = lane && admission?.dynamic ? lane.pool.acquire(lane.channel, lane.lane,
        JSON.stringify([this.ownerKey(ctx), this.persistence?.runId, this.persistence?.generation, admission.rootId,
          admission.ownerEpoch, admission.decisionId, admission.dynamic.template, admission.expectedRoleDigest]), id, lane.max) : undefined;
      return runAgent(ctx, type, prompt, {
        continuation,
        pi,
        agentId: id,
        model: options.model,
        modelInput: options.modelInput,
        roleSnapshot: record.roleSnapshot,
        maxTurns: options.maxTurns,
        dispatchBudget,
        quotas: options.maxSpendTokens !== undefined ? { maxTokens: options.maxSpendTokens } : undefined,
        isolated: options.isolated,
        scopedFiles,
        permissionOwner: this.permissionOwnerFor(record, ctx),
        desktopToolsFor: continuation ? undefined : (input) => this.createWorkerDesktopTools(id, record, ctx, input),
        searchApproval: async (resources, signal, purpose) => {
          if (!ctx?.hasUI || typeof ctx.ui?.confirm !== "function" || signal?.aborted) return false;
          try {
            // Pass the abort signal through so the dialog is withdrawn as soon
            // as the call is cancelled or times out (Pi ExtensionUIDialogOptions).
            return await ctx.ui.confirm("Allow external search?", searchPrompt(resources, purpose), { signal });
          } catch { return false; }
        },
        inheritContext: options.inheritContext,
        thinkingLevel: options.thinkingLevel,
        currentLevel: record.currentLevel,
        levelLimit: record.invocation?.levelLimit,
        parentConfig,
        partitions: childPartitions ? [...childPartitions] : undefined,
        correlationId: record.correlationId,
        resumeSessionFile: options.resumeSessionFile,
        isolation: options.isolation ?? (options.resumeSessionFile ? "resume" : undefined),
        cwd: worktreeCwd,
        worktreeSourceRoot,
        signal: record.abortController!.signal,
        hooks: this.hooks,
        spawnedAt: record.spawnedAt,
        onContextBuilt: (timestamp) => {
          record.contextBuiltAt = timestamp;
        },
        onToolActivity: (activity) => {
          this.trackDurableTool(id, activity);
          if (activity.type === "end") record.toolUses++;
          options.onToolActivity?.(activity);
        },
        trustedBash: (() => {
          const d = this.durable.get(id);
          return d ? {
            attemptId: d.trustedAttemptId,
            onSettlement: (evidence: TrustedForegroundBashSettlement) => this.observeTrustedBashSettlement(id, d, evidence),
            onBackgroundTask: (event: TrustedBackgroundTaskEvent) => this.observeBackgroundTask(id, d, event),
          } : undefined;
        })(),
        onTurnEnd: (turnCount) => {
          const previous = this.lastTurnCounts.get(id) ?? 0;
          const delta = Math.max(0, turnCount - previous);
          this.lastTurnCounts.set(id, turnCount);
          if (delta > 0) {
            this.sessionUsage.totalTurns += delta;
          }
          const maxTurns = this.sessionLimits.maxTotalTurnsPerSession;
          if (maxTurns !== undefined && this.sessionUsage.totalTurns >= maxTurns) {
            record.abortController?.abort();
            record.error = `${SESSION_TURN_LIMIT_PREFIX} (${this.sessionUsage.totalTurns}/${maxTurns})`;
          }
          // Budget warning at 80% of limits
          this.checkBudgetWarning();
          options.onTurnEnd?.(turnCount);
        },
        onTextDelta: options.onTextDelta,
        onAssistantUsage: (usage) => {
          addUsage(record.lifetimeUsage, usage);
          this.checkAgentSpend(record);
          options.onAssistantUsage?.(usage);
        },
        onCompaction: (info) => {
          record.lastCompaction = info;
          if (!info.aborted) {
            record.compactionCount++;
            if (info.usage) addUsage(record.lifetimeUsage, info.usage);
          }
          this.onCompact?.(record, info);
          options.onCompaction?.(info);
        },
        onBeforePrompt: async (session) => {
          this.assertDispatchAllowed();
          const d = this.durable.get(id);
          if (d) {
            if (!session.sessionId) throw new Error("child session identity unavailable");
            // attempts.child_id is UNIQUE. Bind the exact session/request pair.
            if (continuation) d.workerSessionId = session.sessionId;
            const childId = continuation ? JSON.stringify([session.sessionId, id]) : session.sessionId;
            d.ledger.bind(id, d.generation, childId);
            d.childId = childId;
            d.ledger.start(id, d.generation);
            d.started = true;
          }
          await this.messaging?.onBeforePrompt(id, session);
          this.assertDispatchAllowed();
          this.assertTurnBudget();
          if (options.workflowAdmission && (!options.workflowAdmission.expectedRoleDigest || this.workflowRoleDigest(type, pi, ctx) !== options.workflowAdmission.expectedRoleDigest)) throw new Error("workflow role binding changed before prompt");
          const refusal = options.workflowAdmission?.validateBeforePrompt();
          if (refusal) throw new Error(refusal);
        },
        onSessionCreated: (session) => {
          record.session = session;
          this.messaging?.onSessionCreated(id, session);
          return options.onSessionCreated?.(session);
        },
        messaging: this.messaging && !continuation ? {
          createReplyTool: (input: ReplyEligibility) => this.messaging!.createReplyTool(input),
          createAskCoordinatorTool: (input: ReplyEligibility) => this.messaging!.createAskCoordinatorTool?.(input),
        } : undefined,
      });
    })
      .then(async ({ responseText, session, aborted, timedOut, steered, validationResults, validated, error, outcome, outcomeReason }) => {
        const durable = this.durable.get(id);
        if (durable) {
          durable.resolved = true;
          if (options.workerLease && (!session.isIdle || session.isRetrying || session.sessionId !== durable.workerSessionId))
            durable.uncertainty ??= "Worker request is not idle on its admitted session";
          if (aborted || timedOut) durable.uncertainty ??= `Runner interrupted: ${timedOut ? "timeout" : "aborted"}`;
          // A provider error can be the final turn of a normally settled Pi run.
          // Require positive host evidence; never infer settlement from the error.
          else if (error && !(session?.isIdle === true && session.isRetrying === false)) {
            durable.uncertainty ??= "Provider error without confirmation that Pi is idle and not retrying";
          }
        }
        record.result = responseText;
        // A leased session belongs to its lane, never to a historical request.
        record.session = options.workerLease ? undefined : session;
        // A surfaced model/provider error (no thrown exception) is still a
        // failure: record it as an error status so dashboards and automation
        // do not treat a model-less run as completed.
        const status = error ? "error" : aborted ? "aborted" : steered ? "steered" : "completed";

        // Surface a quota-timeout cause so the UI/dashboard can show *why* the
        // agent was aborted, instead of a bare "aborted" with no explanation.
        if (timedOut) {
          record.error = "Duration quota exceeded";
        }

        // Explicit outcome contract (R4): record the runner-derived outcome on
        // the result payload so get_subagent_result and the task notifications
        // present budget cuts as blocked_budget and silent runs as
        // not_executed — an empty result is never a successful completion.
        if (outcome) {
          record.outcome = outcome;
          record.outcomeReason = outcomeReason;
        }
        // The session turn-limit gate aborts through the parent signal, which
        // the runner can only classify as an external stop. Re-label it as a
        // budget cut using the structured limit message recorded by onTurnEnd.
        if (aborted && record.error?.startsWith(SESSION_TURN_LIMIT_PREFIX)) {
          if (outcome === "executed") {
            record.outcome = "executed";
            record.outcomeReason = `${record.error} — agent executed work before the cut; output may be incomplete.`;
          } else {
            record.outcome = "blocked_budget";
            record.outcomeReason = record.error;
          }
        }

        // Store validation results on the record
        if (validationResults) {
          record.validationResults = validationResults;
          record.validated = validated;

          // Append validation feedback when validators fail
          if (!validated) {
            let failedFeedback = "";
            for (const r of validationResults) {
              if (r.passed) continue;
              let details = "";
              for (const c of r.criteria) {
                if (!c.passed) {
                  details += `\n  - ${c.criterion}: ${c.feedback}`;
                }
              }
              if (failedFeedback) failedFeedback += "\n\n";
              failedFeedback += `[${r.agentId}] ${r.summary}${details}`;
            }
            record.result = (record.result ?? "") +
              `\n\n---\n## Validation Feedback (FAILED)\n${failedFeedback}`;
          }
        }

        finalizing = true;
        await this.finalizeAgent(record, ctx, options.description, !!options.isBackground, detach, status, error);
        return responseText;
      })
      .catch(async (err) => {
        if (options.workerLease) record.session = undefined;
        if (finalizing) throw err;
        const errorMsg = err instanceof Error ? err.message : String(err);
        // Map the runner's error-code vocabulary to the outcome contract (R4)
        // so a run that never executed (depth/model failures, hook gates) is
        // still classified instead of left outcome-less.
        if (err instanceof AgentRunnerError) {
          const derived = outcomeFromRunnerErrorCode(err.code, errorMsg, err.context);
          if (derived) {
            record.outcome = derived.outcome;
            record.outcomeReason = derived.reason;
          }
        }
        await this.finalizeAgent(record, ctx, options.description, !!options.isBackground, detach, "error", errorMsg);
        return "";
      });

    void promise.then(
      (text) => this.resolveCompletion(id, text),
      (err) => this.rejectCompletion(id, err),
    );
  }

  /**
   * Shared cleanup for agent completion (success or error).
   * Handles status/error assignment, output flush, worktree cleanup,
   * and background queue drain. Called from both .then() and .catch() after
   * result-specific logic.
   */
  private async finalizeAgent(
    record: AgentRecord,
    ctx: ExtensionContext,
    description: string,
    isBackground: boolean,
    detach: () => void,
    status?: "completed" | "aborted" | "steered" | "error",
    error?: string,
  ): Promise<void> {
    this.releaseWorkerDesktop(record.id);
    // Don't overwrite status if externally stopped via abort()
    if (record.status !== "stopped" && status) {
      record.status = status;
    }
    record.completedAt ??= Date.now();
    this.syncAttemptHistory(record);
    if (record.status === "stopped" || record.status === "aborted" || record.status === "error") {
      // Abnormal termination of the owning attempt cancels dependent
      // background commands even when the runner ended without abort().
      this.notifyOwnerStopped(record.id, `agent ${record.id} ${record.status}`);
    }
    if (error) record.error = error;

    detach();

    // Final flush of streaming output file
    if (record.outputCleanup) {
      try { record.outputCleanup(); } catch { /* ignore */ }
      record.outputCleanup = undefined;
    }

    // Clean up worktree if used
    if (record.worktree) {
      try {
        const wtResult = await cleanupWorktree(ctx.cwd, record.worktree, description);
        record.worktreeResult = wtResult;
        if (wtResult.hasChanges || wtResult.error) {
          record.result = (record.result ?? "") +
            `\n\n---\nDetached worktree preserved at \`${wtResult.path ?? record.worktree.path}\` for explicit review; no automatic commit, branch, or merge was performed.` +
            (wtResult.error ? ` (${wtResult.error})` : "");
        }
      } catch (error) {
        record.result = (record.result ?? "") + `
Worktree cleanup failed at ${record.worktree.path}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }

    // A durable receipt must commit before any completion observer is notified.
    // If it cannot commit, the attempt remains unresolved and the runtime is
    // degraded; the record is surfaced as an error, never as a success.
    try {
      this.finishDurable(record);
    } catch (error) {
      record.status = "error";
      record.error = `durable persistence failed: ${error instanceof Error ? error.message : String(error)}`;
      record.completedAt = Date.now();
    }

    try { this.messaging?.onFinalized(record.id, record); } catch { /* messaging audit must not hide completion */ }

    // Background agent bookkeeping
    if (isBackground || record.cooperation) {
      this.liveSeats.delete(record.id);
      if (isBackground) try { this.onComplete?.(record); } catch { /* ignore completion side-effect errors */ }
      this.drainQueue();
    }
  }

  /** Start queued agents up to the concurrency limit, revalidating each at dequeue. */
  private drainQueue() {
    // A cancelled worker can retain its durable seat pending observation.
    // Reject exhausted requests without waiting for the seat to be released.
    const budgetError = this.turnBudgetError();
    if (!budgetError && this.dispatchDeniedReason()) return;
    // Keep FIFO within each class without blocking unrelated classes.
    let head = 0, waiting = 0;
    while (head < this.queue.length) {
      const next = this.queue[head];
      const record = this.agents.get(next.id);
      if (record?.status !== "queued") { head++; continue; }
      const kind = this.category(next.args.options);
      if (!budgetError && this.getConcurrency(kind).full) {
        this.queue[waiting++] = next;
        head++;
        continue;
      }
      let dequeueError = budgetError;
      if (budgetError) {
        this.queuedPermissions.delete(next.id);
      } else if (this.roleRegistryReady() && !this.roleAvailable(next.args.type)) {
        dequeueError = `role "${next.args.type}" is unavailable or disabled at dequeue`;
      } else {
        try {
          const fresh = this.roleSnapshotFor(
            next.args.type,
            next.args.options,
            record.parentId ? this.agents.get(record.parentId) : undefined,
            { pi: next.args.pi, ctx: next.args.ctx },
          );
          if (record.roleSnapshot && fresh) {
            const revalidated = revalidateRoleSnapshot(record.roleSnapshot as RoleSnapshot, fresh);
            if (!revalidated.ok) {
              dequeueError = `${revalidated.reason ?? "role snapshot changed after queueing"}; queued request will not start`;
            }
          } else if (fresh) {
            record.roleSnapshot = fresh;
          }
        } catch (error) {
          dequeueError = error instanceof Error ? error.message : String(error);
        }
      }
      if (!dequeueError) {
        // Recheck the permission snapshot (owner, project trust, epoch and
        // resolved mode) and Worker owner immediately before any queued start.
        dequeueError = this.queuedPermissionError(next.id, next.args.ctx);
      }
      if (dequeueError) {
        head++;
        record.status = "error";
        record.error = dequeueError;
        record.waitReason = undefined;
        record.completedAt = Date.now();
        this.releaseQueuedRequest(next.id, "rejected", dequeueError);
        this.sessionUsage.spawnedAgents--;
        try { this.finishDurable(record); } catch { /* unresolved */ }
        try { this.messaging?.onFinalized(record.id, record); } catch { /* preserve startup failure */ }
        try { this.onComplete?.(record); } catch { /* ignore */ }
        this.rejectCompletion(next.id, new Error(dequeueError));
        continue;
      }
      this.queuedPermissions.delete(next.id);
      head++;
      const slot = { held: true };
      this.liveSeats.set(next.id, { kind, running: false });
      // startAgent is async — handle late failures via catch
      this.startAgent(next.id, record, next.args, slot).catch((err) => {
        this.liveSeats.delete(next.id);
        // Late failure (e.g. strict worktree-isolation) — clean up counters,
        // surface on the record so the user/agent can see it via /agents, then keep draining.
        this.sessionUsage.spawnedAgents--;
        record.status = "error";
        record.error = err instanceof Error ? err.message : String(err);
        record.completedAt = Date.now();
        this.releaseQueuedRequest(next.id, "rejected", record.error);
        try { this.finishDurable(record); } catch { /* leave unresolved for reconciliation */ }
        try { this.messaging?.onFinalized(record.id, record); } catch { /* preserve startup failure */ }
        this.rejectCompletion(next.id, err instanceof Error ? err : new Error(String(err)));
        this.onComplete?.(record);
        this.drainQueue();
      });
    }
    this.queue.length = waiting;
  }

  /**
   * Spawn an agent and wait for completion (foreground use).
   * Foreground agents bypass the concurrency queue.
   */
  async spawnAndWait(
    pi: ExtensionAPI,
    ctx: ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: Omit<SpawnOptions, "isBackground">,
  ): Promise<AgentRecord> {
    const id = this.spawn(pi, ctx, type, prompt, { ...options, isBackground: false });
    const record = this.agents.get(id)!;
    await record.promise;
    return record;
  }

  assertResumable(record: AgentRecord): void {
    const id = record.id;
    if (record.status === "running" || record.status === "queued") {
      throw new Error("Cannot safely resume: the previous attempt is still active");
    }
    const original = this.agentContexts.get(id);
    const parent = record.parentId ? this.agents.get(record.parentId) : undefined;
    if (record.parentId && !parent) throw new Error("Cannot safely resume: original parent is unavailable");
    if (record.roleSnapshot) {
      const fresh = original && this.roleSnapshotFor(record.type, original.constraints, parent, original);
      if (!fresh || !revalidateRoleSnapshot(record.roleSnapshot as RoleSnapshot, fresh).ok) {
        throw new Error("Cannot safely resume: role permissions changed or are unavailable");
      }
    }
    const oldDurable = this.durable.get(id);
    if (oldDurable) {
      const oldRow = oldDurable.ledger.getAttempt(id);
      if (oldRow.stopped !== 1 || !["reported", "not-started", "accepted"].includes(String(oldRow.state))) {
        throw new Error(`Cannot safely resume: previous attempt is ${String(oldRow.state)} and its stop is not confirmed; reconcile or observe it first`);
      }
    }
  }

  /**
   * Resume an existing agent session with a new prompt.
   */
  async resume(
    id: string,
    prompt: string,
    signal?: AbortSignal,
  ): Promise<AgentRecord | undefined> {
    this.assertDispatchAllowed();
    this.assertTurnBudget();
    const record = this.agents.get(id);
    if (!record?.session) return undefined;
    this.assertResumable(record);
    const oldDurable = this.durable.get(id);
    if (oldDurable) {
      const sessionFile = (record.session as AgentSession & { sessionFile?: string }).sessionFile;
      if (!sessionFile || !existsSync(sessionFile)) {
        throw new Error("Cannot safely resume: previous child transcript is unavailable (in-memory or missing session file)");
      }
      const host = this.agentContexts.get(id);
      if (!host) throw new Error("Cannot safely resume: original host context is unavailable");
      if (this.roleRegistryReady() && !this.roleAvailable(record.type)) throw new Error(`Cannot safely resume: role "${record.type}" is unavailable or disabled`);
      if (!prompt.trim()) throw new Error("Cannot safely resume: replacement prompt is required");
      const description = `Resume ${id}`;
      const newId = randomUUID().slice(0, 17);
      oldDurable.ledger.claimContinuation(oldDurable.runId, oldDurable.generation, id, newId, "agent-resume");
      try {
        const spawnedId = activeAgentStorage.run(record.parentId ?? "", () => this.spawn(host.pi, host.ctx, record.type, prompt, {
          ...host.constraints,
          description,
          isBackground: false,
          signal,
          currentLevel: record.currentLevel,
          resumeSessionFile: sessionFile,
          resumeFromId: id,
          origin: "agent",
          dispatchId: newId,
        } as SpawnOptions));
        if (spawnedId !== newId) throw new Error("continuation dispatch identity mismatch");
      } catch (error) {
        try { oldDurable.ledger.releaseContinuationClaim(oldDurable.runId, oldDurable.generation, id, newId); } catch { /* ignore */ }
        throw error;
      }
      // A continuation is a new attempt: invalidate approvals/tasks bound to
      // the old attempt identity even though the old transcript is reused.
      this.rotateAttemptToken(record, "superseded");
      this.notifyOwnerStopped(id, "worker attempt superseded by resume");
      const fresh = this.agents.get(newId)!;
      await fresh.promise;
      return fresh;
    }

    record.status = "running";
    record.startedAt = Date.now();
    record.completedAt = undefined;
    record.result = undefined;
    record.error = undefined;
    // The outcome describes the run this record came from; a resume starts a
    // new outcome cycle (cleared here, re-derived below from the resume text).
    record.outcome = undefined;
    record.outcomeReason = undefined;
    // Same-record resume is a new attempt for authorization binding purposes.
    this.rotateAttemptToken(record);
    this.notifyOwnerStopped(id, "worker attempt resumed");

    try {
      const responseText = await resumeAgent(record.session, prompt, {
        agentId: id,
        hooks: this.hooks,
        onToolActivity: (activity) => {
          if (activity.type === "end") record.toolUses++;
        },
        onAssistantUsage: (usage) => {
          addUsage(record.lifetimeUsage, usage);
        },
        onCompaction: (info) => {
          record.lastCompaction = info;
          if (!info.aborted) {
            record.compactionCount++;
            if (info.usage) addUsage(record.lifetimeUsage, info.usage);
          }
          this.onCompact?.(record, info);
        },
        signal,
      });
      record.status = "completed";
      record.result = responseText;
      record.completedAt = Date.now();
      this.syncAttemptHistory(record);
      // R4 on the resume path: a resumed agent that returns empty output is
      // not_executed, never a silent successful completion.
      if (responseText.trim()) {
        record.outcome = "executed";
        record.outcomeReason = undefined;
      } else {
        record.outcome = "not_executed";
        record.outcomeReason = "Agent produced no output after resume.";
      }
    } catch (err) {
      record.status = "error";
      record.error = err instanceof Error ? err.message : String(err);
      record.completedAt = Date.now();
      this.syncAttemptHistory(record);
    }

    return record;
  }

  getRecord(id: string): AgentRecord | undefined {
    return this.agents.get(id);
  }

  listAgents(): AgentRecord[] {
    return [...this.agents.values()].sort(
      (a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0),
    );
  }

  /**
   * Get the correlation id of a previously-spawned agent. Returns
   * `undefined` if the id is unknown or the record was created before
   * the `correlationId` field was added. Safe to call from the UI, log
   * helpers, and the `/agents health` report.
   */
  getCorrelationId(id: string): string | undefined {
    return this.agents.get(id)?.correlationId;
  }

  abort(id: string): boolean {
    const record = this.agents.get(id);
    if (!record) return false;

    // Remove from queue if queued (including mid-startAgent worktree setup).
    if (record.status === "queued") {
      this.queue = this.queue.filter(q => q.id !== id);
      record.status = "stopped";
      record.waitReason = undefined;
      record.completedAt = Date.now();
      this.syncAttemptHistory(record);
      try { this.messaging?.onStopping(id, "cancelled while queued"); } catch { /* ignore */ }
      this.releaseQueuedRequest(id, "cancelled", "cancelled while queued");
      // Queued agents never start, so finalizeAgent/onComplete would not run.
      this.finishDurable(record);
      try { this.messaging?.onFinalized(id, record); } catch { /* ignore */ }
      this.resolveCompletion(id, "");
      try { this.onComplete?.(record); } catch { /* ignore completion side-effect errors */ }
      return true;
    }
    if (record.status === "running") {
      try { this.messaging?.onStopping(id, "cancelled by coordinator"); } catch { /* ignore */ }
      record.abortController?.abort();
      record.status = "stopped";
      record.completedAt = Date.now();
      this.syncAttemptHistory(record);
      this.releaseWorkerDesktop(id);
      this.notifyOwnerStopped(id, `agent ${id} stopped by coordinator`);
      // If runAgent has not been wired yet (worktree setup), the startAgent
      // abandon path settles the gate. Once the run promise exists, it settles.
      return true;
    }
    return false;
  }

  /** Callback invoked when a record is removed from the agent map (cleanup). */
  onRecordRemoved?: (id: string) => void;

  /** Dispose a record's session and remove it from the map. */
  private removeRecord(id: string, record: AgentRecord): void {
    this.syncAttemptHistory(record);
    this.releaseWorkerDesktop(id);
    record.session?.dispose?.();
    record.session = undefined;
    this.agents.delete(id);
    this.agentOwners.delete(id);
    this.agentContexts.delete(id);
    this.lastTurnCounts.delete(id);
    this.completionGates.delete(id);
    this.queuedPermissions.delete(id);
    try { this.messaging?.onRemoved(id); } catch { /* ignore */ }
    // Notify external observers (e.g. index.ts) so they can purge agentActivity
    this.onRecordRemoved?.(id);
  }

  private checkBudgetWarning(): void {
    const handler = this.onBudgetWarning;
    if (!handler) return;
    const { maxAgentsPerSession, maxTotalTurnsPerSession } = this.sessionLimits;

    // Once-per-threshold guards: each warning fires a single time per session,
    // instead of re-spamming on every turn_end while above the line.
    const fire = (key: string, type: BudgetWarningType): void => {
      if (this.firedBudgetThresholds.has(key)) return;
      this.firedBudgetThresholds.add(key);
      handler(type, this.sessionUsage, { maxAgents: maxAgentsPerSession ?? 0, maxTurns: maxTotalTurnsPerSession ?? 0 });
    };

    if (maxAgentsPerSession !== undefined && maxAgentsPerSession > 0) {
      const pct = this.sessionUsage.spawnedAgents / maxAgentsPerSession;
      if (pct >= 0.9) fire("agents_90", "agents_at_90");
      else if (pct >= 0.8) fire("agents_80", "agents_at_80");
    }
    if (maxTotalTurnsPerSession !== undefined && maxTotalTurnsPerSession > 0) {
      const pct = this.sessionUsage.totalTurns / maxTotalTurnsPerSession;
      if (pct >= 0.9) fire("turns_90", "turns_at_90");
      else if (pct >= 0.8) fire("turns_80", "turns_at_80");
    }
  }

  /**
   * Per-subagent spend warnings: fire once at 50/80/100% of the per-agent
   * token cap based on lifetime usage accumulated so far.
   */
  private checkAgentSpend(record: AgentRecord): void {
    const handler = this.onBudgetWarning;
    const limit = this.perAgentTokenLimit;
    if (!handler || limit <= 0) return;
    if (!record.spendFlags) record.spendFlags = new Set();
    const used = totalTokens(record.lifetimeUsage);
    const pct = used / limit;
    for (const [threshold, type] of [[0.5, "spend_50"], [0.8, "spend_80"], [1, "spend_100"]] as const) {
      const key = `${threshold * 100}`;
      if (pct >= threshold && !record.spendFlags.has(key)) {
        record.spendFlags.add(key);
        handler(type, this.sessionUsage, { maxAgents: 0, maxTurns: 0 });
      }
    }
  }

  private cleanup() {
    // Aggressive cleanup: remove inactive records after cleanupTtlMs.
    // Default 60s keeps memory usage low during long sessions.
    const cutoff = Date.now() - this.cleanupTtlMs;
    let removed = 0;
    for (const [id, record] of this.agents) {
      if (record.status === "running" || record.status === "queued") continue;
      if ((record.completedAt ?? 0) >= cutoff) continue;
      this.removeRecord(id, record);
      removed++;
    }
    if (removed > 0) {
      logger.debug(`Cleanup: removed ${removed} stale agent records (TTL: ${this.cleanupTtlMs}ms)`);
    }
  }

  /**
   * Remove all completed/stopped/errored records immediately.
   * Called on session start/switch so tasks from a prior session don't persist.
   */
  clearCompleted(): void {
    for (const [id, record] of this.agents) {
      if (record.status === "running" || record.status === "queued") continue;
      this.removeRecord(id, record);
    }
  }

  /** Whether any agents are still running or queued. */
  hasRunning(): boolean {
    return [...this.agents.values()].some(
      r => r.status === "running" || r.status === "queued",
    );
  }

  /** Snapshot in-flight completion gates before requesting cancellation. */
  pendingCompletions(): Promise<unknown>[] {
    return [...this.agents.values()]
      .filter(record => record.status === "running" || record.status === "queued")
      .map(record => record.promise)
      .filter((promise): promise is Promise<string> => !!promise);
  }

  /** Abort all running and queued agents immediately. */
  abortAll(): number {
    let count = 0;
    this.queue = [];
    // Settle every non-terminal record — including agents dequeued into
    // async startAgent() worktree setup (status still "queued", no longer
    // in this.queue). Those never reach finalizeAgent on their own.
    for (const record of this.agents.values()) {
      if (record.status === "queued") {
        record.status = "stopped";
        record.waitReason = undefined;
        record.completedAt = Date.now();
        this.syncAttemptHistory(record);
        try { this.messaging?.onStopping(record.id, "aborted while queued"); } catch { /* ignore */ }
        this.releaseQueuedRequest(record.id, "cancelled", "cancelled while queued");
        this.finishDurable(record);
        try { this.messaging?.onFinalized(record.id, record); } catch { /* ignore */ }
        this.resolveCompletion(record.id, "");
        try { this.onComplete?.(record); } catch { /* ignore completion side-effect errors */ }
        count++;
      } else if (record.status === "running") {
        // onComplete fires via finalizeAgent when the run settles
        try { this.messaging?.onStopping(record.id, "aborted"); } catch { /* ignore */ }
        record.abortController?.abort();
        record.status = "stopped";
        record.completedAt = Date.now();
        this.syncAttemptHistory(record);
        this.releaseWorkerDesktop(record.id);
        this.notifyOwnerStopped(record.id, `agent ${record.id} aborted with all agents`);
        count++;
      }
    }
    return count;
  }

  /** Wait for all running and queued agents to complete (including queued ones). */
  async waitForAll(): Promise<void> {
    // Loop because drainQueue respects the concurrency limit — as running
    // agents finish they start queued ones, which need awaiting too.
    while (true) {
      this.drainQueue();
      const pending = [...this.agents.values()]
        .filter(r => r.status === "running" || r.status === "queued")
        .map(r => r.promise)
        .filter(Boolean);
      if (pending.length === 0) break;
      await Promise.allSettled(pending);
    }
  }

  dispose() {
    clearInterval(this.cleanupInterval);
    this.queue = [];
    this.queuedPermissions.clear();
    this.ownerStopListeners.clear();
    this.activeAttemptClaims.clear();
    this.backgroundCommandSeats.clear();
    this.liveSeats.clear();
    this.concurrencyListeners.clear();
    this.resolver = undefined;
    // Settle every non-terminal record — queue members, dequeued-but-still-
    // starting (status "queued"), and running. Clearing the gate map alone
    // would leave spawn-time promises pending for waitForAll()/get-result.
    for (const [id, record] of this.agents) {
      if (record.status === "queued" || record.status === "running") {
        if (record.status === "running") {
          record.abortController?.abort();
        }
        record.status = "stopped";
        record.completedAt = Date.now();
        this.syncAttemptHistory(record);
        this.resolveCompletion(id, record.result ?? "");
      } else {
        this.syncAttemptHistory(record);
      }
      this.releaseWorkerDesktop(id);
      record.session?.dispose();
    }
    for (const id of [...this.activeDesktopRuns.keys()]) this.releaseWorkerDesktop(id);
    this.agents.clear();
    this.lastTurnCounts.clear();
    this.completionGates.clear();
    // Prune any orphaned git worktrees (crash recovery)
    try { pruneWorktrees(process.cwd()); } catch (err) { logger.warn("Failed to prune worktrees", { error: err instanceof Error ? err.message : String(err) }); }
  }
}
