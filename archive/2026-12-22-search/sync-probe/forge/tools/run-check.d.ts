export declare const DEFAULT_TIMEOUT_SEC = 120;
export declare const MAX_TIMEOUT_SEC = 600;
export type CheckItem = {
    kind: "shell";
    cmd: string;
    timeoutSec?: number;
} | {
    kind: "contains";
    file: string;
    text: string;
};
export type CheckOutcome = {
    index: number;
    kind: "shell" | "contains";
    label: string;
    ok: boolean;
    detail: string;
    durationMs: number;
    comparable?: string;
};
export type ShellRunner = (cmd: string, opts: {
    cwd: string;
    timeoutMs: number;
    signal?: AbortSignal;
}) => Promise<{
    code: number | null;
    output: string;
    timedOut: boolean;
    aborted?: boolean;
    spawnError?: string;
}>;
export declare const OUTPUT_LIMIT = 2048;
export declare const defaultShellRunner: ShellRunner;
export declare function setShellRunnerForTests(runner: ShellRunner | null): void;
export declare function runCheck(item: CheckItem, worktree: string, signal?: AbortSignal): Promise<CheckOutcome>;
export declare function runChecks(checks: CheckItem[], worktree: string, signal?: AbortSignal): Promise<CheckOutcome[]>;
export declare function outcomesAllOk(outcomes: CheckOutcome[]): boolean;
export declare function formatOutcomes(outcomes: CheckOutcome[]): string;
