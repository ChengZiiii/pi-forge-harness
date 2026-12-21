import type { SearchResults } from "./search-results.js";
import { type SearchKind, type SearchInput, type SearchInvocation, type SearchMatch } from "./search-types.js";
export { MAX_SEARCH_RESULTS, MAX_SEARCH_OUTPUT_BYTES, type SearchKind, type SearchInput, type SearchInvocation, type SearchMatch } from "./search-types.js";
/** A seam may be synchronous (historical fakes) or async (the live wiring). */
export type SeamValue<T> = T | Promise<T>;
/** Typed settlement for a canceled or timed-out search — NEVER folded into a
 * successful result; the wiring catches this and settles the call visibly. */
export declare class SearchStopped extends Error {
    kind: "aborted" | "timed_out";
    constructor(kind: "aborted" | "timed_out");
}
type Info = {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    size?: number;
    ino?: bigint;
    dev?: bigint;
};
export interface SearchSeams {
    realpath(path: string): SeamValue<string>;
    stat(path: string): SeamValue<Info>;
    list(path: string): AsyncIterable<string>;
    read(path: string, expected: Info): Promise<Buffer>;
    assert(input: unknown, signal?: AbortSignal): Promise<void>;
    grep(files: Buffer[], remaining: () => number, emit: (index: number, row: SearchMatch) => void, complete: () => void): Promise<void>;
    check(): void;
    signal: AbortSignal;
    globalIgnore: {
        home: string;
        xdg?: string;
    };
    matcher: {
        matchBatch(tests: {
            src: string;
            flags: string;
            subject: string;
        }[]): Promise<boolean[]>;
    };
}
export declare function ambiguousSearchPath(path: string): boolean;
export declare function parseGlobalExcludes(bytes: Buffer): string | undefined;
/**
 * In-process jsGrep with a time budget. Behavior is byte-identical to jsGrep
 * for unexceeded budgets; a hit budget stops further LINES (the work between
 * regex calls is bounded and disclosed — see src/search-worker.ts for why the
 * worker-isolated branch, not this one, is the containment for a single
 * pathological regex call).
 */
export declare function jsGrepBounded(bytes: Buffer, input: SearchInput, budgetMs: number): {
    matches: SearchMatch[];
    exceeded: boolean;
};
export declare function jsGrep(bytes: Buffer, input: SearchInput): SearchMatch[];
export declare function authorizedSearch(kind: SearchKind, input: SearchInput, invocation: SearchInvocation, directory: string, project: string, seams: SearchSeams, results: SearchResults): Promise<void>;
