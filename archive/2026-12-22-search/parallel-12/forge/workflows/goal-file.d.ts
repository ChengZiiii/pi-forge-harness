export declare class GoalError extends Error {
    constructor(message: string);
}
export type GoalStatus = "queued" | "active" | "paused" | "completed" | "abandoned";
export type StopReason = "user" | "blocker" | "no-progress" | "budget-turns" | "budget-time" | "draft-conflict" | "transport-failures";
export type CheckItem = {
    kind: "shell";
    cmd: string;
    timeoutSec?: number;
} | {
    kind: "contains";
    file: string;
    text: string;
};
export type GoalInput = {
    goal: string;
    criteria: string[];
    checks: CheckItem[];
    constraints: string;
    nonGoals?: string[];
    maxTurns?: number;
    maxMinutes?: number;
};
export type LedgerEntry = {
    turn: number;
    revision: number;
    at: string;
    activity: boolean;
    writes: number;
    checks: number;
};
export type GoalDoc = {
    status: GoalStatus;
    created: string;
    /** Wall-clock budget anchor: when this goal last became active. Empty for
     *  queued goals and legacy files (budget falls back to `created`). */
    armedAt: string;
    updated: string;
    revision: number;
    session: string;
    maxTurns: number;
    turnsUsed: number;
    maxMinutes: number;
    stopReason?: StopReason;
    blocker?: string;
    goal: string;
    criteria: string[];
    checks: CheckItem[];
    constraints: string;
    nonGoals: string[];
    log: string[];
    ledger: LedgerEntry[];
};
export declare const DEFAULT_MAX_TURNS = 25;
export declare const DEFAULT_MAX_MINUTES = 4320;
export declare const HARD_MAX_TURNS = 200;
export declare const HARD_MAX_MINUTES: number;
export declare const DEFAULT_TIMEOUT_SEC = 120;
export declare const MAX_TIMEOUT_SEC = 600;
export declare const TRANSPORT_FAILURE_LIMIT = 3;
export declare const NO_PROGRESS_LIMIT = 2;
export declare function isGoalTerminal(status: string): boolean;
export declare function isGoalLive(status: string): boolean;
export declare function canTransitionGoal(from: string, to: string): boolean;
export declare function slugifyGoal(goal: string): string;
export declare function localDateNow(d?: Date): string;
export declare function goalFileName(date: string, slug: string, existingNames?: string[]): string;
export declare function atomicWrite(file: string, text: string): void;
export declare function validateGoalInput(input: Partial<GoalInput>): string[];
export declare function renderGoal(input: GoalInput, meta: {
    now: string;
    status: GoalStatus;
    created?: string;
    revision?: number;
    session?: string;
    turnsUsed?: number;
    armedAt?: string;
    stopReason?: StopReason;
    blocker?: string;
}): string;
export declare function parseGoal(text: string): GoalDoc;
export declare function parseGoalLoose(text: string): GoalDoc | null;
export declare function transitionGoal(text: string, to: GoalStatus, now: string, opts?: {
    session?: string;
    stopReason?: StopReason;
    blocker?: string;
}): string;
export declare function incTurns(text: string, now: string): string;
export declare function bumpBudget(text: string, addTurns: number, now: string): string;
export declare function budgetState(doc: GoalDoc): "ok" | "budget-turns" | "budget-time";
export declare function appendCheckLog(text: string, runId: string, outcomes: Array<{
    index: number;
    ok: boolean;
    detail: string;
    durationMs?: number;
    label: string;
}>, now: string): string;
export declare function appendLedger(text: string, entry: LedgerEntry, now: string): string;
export declare function carryHistory(newText: string, oldDoc: GoalDoc): string;
export declare function rankLiveGoals(entries: Array<{
    name: string;
    text: string;
}>): Array<{
    name: string;
    doc: GoalDoc;
}>;
export declare function rankQueuedGoals(entries: Array<{
    name: string;
    text: string;
}>): Array<{
    name: string;
    doc: GoalDoc;
}>;
export declare function completeCheckFailures(doc: GoalDoc, attestations: Array<{
    criterion: string;
    pass: boolean;
    evidence: string;
}>): string[];
