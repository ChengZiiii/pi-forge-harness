/**
 * policy.ts — shared command classification and second-based time budget for
 * every Forge-managed AI Bash call (spec: bound-shell-and-accelerate-search,
 * "AI 命令时限与跨角色保护").
 *
 * Categories (defaults / caps, in seconds):
 *   search   30 / 60    confirmed read-only searches (grep/rg/fd/find -type,
 *                       git grep, read-only pipelines of those)
 *   ordinary 120 / 600  everything else, including mixed/unknown pipelines
 *   build    600 / 3600 recognized build/test invocations
 *
 * Hard rules encoded here:
 * - A positive finite requested timeout is honored when shorter than the
 *   category cap; a value above the cap is clamped to the cap (the caller
 *   reports both numbers via `clamped`). Values are seconds — never guessed
 *   as milliseconds (120000 is not 120).
 * - Non-positive, non-finite or non-numeric timeouts throw before launch.
 * - A shorter remaining hard budget (worker/workflow deadline) always wins.
 * - Classification NEVER grants permission; it only picks the budget.
 * - Pipes/redirects/substitutions make a command non-search unless every
 *   segment is itself a confirmed read-only query.
 */
export type CommandKind = "search" | "build" | "ordinary";
export interface ShellPolicyResult {
    kind: CommandKind;
    /** Effective budget in seconds (including fractions). */
    seconds: number;
    /** True when the requested timeout was clamped up/down to the category cap. */
    clamped: boolean;
}
export declare const SEARCH_DEFAULT_SECONDS = 30;
export declare const SEARCH_MAX_SECONDS = 60;
export declare const ORDINARY_DEFAULT_SECONDS = 120;
export declare const ORDINARY_MAX_SECONDS = 600;
export declare const BUILD_DEFAULT_SECONDS = 600;
export declare const BUILD_MAX_SECONDS = 3600;
interface Token {
    word: string;
    op: "plain" | "quote";
}
export declare function splitShellWords(command: string): Token[];
export declare function splitSegments(command: string): string[] | null;
/** A chain gets a special budget only when every stage agrees. */
export declare function classifyCommand(command: string): CommandKind;
/**
 * Resolve the effective seconds for one AI Bash call.
 *
 * @param command raw command string (used for classification)
 * @param timeout requested timeout in seconds (Pi bash semantics); omitted → category default
 * @param remainingMs optional remaining hard budget in milliseconds (worker/workflow deadline)
 * @throws when `timeout` is present but not a positive finite number
 */
export declare function shellPolicy(command: string, timeout?: number, remainingMs?: number): ShellPolicyResult;
export {};
