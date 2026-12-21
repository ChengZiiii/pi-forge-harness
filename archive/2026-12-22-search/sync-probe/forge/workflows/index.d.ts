import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ForgeLedger } from "../ledger.js";
export declare const MAX_FROZEN_CHECKS = 24;
export declare const MAX_TOTAL_CHECK_MS = 600000;
import { type CloseCheck, type PlanCheck } from "./plan-file.js";
import { type PlanModeState } from "../plan-policy.js";
import { type SwarmLedger, type SwarmTask } from "./swarm-scheduler.js";
export * as planFile from "./plan-file.js";
export * as goalFile from "./goal-file.js";
export * as crewGate from "./crew-gate.js";
export * as swarmScheduler from "./swarm-scheduler.js";
export { canonicalPlanContent, canonicalExecutionScope, evaluatePlanTool, planVersion } from "../plan-policy.js";
export type Decision = {
    id: string;
    session: string;
    object: string;
    generation: number;
    digest: string;
    action: "approve" | "approve_run" | "run" | "pause" | "resume" | "stop" | "reopen" | "discard" | "handoff";
    targetSession?: string;
    shownVersion?: string;
    expiresAt?: number;
    source?: string;
    scope?: string;
};
export type ExecutionAuthorization = {
    decisionId: string;
    digest: string;
    version: string;
    session: string;
    scope?: string;
    authorizedAt?: number;
};
export type GoalState = {
    maxMinutes: number;
    elapsedMinutes: number;
    turnsUsed: number;
    maxTurns: number;
    noProgress: number;
    completed?: boolean;
    description?: string;
    checks?: PlanCheck[];
    authorization?: string;
    startedAt?: number;
    lastTurnId?: string;
    progressSinceSettlement?: boolean;
    progressEventIds?: string[];
    continuationEvents?: string[];
    supervisionPaused?: boolean;
    completionEvidence?: Array<{
        pass: boolean;
        evidence: string;
    }>;
    activeSince?: number;
    completionRequested?: boolean;
    completionFailures?: string[];
};
export type WorkflowState = {
    session: string;
    object: string;
    generation: number;
    revision?: number;
    plan?: string;
    approvedDigest?: string;
    executionAuthorization?: ExecutionAuthorization;
    planCompletion?: {
        digest: string;
        evidence: CloseCheck[];
        checks: Array<{
            pass: boolean;
            evidence: string;
        }>;
    };
    mode: "solo" | "crew" | "swarm";
    paused: boolean;
    stopped: boolean;
    goal?: GoalState;
    swarm?: SwarmLedger;
    wave?: Record<string, number>;
    consumed: string[];
};
export type WorkflowDependencies = {
    /** Trusted host verifier, never connected to model text; must enforce expiration and one-time use transactionally. */
    verifyDecision?: (decision: Decision) => boolean;
    /** Must run the exact frozen checks and return evidence; no implementation means fail closed. */
    runChecks?: (checks: readonly PlanCheck[]) => Promise<Array<{
        pass: boolean;
        evidence: string;
    }>>;
    /** Verify a snapshot loaded from a trusted transactional store. */
    verifySnapshot?: (state: WorkflowState) => boolean;
    now?: () => number;
};
export declare function digestPlan(plan: string): string;
export declare function approvalDigest(state: WorkflowState): string;
export declare function workflowVersion(state: WorkflowState): string;
export declare function executionAuthorized(state: WorkflowState): boolean;
export declare function goalDigest(goal: GoalState): string;
export declare function goalAuthorized(goal: GoalState): boolean;
/** Record an attributed goal progress event once; repeated IDs are ignored. */
export declare function noteGoalProgress(state: WorkflowState, eventId: string, continuation?: boolean): boolean;
/** Queue a continuation event (e.g. explicit goal activation/resume) once. */
export declare function noteGoalContinuation(state: WorkflowState, eventId: string): boolean;
/** A closed plan is usable only for goal settlement, never as dispatch approval. */
export declare function verifiedPlanCompletion(state: WorkflowState): boolean;
export declare function goalPlanReady(state: WorkflowState): boolean;
/** In-memory rules facade. Durable storage, transactional claims and dispatch remain host responsibilities. */
export declare function registerWorkflows(pi: ExtensionAPI, dependencies?: WorkflowDependencies): {
    attach(ledger: ForgeLedger, runId: string, generation: number, sessionId: string): void;
    getMode(session: string): PlanModeState;
    setMode(session: string, mode: "normal" | "plan", selectedObject?: string, expectedEpoch?: number): PlanModeState;
    executionAuthorized(session: string, object: string): boolean;
    version(session: string, object: string): string;
    replace(state: WorkflowState, expectedGeneration: number): WorkflowState;
    bind(state: WorkflowState): void;
    getState(session: string, object: string): WorkflowState;
    snapshot(session: string): WorkflowState[];
    goalDecision(session: string): {
        action: "continue" | "stop";
        object: string | undefined;
        reason: string | undefined;
        queue: {
            object: string;
            reason: string | undefined;
        }[];
    };
    decisionDigest(session: string, object: string): string;
    handoff(session: string, object: string, targetSession: string): WorkflowState;
    decide(decision: Decision): WorkflowState;
    tick(session: string, object: string, task: number): WorkflowState;
    closeExecution(session: string, object: string, mode: "crew" | "swarm"): WorkflowState;
    recordProgress(session: string, object: string, eventId: string, options?: {
        continuation?: boolean;
    }): boolean;
    noteContinuation(session: string, object: string, eventId: string): boolean;
    goalContinuations(session: string, object: string): string[];
    accept(session: string, object: string, evidence: CloseCheck[], signal?: AbortSignal): Promise<{
        failures: string[];
        state: WorkflowState;
    }>;
    requestGoalCompletion(session: string, object: string): WorkflowState;
    failGoalCompletion(session: string, object: string, error: string): void;
    completeGoal(session: string, object: string, signal?: AbortSignal): Promise<{
        failures: string[];
        state: WorkflowState;
    }>;
    dispatch(session: string, object: string): SwarmTask[];
};
