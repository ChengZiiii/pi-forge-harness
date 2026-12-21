/**
 * accelerate.ts — exit-code acceleration for AI-Bash recursive fixed-string
 * EXISTENCE searches (`grep -raFqsU …`), rewritten as a single ripgrep command.
 *
 * FINAL DESIGN (coordinator-directed 2026-12-21, probe-backed; archived
 * probes in archive/2026-12-21-shell/accel/, decisive: newdesign-probe.mjs,
 * crview-probe.mjs, ifold-probe.mjs, qcompound-probe.mjs):
 *
 *   grep -raFqsU -- PATTERN DIR…   ⇒
 *   '<abs rg>' --text -q -F --encoding none
 *       --no-ignore --hidden --no-config --no-messages -- 'PATTERN' 'DIR…'
 *
 * This is a BYTE-LEVEL EXISTENCE QUERY accelerator (grep -raFqsU quiet exit
 * status), NOT general grep -rInF acceleration: output-producing searches
 * (-n/-l/context/-c/-o…) are not accelerated and are refused untouched.
 *
 * ONE command in, ONE command out. No pipeline, no fallback branch, no
 * implicit re-run of the original; when the shape is not provably equivalent
 * the ORIGINAL command is returned untouched (single execution).
 *
 * WHY THIS SHAPE IS PROVABLY EQUIVALENT (measured, not assumed):
 *  - `-U` (--binary) is REQUIRED: MSYS GNU grep otherwise "guesses" text
 *    mode and strips CR bytes from read chunks that contain CRLF (probed:
 *    `ne\redle\r\n` matches `needle` without -U, grep=0 / rg=1; with -U
 *    grep reads raw bytes verbatim — all 20 CR fixtures then agree with
 *    `rg --text -q -F --encoding none`, grep == rg exit codes). `-U` is the
 *    documented MS-DOS/Windows switch that overrules grep's CR guessing.
 *  - `-a` (--text) makes grep search files with NUL bytes as text; rg
 *    `--text` does the same (probed: match before/after NUL, NUL no-match —
 *    all exit-code equal).
 *  - `--encoding none` disables rg's BOM/transcoding sniffing; GNU grep
 *    never transcodes (probed: BOM file matches raw on both; UTF-16 BOM file
 *    no-match on both).
 *  - `-q` on both sides: stdout is empty by contract, only the exit status
 *    is observable. `--no-ignore --hidden`: grep reads everything (no ignore
 *    files, dot files/dirs included). `--no-config`: no rg config surprise.
 *  - `--no-messages` mirrors `-s`. Exit codes probed equal: found=0,
 *    not-found=1, missing dir/file=2 (grep and rg both silent), found+missing
 *    mix=0 in either operand order on both engines.
 *  - Pattern restricted to non-empty printable ASCII on one line: no case
 *    folding divergence (probed: -i diverges — KELVIN SIGN U+212A matched by
 *    rg `k`, not by GNU grep; dotless ı U+0131 matched by grep `i`, not rg),
 *    no word-boundary divergence, no multiline/regex semantics. `-i`, `-w`,
 *    regex, globs, multiple patterns, `-l/-c/-v/-o/-m/context`, `-I`, `-f`,
 *    `-R`, and any unknown flag are REFUSED (original returned).
 *  - Leading `/` in the pattern is refused (measured, conv-probe.mjs): MSYS
 *    bash rewrites POSIX-looking arguments when spawning a native Windows
 *    program — `/needle/`, `/needle`, `//needle`, `/` all diverge (grep=0 /
 *    rg=1 or grep=1/rg=0). Non-leading-slash pattern classes are NOT
 *    converted (`C:/x`, `x:/y`, `a/b`, `a;b`, `a:b`, `~tilde`, backslashes
 *    all probed equal). `MSYS2_ARG_CONV_EXCL='*'` is NOT used globally
 *    because it would break MSYS dir operands (`/c/...`, `/tmp`): with
 *    conversion ON, all dir forms — `/c/...`, `/tmp/...`, `C:/...`,
 *    relative, `./`, `../`, `.`, dirs with spaces/CJK, single-file operands —
 *    are probed equal on both engines; the leading-`/` pattern refusal is the
 *    exact conversion hazard boundary instead.
 *  - Junctions/dir reparse points are skipped in traversal by both engines and
 *    followed as explicit operands by both (probed).
 *  - Non-Windows hosts, missing pinned rg/GNU grep, or environments where
 *    bare `grep` could resolve to something else (BASH_ENV, exported function,
 *    GREP_OPTIONS, grep in cwd, PATH shim earlier than the pinned GNU grep)
 *    ⇒ refuse.
 *
 * NO tree reads at plan time (no whole-tree scan): planning is pure argv
 * parsing plus a bounded handful of PATH metadata stats; the production entry
 * point is async and honours AbortSignal (an aborted signal returns the
 * original command; the caller's executor runs/aborts it).
 */
export type SearchBackend = "grep" | "ripgrep";
export interface AccelerationPlan {
    /** Safe substitute command; identical to the input when not accelerated. */
    command: string;
    /** True when the returned command is the accelerated replacement. */
    accelerated: boolean;
    /** Backend that would produce the result (only when accelerated). */
    backend?: SearchBackend;
    /** Machine-readable refusal reason (only when not accelerated). */
    refused?: string;
}
export interface QuietGrepRequest {
    pattern: string;
    dirs: string[];
}
export interface BackendInfo {
    /** Absolute rg.exe path (Windows) — replacement engine. */
    rgPath?: string;
    /** Absolute GNU grep.exe of the SAME Git install — pins what bare `grep` must resolve to. */
    grepPath?: string;
    /** Reason unavailable. */
    missing?: string;
}
/** Test hook: drop memoized backend resolution. */
export declare function resetAccelerateBackendCache(): void;
/**
 * Returns a refusal reason when the session environment can make bare `grep`
 * resolve to something other than the pinned GNU grep, or change GNU grep's
 * options:
 *  - BASH_ENV: startup file for non-interactive bash; can define a grep
 *    function that survives into `bash -c` (probed);
 *  - exported function `grep` (BASH_FUNC_grep%% / BASH_FUNC_grep%);
 *  - GREP_OPTIONS: honored by GNU grep 3.0 on this box (probed) and would
 *    alter the original command's semantics relative to the rg replacement;
 *  - a `grep`/`grep.exe`/`grep.cmd`/`grep.bat` in the process cwd;
 *  - a grep shim earlier on PATH than the pinned grep dir (the original's
 *    bare `grep` would resolve the shim, not GNU grep);
 *  - the pinned grep dir not reachable on PATH at all (bare `grep` would not
 *    resolve to the pinned binary ⇒ conservative refusal).
 */
export declare function grepEnvironmentSuspect(pathEnv?: string, env?: NodeJS.ProcessEnv, cwd?: string, pinnedGrepDir?: string | undefined): string | undefined;
export type Token = {
    text: string;
    quoted: boolean;
};
/**
 * Tokenize a simple bash command with NO expansion semantics:
 *  - single quotes: completely literal (no escapes at all);
 *  - double quotes: only \" \$ \` \\ and backslash-newline are escapes;
 *    unescaped $ and ` inside double quotes would expand ⇒ refuse;
 *  - unquoted: backslash escapes any char (line continuation joins);
 *    chaining/glob/redirect/substitution/brace chars ⇒ refuse;
 *  - unbalanced quotes ⇒ refuse.
 * Returns null for anything outside the subset.
 */
export declare function tokenizeForParsing(command: string): Token[] | null;
/**
 * Provable pattern policy: non-empty, single-line, printable ASCII, and not
 * starting with `/` (MSYS argument path conversion safety net on top of the
 * MSYS2_ARG_CONV_EXCL prefix).
 */
export declare function isProvableQuietPattern(pattern: string): boolean;
/**
 * Parse the ONLY accelerated shape: recursive, binary-as-text, fixed-string,
 * quiet, error-silent, raw-byte (`-U`) grep with ONE provable pattern and at
 * least one directory operand. Returns null for every other shape.
 */
export declare function parseRecursiveLiteralGrep(command: string): QuietGrepRequest | null;
/**
 * Single rg command replacing the grep shape:
 *   '<rg>' --text -q -F --encoding none --no-ignore
 *     --hidden --no-config --no-messages -- 'PATTERN' 'DIR'…
 * MSYS argument conversion stays ENABLED so `/c/...` and `/tmp` dir operands
 * reach rg exactly as they reach grep; patterns starting with `/` are refused
 * by policy (the only converted pattern class, probed).
 */
export declare function buildRgReplacement(request: QuietGrepRequest, rgPath: string): string;
export interface PlanOptions {
    platform?: string;
    env?: NodeJS.ProcessEnv;
    pathEnv?: string;
    cwd?: string;
    backend?: BackendInfo;
}
/** Synchronous core: pure argv parsing + bounded PATH metadata stats only. */
export declare function planAccelerationSync(command: string, cwd: string, options?: PlanOptions): AccelerationPlan;
/** Async planner (identical decisions); production callers use accelerateSearch. */
export declare function planAccelerationAsync(command: string, cwd: string, backend?: BackendInfo, options?: PlanOptions): Promise<AccelerationPlan>;
/**
 * Returns the original command, or the single-command rg replacement whose
 * exit status is provably identical to `grep -raFqsU` (see file header).
 * Honours AbortSignal: an aborted signal returns the original command
 * untransformed (the caller's executor handles cancellation).
 */
export declare function accelerateSearch(command: string, cwd: string, signal?: AbortSignal): Promise<string>;
