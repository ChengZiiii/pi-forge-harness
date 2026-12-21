/** Exclusion glob applied unconditionally (spec: the `.git` tree is always
 * excluded — value is the literal `--glob=!` + "`**`" + `/.git/` + "`**`"). */
export declare const GIT_EXCLUSION_GLOB = "--glob=!**/.git/**";
export type SearchToolKind = "grep" | "glob";
export interface RgArgvParams {
    kind: SearchToolKind;
    /** Search pattern (grep) or file pattern (glob) — final literal arg. */
    pattern: string;
    /** Optional target path (file or directory) — final literal arg after the
     * pattern. When omitted rg receives no path arg (caller's cwd = worktree). */
    path?: string;
    /** File filter glob (grep's `include`). Default: absent. */
    include?: string;
    /** Follow symlinks/junctions during traversal. Default: true (D1). */
    follow?: boolean;
    /** Search dot-directories. Default: true (D1). */
    hidden?: boolean;
}
/**
 * Build the fixed ripgrep argv. Pure — the pattern/path land as single
 * literal arguments behind `--`, so shell metacharacters cannot alter
 * execution (readonly by construction, no shell exists).
 *
 * Shape: `--no-config --json [--hidden] [--follow] [git-exclusion] [--glob=<include>] -- <pattern> [<path>]`
 * Both variants (grep/glob) share the shape; `follow`/`hidden` default TRUE,
 * diverging from the builtin pair by design.
 */
export declare function buildRgArgv(params: RgArgvParams): string[];
export interface RgFilesArgvParams {
    /** File-pattern glob — rides `--glob=` verbatim. */
    pattern: string;
    /** Optional target path — final literal arg. When omitted, rg walks the
     * caller's cwd (the session worktree). */
    path?: string;
    /** Follow symlinks/junctions during traversal. Default: true (D1). */
    follow?: boolean;
    /** List dot-directories' files. Default: true (D1). */
    hidden?: boolean;
}
/**
 * Build the files-listing argv for the glob tool (`rg --files` semantics).
 * Pure; the pattern lands as a single literal `--glob=` value. Verified
 * against ripgrep 15.2.0 on win32: `--files` emits a PLAIN path list (one
 * per line) — `--json` is inert at best and an arg-order-dependent error at
 * worst (`rg --files --json` exits 2 "requires at least one pattern"), so
 * the vector carries NO `--json` and the wiring parses the plain list with
 * `parseRgFilesList`. Crucially, `--files` lists EMPTY files (zero lines →
 * no match events → invisible to the content vector), which is the builtin
 * glob parity this vector exists to restore.
 *
 * Shape: `--no-config --files [--hidden] [--follow] --glob=<pattern> ` + the
 * literal git-exclusion glob (`GIT_EXCLUSION_GLOB`) + ` [<path>]`
 */
export declare function buildRgFilesArgv(params: RgFilesArgvParams): string[];
/**
 * Parse the plain path list emitted by `rg --files` (stdout as a single
 * string, one path per line). Blank lines are skipped; every surviving line
 * IS a path (rg emits no headers/footers in this mode). Records carry
 * line 0 / empty text — the glob formatter reads only `path`.
 */
export declare function parseRgFilesList(stdout: string): RgMatchRecord[];
/** Oversized-record guard: stream lines longer than this are skipped
 * (bounded memory; a pathological rg line cannot balloon the result). */
export declare const MAX_STREAM_LINE_LENGTH = 1048576;
export interface RgMatchRecord {
    /** Path exactly as rg reported it. */
    path: string;
    line: number;
    text: string;
}
export interface RgStreamParseResult {
    records: RgMatchRecord[];
    /** Non-JSON / unparsable lines dropped (tolerated, design risk table). */
    garbageLines: number;
    /** Lines dropped by the oversized-record guard. */
    oversizedLines: number;
}
/**
 * Parse an rg `--json` stream (stdout as a single string). Strict-but-
 * tolerant: only `type: "match"` events become records; unknown event types
 * (`begin`, `end`, `summary`, `context`, future additions) are ignored;
 * garbage lines are tolerated and counted; oversized lines are skipped.
 */
export declare function parseRgJsonStream(stdout: string): RgStreamParseResult;
/** Injectable realpath seam: reported path → resolved real path. */
export type PathResolver = (p: string) => string;
/** Memoize a resolver per call (D2: realpath resolved once per distinct
 * reported path). Pure wrapper — the underlying seam stays injectable. */
export declare function createMemoizedResolver(resolve: PathResolver): PathResolver;
export interface DedupeResult {
    /** Surviving records, original order, each group represented by its
     * lexicographically first reported path. */
    records: RgMatchRecord[];
    /** How many duplicate records were merged away (footnote N). */
    mergedDuplicates: number;
    /** Resolved real paths that escaped the worktree root (disclosure D3). */
    outsideTargets: string[];
}
/** True when `resolved` is not under `root` (plain-string comparison; both
 * are absolute host paths). Handles Windows separators and drive casing. */
export declare function isOutsideWorktree(resolved: string, root: string): boolean;
export interface DedupeOptions {
    /** Worktree root as a plain string (D3: disclosure comparison only). */
    worktreeRoot: string;
    /** Injectable realpath resolver (wrap with createMemoizedResolver). */
    resolvePath: PathResolver;
    /** Dedupe/disclosure only apply when follow is on (D2 risk note). */
    follow: boolean;
}
/**
 * Follow-dedupe post-pass. Groups match records by resolved realpath, keeps
 * the lexicographically first reported path per group, counts merged
 * duplicates for the `+N duplicate paths merged` footnote, and collects
 * resolved targets that lie outside the worktree root for disclosure.
 */
export declare function dedupeFollowMatches(records: RgMatchRecord[], opts: DedupeOptions): DedupeResult;
export interface RgResolveSeams {
    /** fs seam — defaults to node:fs existsSync (lazily, stays injectable). */
    existsSync?: (p: string) => boolean;
    /** PATH variable — defaults to process.env.PATH. */
    pathEnv?: string;
    /** Path list separator — defaults to the host platform's. */
    pathSep?: string;
    /** Platform tag ("win32"/"posix") — defaults to process.platform. */
    platform?: string;
}
export type RgResolution = {
    ok: true;
    binary: string;
    source: "config" | "path";
} | {
    ok: false;
    error: string;
};
/** Remedies named in every fail-soft error (spec requirement 4). */
export declare const RG_MISSING_REMEDIES = "install ripgrep (or set search.rgPath in forge config to an existing rg binary), or fall back to the builtin grep/glob tools for this search";
/**
 * Resolve the ripgrep binary: config override `search.rgPath` when it exists
 * on disk → `rg` found on PATH → fail-soft error naming both remedies.
 * Never throws; returns an error object the caller surfaces as tool output.
 */
export declare function resolveRgBinary(config?: {
    rgPath?: string;
}, seams?: RgResolveSeams): RgResolution;
/**
 * Async twin of resolveRgBinary (review round 3, probe 4): the PATH scan and
 * config-path existence checks must never run sync fs calls on the server
 * loop before the signal/deadline machinery is armed. Identical resolution
 * order and fail-soft result; the injected existsSync seam (when provided)
 * keeps the exact sync semantics wrapped in a promise, the default checks
 * existence via fs/promises access.
 */
export declare function resolveRgBinaryAsync(config?: {
    rgPath?: string;
}, seams?: RgResolveSeams): Promise<RgResolution>;
/** Results cap with truncation notice (spec requirement 1). */
export declare const MAX_RESULTS = 100;
export interface FormatOptions {
    kind: SearchToolKind;
    /** Footnote N from the dedupe pass (line emitted only when N > 0). */
    mergedDuplicates?: number;
    /** Outside-worktree resolved targets from the dedupe pass (D3 lines). */
    outsideTargets?: string[];
}
/**
 * Format results byte-compatible with the builtin pair:
 *  - grep: `Found N matches` header + `path: Line n: content` blocks
 *  - glob: plain path list (first-seen order, deduped)
 *  - empty: `No files found`
 *  - >100 results: first 100 + truncation notice advising narrower path/pattern
 * Footnotes (duplicate merge count, outside-target disclosures) append last.
 */
export declare function formatSearchOutput(records: RgMatchRecord[], opts: FormatOptions): string;
