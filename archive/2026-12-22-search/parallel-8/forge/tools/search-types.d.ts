export type SearchKind = "grep" | "glob";
export declare const MAX_SEARCH_RESULTS = 5000;
export declare const MAX_SEARCH_OUTPUT_BYTES: number;
export interface SearchInput {
    pattern: string;
    path?: string;
    include?: string;
    literal?: boolean;
    caseSensitive?: boolean;
    hidden?: boolean;
    follow?: boolean;
    limit?: number;
    context?: number;
}
export interface SearchInvocation {
    sessionID: string;
    agent: string;
    messageID: string;
    id: string;
}
export interface SearchMatch {
    line: number;
    offset: number;
    text: string;
    submatches: {
        text: string;
        start: number;
        end: number;
    }[];
}
