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

import { accessSync, constants } from "node:fs"
import { dirname, join as pathJoin } from "node:path"

export type SearchBackend = "grep" | "ripgrep"

export interface AccelerationPlan {
  /** Safe substitute command; identical to the input when not accelerated. */
  command: string
  /** True when the returned command is the accelerated replacement. */
  accelerated: boolean
  /** Backend that would produce the result (only when accelerated). */
  backend?: SearchBackend
  /** Machine-readable refusal reason (only when not accelerated). */
  refused?: string
}

export interface QuietGrepRequest {
  pattern: string
  dirs: string[]
}

// ---------------------------------------------------------------------------
// Backend discovery: pinned absolute paths only
// ---------------------------------------------------------------------------

export interface BackendInfo {
  /** Absolute rg.exe path (Windows) — replacement engine. */
  rgPath?: string
  /** Absolute GNU grep.exe of the SAME Git install — pins what bare `grep` must resolve to. */
  grepPath?: string
  /** Reason unavailable. */
  missing?: string
}

let cachedBackend: BackendInfo | undefined

/** Test hook: drop memoized backend resolution. */
export function resetAccelerateBackendCache(): void {
  cachedBackend = undefined
}

function exists(p: string): boolean {
  try {
    accessSync(p, constants.F_OK)
    return true
  } catch {
    return false
  }
}

function resolveBackend(): BackendInfo {
  if (cachedBackend) return cachedBackend
  const pathEnv = process.env.PATH ?? ""
  const dirs = pathEnv.split(";").filter(d => d.length > 0)
  let rgPath: string | undefined
  for (const dir of dirs) {
    const candidate = pathJoin(dir, "rg.exe")
    if (exists(candidate)) { rgPath = candidate; break }
  }
  // Pin the GNU grep that lives in the SAME Git installation as git.exe.
  let grepPath: string | undefined
  for (const dir of dirs) {
    const gitExe = pathJoin(dir, "git.exe")
    if (!exists(gitExe)) continue
    const candidate = pathJoin(dirname(dirname(gitExe)), "usr", "bin", "grep.exe")
    if (exists(candidate)) { grepPath = candidate; break }
  }
  if (!rgPath || !grepPath) {
    cachedBackend = { rgPath, grepPath, missing: !rgPath ? "rg not found on PATH" : "pinned GNU grep not found in Git install" }
  } else {
    cachedBackend = { rgPath, grepPath }
  }
  return cachedBackend
}

// ---------------------------------------------------------------------------
// Environment integrity
// ---------------------------------------------------------------------------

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
export function grepEnvironmentSuspect(
  pathEnv: string = process.env.PATH ?? "",
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  pinnedGrepDir: string | undefined = resolveBackend().grepPath ? dirname(resolveBackend().grepPath!) : undefined,
): string | undefined {
  if (env.BASH_ENV) return "BASH_ENV is set (grep function could be defined)"
  if (env["BASH_FUNC_grep%%"] !== undefined || env["BASH_FUNC_grep%"] !== undefined) return "exported grep function"
  if (env.GREP_OPTIONS !== undefined && env.GREP_OPTIONS !== "") return "GREP_OPTIONS is set"
  for (const name of ["grep", "grep.exe", "grep.cmd", "grep.bat"]) {
    if (exists(pathJoin(cwd, name))) return `grep entry in cwd: ${name}`
  }
  if (pinnedGrepDir) {
    const pinned = pinnedGrepDir.toLowerCase()
    for (const dir of pathEnv.split(";")) {
      if (!dir) continue
      if (dir.toLowerCase() === pinned) return undefined // pinned first: shims later are unreachable
      for (const name of ["grep", "grep.exe", "grep.cmd", "grep.bat"]) {
        if (exists(pathJoin(dir, name))) return `grep shim earlier on PATH than pinned grep: ${dir}`
      }
    }
    return "pinned grep dir not reachable on PATH (bare grep would not resolve it)"
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Tokenizer: only the provable subset (no expansion semantics at all)
// ---------------------------------------------------------------------------

export type Token = { text: string; quoted: boolean }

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
export function tokenizeForParsing(command: string): Token[] | null {
  const tokens: Token[] = []
  let current = ""
  let quoted: false | "single" | "double" = false
  let hadQuote = false
  const flush = () => {
    if (current.length > 0 || hadQuote) tokens.push({ text: current, quoted: hadQuote })
    current = ""
    hadQuote = false
  }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quoted === "single") {
      if (ch === "'") { quoted = false; flush() } else current += ch
      continue
    }
    if (quoted === "double") {
      if (ch === '"') { quoted = false; flush(); continue }
      if (ch === "$" || ch === "`") return null // would expand in non-interactive bash
      if (ch === "\\") {
        const next = command[i + 1]
        if (next === undefined) return null
        if (next === "\n") { i++; continue } // line continuation
        if (next === '"' || next === "$" || next === "`" || next === "\\") { current += next; i++; continue }
        current += ch // bash keeps backslash+char literally for other chars in dq
        continue
      }
      current += ch
      continue
    }
    if (ch === "\\") {
      const next = command[i + 1]
      if (next === undefined) return null
      if (next === "\n") { i++; continue } // line continuation
      current += next
      i++
      continue
    }
    switch (ch) {
      case "'": quoted = "single"; hadQuote = true; continue
      case '"': quoted = "double"; hadQuote = true; continue
      case " ": case "\t": case "\r": case "\n": flush(); continue
      case "|": case ";": case "&": case "`": case "$": case ">": case "<":
      case "(": case ")": case "*": case "?": case "[": case "]": case "#":
      case "~": case "{": case "}":
        return null
      default:
        current += ch
        continue
    }
  }
  if (quoted) return null
  flush()
  return tokens
}

// ---------------------------------------------------------------------------
// Pattern / operand policy
// ---------------------------------------------------------------------------

/**
 * Provable pattern policy: non-empty, single-line, printable ASCII, and not
 * starting with `/` (MSYS argument path conversion safety net on top of the
 * MSYS2_ARG_CONV_EXCL prefix).
 */
export function isProvableQuietPattern(pattern: string): boolean {
  if (pattern.length === 0) return false
  if (pattern.startsWith("/")) return false
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern.charCodeAt(i)
    if (c < 0x20 || c > 0x7e) return false // control chars, CR/LF, non-ASCII
  }
  return true
}

// ---------------------------------------------------------------------------
// Parser: `grep -raFqsU [--] PATTERN DIR…` — strict whitelist
// ---------------------------------------------------------------------------

const REQUIRED_SHORT = ["r", "a", "F", "q", "s", "U"] as const
const HARMLESS_SHORT = ["n", "h", "H"] as const // output-shape flags, irrelevant under -q

/**
 * Parse the ONLY accelerated shape: recursive, binary-as-text, fixed-string,
 * quiet, error-silent, raw-byte (`-U`) grep with ONE provable pattern and at
 * least one directory operand. Returns null for every other shape.
 */
export function parseRecursiveLiteralGrep(command: string): QuietGrepRequest | null {
  const tokens = tokenizeForParsing(command)
  if (!tokens || tokens.length === 0) return null
  const program = tokens[0].text.replace(/\.exe$/i, "").toLowerCase()
  if (program !== "grep") return null
  let pattern: string | undefined
  const dirs: string[] = []
  let afterDoubleDash = false
  let seenPatternFromE = false
  const flags = new Set<string>()

  const setPattern = (value: string): boolean => {
    if (pattern !== undefined) return false // multiple patterns: not transplanted
    pattern = value
    return true
  }

  for (let i = 1; i < tokens.length; i++) {
    const text = tokens[i].text
    if (afterDoubleDash) {
      if (pattern === undefined) { if (!setPattern(text)) return null }
      else { if (text === "-") return null; dirs.push(text) } // "-" is stdin even after --
      continue
    }
    if (text === "--") { afterDoubleDash = true; continue }
    if (text.startsWith("--")) {
      const eq = text.indexOf("=")
      const name = eq === -1 ? text : text.slice(0, eq)
      const inlineArg = eq === -1 ? undefined : text.slice(eq + 1)
      switch (name) {
        case "--recursive": flags.add("r"); continue
        case "--text": flags.add("a"); continue
        case "--fixed-strings": flags.add("F"); continue
        case "--quiet": case "--silent": flags.add("q"); continue
        case "--no-messages": flags.add("s"); continue
        case "--binary": flags.add("U"); continue
        case "--line-number": case "--with-filename": case "--no-filename": continue // irrelevant under -q
        case "--regexp": {
          if (seenPatternFromE) return null
          const value = inlineArg ?? tokens[++i]?.text
          if (value === undefined) return null
          if (!setPattern(value)) return null
          seenPatternFromE = true
          continue
        }
        default: return null // --include/--exclude/--exclude-dir/--ignore-case/--word-regexp/--files-with-matches/--count/--max-count/--context… all refused
      }
    }
    if (text.startsWith("-") && text.length > 1) {
      const body = text.slice(1)
      for (let c = 0; c < body.length; c++) {
        const flag = body[c]
        if (flag === "e") {
          if (seenPatternFromE) return null
          const inline = body.slice(c + 1)
          const value = inline.length > 0 ? inline : tokens[++i]?.text
          if (value === undefined) return null
          if (!setPattern(value)) return null
          seenPatternFromE = true
          c = body.length
          continue
        }
        if ((REQUIRED_SHORT as readonly string[]).includes(flag) || (HARMLESS_SHORT as readonly string[]).includes(flag)) {
          flags.add(flag)
          continue
        }
        return null // -i/-w/-I/-l/-c/-v/-o/-L/-a? (a is required, not here)/-m/-A/-B/-C/-f/-R/-d/-y/-z… all refused
      }
      continue
    }
    if (text === "-") return null // stdin operand
    if (pattern === undefined) { if (!setPattern(text)) return null }
    else dirs.push(text)
  }
  if (pattern === undefined) return null
  for (const req of REQUIRED_SHORT) {
    if (!flags.has(req)) return null
  }
  if (dirs.length === 0) return null // grep -r without operands reads stdin; rg defaults to cwd
  if (!isProvableQuietPattern(pattern)) return null
  for (const dir of dirs) {
    if (dir.length === 0) return null
    if (dir.includes("\n") || dir.includes("\r")) return null
  }
  return { pattern, dirs }
}

// ---------------------------------------------------------------------------
// Replacement builder
// ---------------------------------------------------------------------------

/** Quote one argv element for bash. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

function toShellPath(p: string): string {
  return p.replaceAll("\\", "/")
}

/**
 * Single rg command replacing the grep shape:
 *   '<rg>' --text -q -F --encoding none --no-ignore
 *     --hidden --no-config --no-messages -- 'PATTERN' 'DIR'…
 * MSYS argument conversion stays ENABLED so `/c/...` and `/tmp` dir operands
 * reach rg exactly as they reach grep; patterns starting with `/` are refused
 * by policy (the only converted pattern class, probed).
 */
export function buildRgReplacement(request: QuietGrepRequest, rgPath: string): string {
  const argv: string[] = [
    shellQuote(toShellPath(rgPath)),
    "--text",                  // -a: NUL/binary bytes searched as text
    "-q",                      // quiet; only exit status is observable
    "-F",                      // fixed strings (-F)
    "--encoding", "none",      // no BOM sniffing/transcoding (grep never transcodes)
    "--no-ignore",             // grep reads no ignore files
    "--hidden",                // grep -r descends dot files/dirs
    "--no-config",             // no rg config files
    "--no-messages",           // -s: no diagnostics
    "--",
    shellQuote(request.pattern),
  ]
  for (const dir of request.dirs) argv.push(shellQuote(dir))
  return argv.join(" ")
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

export interface PlanOptions {
  platform?: string
  env?: NodeJS.ProcessEnv
  pathEnv?: string
  cwd?: string
  backend?: BackendInfo
}

/** Synchronous core: pure argv parsing + bounded PATH metadata stats only. */
export function planAccelerationSync(command: string, cwd: string, options: PlanOptions = {}): AccelerationPlan {
  const platform = options.platform ?? process.platform
  const refused = (reason: string): AccelerationPlan => ({ command, accelerated: false, refused: reason })
  if (platform !== "win32") return refused("non-Windows host: MSYS grep -U/-a semantics not applicable")
  const backend = options.backend ?? resolveBackend()
  if (backend.missing || !backend.rgPath || !backend.grepPath) return refused(backend.missing ?? "backend unavailable")
  const env = options.env ?? process.env
  const pathEnv = options.pathEnv ?? env.PATH ?? ""
  const cwdForCheck = options.cwd ?? cwd
  const suspect = grepEnvironmentSuspect(pathEnv, env, cwdForCheck, dirname(backend.grepPath))
  if (suspect) return refused(`environment suspect: ${suspect}`)
  const request = parseRecursiveLiteralGrep(command)
  if (!request) return refused("shape outside provable subset")
  const replacement = buildRgReplacement(request, backend.rgPath)
  return { command: replacement, accelerated: true, backend: "ripgrep" }
}

/** Async planner (identical decisions); production callers use accelerateSearch. */
export async function planAccelerationAsync(command: string, cwd: string, backend?: BackendInfo, options: PlanOptions = {}): Promise<AccelerationPlan> {
  return planAccelerationSync(command, cwd, backend ? { ...options, backend } : options)
}

// ---------------------------------------------------------------------------
// Public entry point (coordinator contract)
// ---------------------------------------------------------------------------

/**
 * Returns the original command, or the single-command rg replacement whose
 * exit status is provably identical to `grep -raFqsU` (see file header).
 * Honours AbortSignal: an aborted signal returns the original command
 * untransformed (the caller's executor handles cancellation).
 */
export async function accelerateSearch(command: string, cwd: string, signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) return command
  const plan = planAccelerationSync(command, cwd)
  if (signal?.aborted) return command
  return plan.command
}
