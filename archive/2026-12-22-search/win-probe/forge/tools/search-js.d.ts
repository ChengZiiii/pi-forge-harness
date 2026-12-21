/**
 * Compile a glob pattern to a RegExp. Slash-bearing patterns anchor to the
 * FULL walk-relative path (`^…$`); no-slash patterns match the BASENAME of
 * any depth, gitignore-style (`(^|/)…$`).
 */
export declare function globToRegExp(pattern: string): RegExp;
/** Strict query validation for the native-name search override. */
export declare function strictGlobToRegExp(pattern: string, anchored?: boolean): RegExp;
/** Match a glob pattern against a walk-relative forward-slash path. */
export declare function matchGlob(pattern: string, relPathFwd: string): boolean;
/** Walk cap: entries visited before the walk aborts with a notice (D4). */
export declare const MAX_WALK_ENTRIES = 200000;
/** Per-file read cap for the grep kind (D4); over-cap files are skipped. */
export declare const MAX_FILE_BYTES: number;
export interface JsDirent {
    name: string;
    isFile: boolean;
    isDirectory: boolean;
    isSymbolicLink: boolean;
}
/** Injectable fs seams — the whole engine is pure with respect to these. */
export interface JsSearchSeams {
    readdir(dir: string): Promise<JsDirent[]>;
    /** Follows links (stat, not lstat). */
    stat(p: string): Promise<{
        isFile: boolean;
        isDirectory: boolean;
    }>;
    /** Read up to maxBytes; returning MORE than maxBytes marks the file
     * oversized (the real seam reads maxBytes + 1 to make that detectable). */
    readFilePrefix(p: string, maxBytes: number): Promise<Buffer>;
    /** Canonical path of the FINAL target (follows links) — cycle-guard seam. */
    realpath(p: string): string;
}
export interface JsSearchParams {
    kind: "grep" | "glob";
    /** ABS file or dir — a file root scans/matches that single file only,
     * with the root string verbatim as the record path. */
    root: string;
    pattern: string;
    include?: string;
    follow: boolean;
    hidden: boolean;
    /** Output path separator ("\\" on win32, "/" elsewhere). */
    pathSeparator: string;
}
export interface JsSearchResult {
    records: {
        path: string;
        line: number;
        text: string;
    }[];
    notices: string[];
    error?: string;
}
/**
 * The bundled pure-JS search engine (design D2-D4). DFS walk from an
 * absolute file-or-dir root; records carry walk-relative paths joined with
 * `params.pathSeparator` (matching happens on the forward-slash form).
 *
 * `maxWalkEntries` is an OPTIONAL injected threshold defaulting to
 * MAX_WALK_ENTRIES (test seam for the walk-cap notice; the emitted notice
 * names the effective cap value).
 *
 * Grep pattern compile failure (plain RegExp, then "u"-flag fallback) returns
 * `{ error }` with NO records — the honest dialect-divergence line naming the
 * rg remedies. Never throws; per-entry failures skip fail-soft.
 */
export declare function jsSearch(params: JsSearchParams, seams: JsSearchSeams, maxWalkEntries?: number): Promise<JsSearchResult>;
