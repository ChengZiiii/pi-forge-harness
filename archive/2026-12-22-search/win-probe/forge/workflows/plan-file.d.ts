export type PlanStatus = "draft" | "approved" | "done" | "abandoned" | "superseded";
export type PlanTask = {
    n: number;
    done: boolean;
    text: string;
    tickedAt?: string;
};
export type PlanDoc = {
    status: PlanStatus;
    created: string;
    updated: string;
    goal: string;
    sections: Map<string, string>;
    tasks: PlanTask[];
    acceptance: string[];
    checks: PlanCheck[];
};
export type PlanInput = {
    goal: string;
    context: string;
    approach: string;
    tasks: string[];
    risks: string;
    acceptance: string[];
    nonGoals?: string[];
    checks?: PlanCheck[];
};
export type PlanCheck = {
    kind: "shell";
    cmd: string;
    timeoutSec?: number;
} | {
    kind: "contains";
    file: string;
    text: string;
};
export type CloseCheck = {
    criterion: string;
    pass: boolean;
    evidence: string;
};
export declare class PlanError extends Error {
    constructor(message: string);
}
export declare function isTerminal(status: string): boolean;
export declare function canTransition(from: string, to: string): boolean;
export declare function slugify(goal: string): string;
export declare function localDate(d?: Date): string;
export declare function planFileName(date: string, slug: string, existingNames?: string[]): string;
export declare function validatePlanInput(input: Partial<PlanInput>): string[];
export declare function renderPlan(input: PlanInput, now: string, createdOverride?: string): string;
export declare function parsePlan(text: string): PlanDoc;
export declare function parsePlanLoose(text: string): PlanDoc | null;
export declare function tickTask(text: string, n: number, now: string): string;
export declare function transitionStatus(text: string, to: PlanStatus, now: string): string;
export type TerminalKind = "closed" | "abandoned" | "superseded";
export type TerminalSectionOptions = {
    reason?: string;
    successor?: string;
    checks?: CloseCheck[];
    outcomes?: Array<{
        index: number;
        ok: boolean;
        label: string;
        detail: string;
        durationMs: number;
    }>;
    outcomeOutputLimit?: number;
};
export declare function appendTerminalSection(text: string, kind: TerminalKind, opts?: TerminalSectionOptions, now?: string): string;
export declare function appendReopenSection(text: string, now?: string, reason?: string): string;
export declare function appendPlanCheckLog(text: string, runId: string, outcomes: Array<{
    index: number;
    ok: boolean;
    detail: string;
    durationMs?: number;
    label: string;
}>, now: string, detailLimit?: number): string;
export declare function progressOf(doc: PlanDoc): {
    total: number;
    done: number;
};
export declare function closeCheckFailures(doc: PlanDoc, checks: CloseCheck[]): string[];
export declare function rankActivePlans(entries: Array<{
    name: string;
    text: string;
}>): Array<{
    name: string;
    doc: PlanDoc;
}>;
