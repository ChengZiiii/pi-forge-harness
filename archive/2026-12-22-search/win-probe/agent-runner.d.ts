/**
 * agent-runner.ts — Enterprise Agent Execution Engine
 *
 * Core execution engine that creates sessions, runs agents, collects results.
 * Enhanced with:
 * - Resource quotas (token budgets, time limits, tool limits)
 * - Circuit breaker for model calls
 * - Structured error classification
 * - Graceful degradation strategies
 * - Comprehensive telemetry and metrics
 */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type SearchPurpose } from "./forge/permission-policy.js";
import { type AgentSession, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type EffectiveConfig } from "./agent-types.js";
import { type CompactionSnapshot } from "./compaction-snapshot.js";
import { prepareScopedFiles } from "./forge/scoped-files.js";
import { type AgentHandoff } from "./handoff.js";
import { type HookRegistry } from "./hooks.js";
import { type AgentAbortReason, type AgentOutcome, type AgentRunnerErrorCode } from "./spend.js";
import type { AgentConfig, SubagentType, ThinkingLevel, ValidationResult } from "./types.js";
export declare class AgentRunnerError extends Error {
    readonly code: AgentRunnerErrorCode;
    readonly context?: Record<string, unknown> | undefined;
    constructor(message: string, code: AgentRunnerErrorCode, context?: Record<string, unknown> | undefined);
}
export declare function normalizeMaxTurns(n: number | undefined): number | undefined;
export declare function getDefaultMaxTurns(): number | undefined;
export declare function setDefaultMaxTurns(n: number | undefined): void;
export declare function getGraceTurns(): number;
export declare function setGraceTurns(n: number): void;
export declare function getMaxEndHookRevisions(): number;
/** Clamp end-hook revision budget to a safe finite 0..10 range (NaN/Inf → 0). */
export declare function clampMaxEndHookRevisions(n: number): number;
export declare function setMaxEndHookRevisions(n: number): void;
/**
 * True when a thrown error or soft assistant errorMessage looks like a model /
 * provider transport failure (auth, rate limit, unavailable). Used so the
 * circuit breaker trips on 401s during session.prompt — not on bad cwd / config
 * failures from createAgentSession (CHE-17).
 */
export declare function isModelTransportFailure(err: unknown): boolean;
export declare function isModelFailureMessage(message: string): boolean;
/**
 * Auth-shaped model failures that justify one automatic retry on the
 * session-default (parent) model — e.g. Explore's pinned haiku returning
 * PAID_MODEL_AUTH_REQUIRED / 401 while the parent model still works (CHE-15).
 */
export declare function isModelAuthFailure(message: string): boolean;
/** True when a pi-ai Model has zero cost on every dimension (free tier). */
export declare function isFreeModel(model: Model<Api>): boolean;
declare class ModelCircuitBreaker {
    private failures;
    private lastFailureAt;
    private state;
    /** Throw if the breaker is open and the recovery window has not elapsed. */
    assertAllow(): void;
    recordSuccess(): void;
    recordFailure(): void;
    /**
     * Run `fn` under the breaker. By default every rejection counts; pass
     * `countFailure` to ignore non-model errors (e.g. AbortError).
     */
    call<T>(fn: () => Promise<T>, options?: {
        countFailure?: (err: unknown) => boolean;
    }): Promise<T>;
    getState(): {
        state: string;
        failures: number;
        lastFailureAt: number;
    };
    /** Test helper — clear breaker state between cases. */
    reset(): void;
}
declare const globalCircuitBreaker: ModelCircuitBreaker;
/**
 * Resolve the effective configured model string for a spawned agent.
 *
 * A role's fixed model takes precedence over global defaults. When the role
 * does not pin a model, the setting may select a model or parent inheritance.
 */
export declare function resolveConfiguredModel(subagentModelSetting: string | undefined, agentModel: string | undefined): string | undefined;
export interface ToolActivity {
    type: "start" | "end";
    toolName: string;
    toolCallId?: string;
}
export interface ResourceQuotas {
    /** Max total tokens (input + output) before hard stop. */
    maxTokens?: number;
    /** Max execution duration in ms. */
    maxDurationMs?: number;
    /** Max number of tool calls. */
    maxToolCalls?: number;
}
export interface RunOptions {
    pi: ExtensionAPI;
    agentId?: string;
    model?: Model<Api>;
    /** Explicit task model reference (provider/model or non-qualified query). */
    modelInput?: string;
    /** Expected effective role snapshot captured by the manager. */
    roleSnapshot?: {
        model?: string;
        modelMode?: string;
        provider?: string;
        modelId?: string;
        reasoning?: string;
    };
    maxTurns?: number;
    signal?: AbortSignal;
    isolated?: boolean;
    scopedFiles?: ReturnType<typeof prepareScopedFiles>;
    /** Trusted host approval seam for external search roots; absent means deny. */
    searchApproval?: (resources: string[], signal?: AbortSignal, purpose?: SearchPurpose) => Promise<boolean>;
    inheritContext?: boolean;
    thinkingLevel?: ThinkingLevel;
    cwd?: string;
    onToolActivity?: (activity: ToolActivity) => void;
    onTextDelta?: (delta: string, fullText: string) => void;
    onSessionCreated?: (session: AgentSession) => void;
    /** Called after all subscriptions are installed, immediately before the first prompt. */
    onBeforePrompt?: (session: AgentSession) => void | Promise<void>;
    /** Session-scoped messaging bridge for an injectable child reply port. */
    messaging?: {
        createReplyTool(input: any): {
            name: string;
            tool: any;
        } | undefined;
    };
    /** Spawn isolation mode (worktree/resume) used to decide reply-port eligibility. */
    isolation?: string;
    /**
     * Optional host-provided worker desktop tools. The callback receives the
     * final role/tool surface and returns identity-bound custom tools; absent or
     * undefined means no desktop tools.
     */
    desktopToolsFor?: (input: {
        agentId?: string;
        type: string;
        agentConfig?: AgentConfig;
        toolNames: string[];
        isReadOnly: boolean;
        toolsSpecified: boolean;
        scopedFiles: boolean;
    }) => Array<{
        name: string;
        tool: any;
    }> | undefined;
    /** Persisted child transcript to fork into a fresh child identity for a new attempt. */
    resumeSessionFile?: string;
    onTurnEnd?: (turnCount: number) => void;
    onAssistantUsage?: (usage: {
        input: number;
        output: number;
        cacheWrite: number;
    }) => void;
    onCompaction?: (info: CompactionSnapshot) => void;
    skipValidators?: boolean;
    onValidationComplete?: (results: ValidationResult[]) => void;
    currentLevel?: number;
    levelLimit?: number;
    parentConfig?: EffectiveConfig;
    partitions?: readonly string[];
    /** Short correlation id (8 hex chars). Set by AgentManager at spawn. */
    correlationId?: string;
    hooks?: HookRegistry;
    spawnedAt?: number;
    onContextBuilt?: (timestamp: number) => void;
    /** Resource quotas for this run. */
    quotas?: ResourceQuotas;
    /**
     * Override the module-level `maxEndHookRevisions` setting for this run.
     * `0` = fail closed on `subagent:end` block with no revision turn.
     */
    maxEndHookRevisions?: number;
}
export interface RunResult {
    responseText: string;
    session: AgentSession;
    aborted: boolean;
    /** True when the run was aborted because it exceeded its duration quota. */
    timedOut?: boolean;
    steered: boolean;
    validationResults?: ValidationResult[];
    validated?: boolean;
    handoff?: AgentHandoff;
    /** Execution metrics. */
    metrics: RunMetrics;
    /**
     * Set when the run ended because the model/provider errored on its final
     * turn (no thrown exception). Callers that key off status should treat a
     * non-empty `error` as a failure even though `session.prompt` resolved.
     */
    error?: string;
    /**
     * Structured reason when an internal budget gate (token/tool/duration/turn
     * quota) stopped the run. Absent for normal completion and external stops,
     * so a `blocked_budget` outcome is derivable rather than guessed from
     * error strings (R4 / AE2).
     */
    abortReason?: AgentAbortReason;
    /** Explicit outcome contract (R4): executed | blocked_budget | not_executed. */
    outcome?: AgentOutcome;
    /** Reason for the outcome — the structured abort message or a partial-progress note. */
    outcomeReason?: string;
}
export interface RunMetrics {
    durationMs: number;
    turns: number;
    toolCalls: number;
    tokensIn: number;
    tokensOut: number;
    tokensCacheWrite: number;
    contextBuiltAt?: number;
    latencyToFirstTokenMs?: number;
}
export declare function buildEffectivePrompt(ctx: ExtensionContext, prompt: string, options: RunOptions): string;
export declare function runAgent(ctx: ExtensionContext, type: SubagentType, prompt: string, options: RunOptions): Promise<RunResult>;
export declare function resumeAgent(session: AgentSession, prompt: string, options?: {
    agentId?: string;
    hooks?: HookRegistry;
    onToolActivity?: (activity: ToolActivity) => void;
    onAssistantUsage?: (usage: {
        input: number;
        output: number;
        cacheWrite: number;
    }) => void;
    onCompaction?: (info: CompactionSnapshot) => void;
    signal?: AbortSignal;
    inheritContext?: boolean;
    ctx?: ExtensionContext;
}): Promise<string>;
export declare function steerAgent(session: AgentSession, message: string): Promise<void>;
export declare function getAgentConversation(session: AgentSession): string;
export { globalCircuitBreaker };
