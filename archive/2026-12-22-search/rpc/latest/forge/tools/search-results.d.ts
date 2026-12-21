import { type SearchInput, type SearchKind, type SearchMatch } from "./search-types.js";
export type SearchResult = {
    content: string;
    output: unknown[];
    metadata: Record<string, unknown>;
};
export declare class SearchLimit extends Error {
}
export declare class SearchResults {
    readonly kind: SearchKind;
    readonly input: SearchInput;
    readonly records: {
        path: string;
        line: number;
        item: unknown;
        text: string;
    }[];
    readonly notices: string[];
    readonly limit: number;
    private jsonBytes;
    private textBytes;
    private lastLine;
    private lastPath;
    visited: number;
    read: number;
    scanned: number;
    duplicates: number;
    skipped: number;
    binary: number;
    external: number;
    reason?: string;
    root: string;
    constructor(kind: SearchKind, input: SearchInput, directory: string);
    notice(text: string): void;
    skip(path: string, why: string): void;
    stop(reason: string): never;
    add(path: string, match?: SearchMatch, bytes?: Buffer): void;
    result(engine: string, started: number, timeoutMs: number, status?: string, failure?: string): SearchResult;
}
