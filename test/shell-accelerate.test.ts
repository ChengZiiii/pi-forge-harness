// Unit tests for the Bash byte-existence query accelerator
// (bound-shell-and-accelerate-search, tasks 4.2/4.3).
//
// FINAL design: `grep -raFqsU [--] PATTERN DIR…` -> single rg command
//   '<rg>' --text -q -F --encoding none --no-ignore --hidden --no-config
//          --no-messages -- 'PATTERN' 'DIR'…
// This is a byte-level existence query accelerator (exit status only), NOT
// general grep -rInF acceleration. Every refusal returns the ORIGINAL command
// untouched (single execution, never an implicit re-run).
//
// The planner is pure argv parsing + bounded PATH metadata stats: no tree
// reads, no synchronous recursion. Real-engine byte/exit differential checks
// live in tests/offline/bash-accel-diff.mjs and
// archive/2026-12-21-shell/accel/design-final-matrix.mjs.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  accelerateSearch,
  buildRgReplacement,
  grepEnvironmentSuspect,
  isProvableQuietPattern,
  parseRecursiveLiteralGrep,
  planAccelerationAsync,
  planAccelerationSync,
  resetAccelerateBackendCache,
  tokenizeForParsing,
  type BackendInfo,
  type PlanOptions,
} from "../src/forge/shell/accelerate.js";

const RG = "C:/tools/rg.exe";
const PINNED_DIR = "C:/fake/git/usr/bin";
const backend: BackendInfo = { rgPath: RG, grepPath: `${PINNED_DIR}/grep.exe` };

// Clean, machine-independent planner inputs: pinned grep dir FIRST on PATH,
// no BASH_ENV / exported function / GREP_OPTIONS, empty temp cwd.
const cleanPath = PINNED_DIR;
const cleanEnv = { PATH: PINNED_DIR } as NodeJS.ProcessEnv;

const temps: string[] = [];
function tempDir(tag: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-forge-accel-${tag}-`));
  temps.push(dir);
  return dir;
}
const cleanCwd = tempDir("clean");
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const plan = (command: string, extra: Partial<PlanOptions> = {}) =>
  planAccelerationSync(command, cleanCwd, {
    platform: "win32",
    env: cleanEnv,
    pathEnv: cleanPath,
    cwd: cleanCwd,
    backend,
    ...extra,
  });
const accel = (command: string) => plan(command).accelerated;

describe("tokenizeForParsing", () => {
  it("splits words and strips quotes", () => {
    expect(tokenizeForParsing("grep -F -- 'two words'")).toEqual([
      { text: "grep", quoted: false },
      { text: "-F", quoted: false },
      { text: "--", quoted: false },
      { text: "two words", quoted: true },
    ]);
  });
  it("single quotes are fully literal: backslash is NOT an escape", () => {
    const tokens = tokenizeForParsing("grep 'a\\b' x");
    expect(tokens).not.toBeNull();
    expect(tokens![1].text).toBe("a\\b");
    expect(tokens![1].quoted).toBe(true);
  });
  it("double quotes allow only \\\" \\$ \\` \\\\ and backslash-newline", () => {
    const esc = tokenizeForParsing('grep "a\\"b\\\\c\\$d\\`e" x');
    expect(esc).not.toBeNull();
    expect(esc![1].text).toBe('a"b\\c$d`e');
    const cont = tokenizeForParsing('grep "ab\\\ncd" x');
    expect(cont).not.toBeNull();
    expect(cont![1].text).toBe("abcd");
  });
  it("unquoted backslash escapes the next char", () => {
    const tokens = tokenizeForParsing("grep a\\ b");
    expect(tokens).not.toBeNull();
    expect(tokens![1].text).toBe("a b");
  });
  it("refuses unescaped $ and backtick inside double quotes", () => {
    expect(tokenizeForParsing('grep "pa$tern" .')).toBeNull();
    expect(tokenizeForParsing('grep "`pwd`" .')).toBeNull();
    expect(tokenizeForParsing('grep "$(x)" .')).toBeNull();
  });
  it("refuses chaining/redirect/substitution/glob/brace/comment chars unquoted", () => {
    for (const bad of [
      "grep -raFqsU -- needle . | head",
      "grep -raFqsU -- needle . ; ls",
      "grep -raFqsU -- needle . && ls",
      "grep -raFqsU -- needle . &",
      "grep $(x)",
      "grep `x`",
      "grep x > out",
      "grep x < in",
      "grep *.ts",
      "grep a?b",
      "grep [ab]",
      "grep (x)",
      "grep x # comment",
      "grep ~tilde",
      "grep {a,b}",
    ]) {
      expect(tokenizeForParsing(bad), bad).toBeNull();
    }
  });
  it("refuses unbalanced quotes and trailing backslash", () => {
    expect(tokenizeForParsing("grep 'unbalanced")).toBeNull();
    expect(tokenizeForParsing('grep "unbalanced')).toBeNull();
    expect(tokenizeForParsing("grep abc\\")).toBeNull();
  });
});

describe("isProvableQuietPattern", () => {
  it.each([
    "needle",
    "zzz_absent",
    "--dashpat",
    "with space",
    "it's",
    "pa$tern",
    "a/b",
    "C:/x",
    "x:/y",
    "!x",
    "=x",
    "~tilde",
    "a;b",
    "a:b",
    "\\\\backslash",
  ])("accepts printable ASCII non-leading-slash pattern: %s", pattern => {
    expect(isProvableQuietPattern(pattern)).toBe(true);
  });
  it.each([
    ["empty", ""],
    ["leading-slash pattern", "/needle/"],
    ["leading-slash bare", "/needle"],
    ["double leading slash", "//needle"],
    ["slash alone", "/"],
    ["tab", "nee\tdle"],
    ["LF", "nee\ndle"],
    ["CR", "nee\rdle"],
    ["NUL", "nee\u0000dle"],
    ["non-ASCII latin-1", "néedle"],
    ["non-ASCII CJK", "中文"],
    ["DEL", "nee\u007fdle"],
    ["C0 control", "\u001fneedle"],
  ])("refuses %s", (_label, pattern) => {
    expect(isProvableQuietPattern(pattern)).toBe(false);
  });
});

describe("parseRecursiveLiteralGrep accepts only the proven quiet shape", () => {
  it("accepts the canonical shape and returns the request", () => {
    expect(parseRecursiveLiteralGrep("grep -raFqsU -- needle .")).toEqual({
      pattern: "needle",
      dirs: ["."],
    });
  });
  it("accepts clusters in any order, harmless -n/-h/-H, positional pattern", () => {
    expect(parseRecursiveLiteralGrep("grep -qraFUs -- needle .")).toEqual({
      pattern: "needle",
      dirs: ["."],
    });
    expect(parseRecursiveLiteralGrep("grep -rnaFqsU -- needle .")?.pattern).toBe("needle");
    expect(parseRecursiveLiteralGrep("grep -rhaFqHsU needle .")).toEqual({
      pattern: "needle",
      dirs: ["."],
    });
    expect(parseRecursiveLiteralGrep("grep.exe -raFqsU -- needle .")).toEqual({
      pattern: "needle",
      dirs: ["."],
    });
  });
  it("accepts long spellings and -e/--regexp single pattern", () => {
    expect(
      parseRecursiveLiteralGrep(
        "grep --recursive --text --fixed-strings --quiet --no-messages --binary -- needle .",
      ),
    ).toEqual({ pattern: "needle", dirs: ["."] });
    expect(
      parseRecursiveLiteralGrep(
        "grep --recursive --text --fixed-strings --silent --no-messages --binary -- needle .",
      ),
    ).toEqual({ pattern: "needle", dirs: ["."] });
    expect(parseRecursiveLiteralGrep("grep -raFqsU -e needle .")).toEqual({
      pattern: "needle",
      dirs: ["."],
    });
    expect(parseRecursiveLiteralGrep("grep -raFqsU -eneedle .")).toEqual({
      pattern: "needle",
      dirs: ["."],
    });
    expect(parseRecursiveLiteralGrep("grep -raFqsU --regexp needle .")).toEqual({
      pattern: "needle",
      dirs: ["."],
    });
    expect(parseRecursiveLiteralGrep("grep -raFqsU --regexp=needle .")).toEqual({
      pattern: "needle",
      dirs: ["."],
    });
  });
  it("accepts multiple dir operands, quoted pattern/dirs, --dashpat", () => {
    expect(parseRecursiveLiteralGrep("grep -raFqsU -- --dashpat .")?.pattern).toBe("--dashpat");
    expect(parseRecursiveLiteralGrep("grep -raFqsU -- 'with space' .")?.pattern).toBe("with space");
    expect(parseRecursiveLiteralGrep("grep -raFqsU -- needle 's d' 中文 sub/deep")).toEqual({
      pattern: "needle",
      dirs: ["s d", "中文", "sub/deep"],
    });
    expect(parseRecursiveLiteralGrep("grep -raFqsU -- needle ./sub")).toEqual({
      pattern: "needle",
      dirs: ["./sub"],
    });
  });
  it.each(["r", "a", "F", "q", "s", "U"])("refuses when required -%s is missing", flag => {
    const others = ["r", "a", "F", "q", "s", "U"].filter(f => f !== flag).join("");
    expect(parseRecursiveLiteralGrep(`grep -${others} -- needle .`)).toBeNull();
  });
  it.each([
    "grep -raFqsUi -- needle .", // -i folding diverges
    "grep -raFqsUw -- needle .", // -w boundary classes differ
    "grep -raFqsUI -- needle .", // -I binary skip = opposite of -a
    "grep -raFqsUl -- needle .", // -l prints paths
    "grep -raFqsUc -- needle .", // -c prints counts
    "grep -raFqsUv -- needle .", // -v inverts
    "grep -raFqsUo -- needle .", // -o prints matches
    "grep -raFqsUL -- needle .", // -L
    "grep -raFqsU -m1 -- needle .",
    "grep -raFqsU -A1 -- needle .",
    "grep -raFqsU -B1 -- needle .",
    "grep -raFqsU -C1 -- needle .",
    "grep -raFqsU -f p.txt .",
    "grep -raFqsU -R -- needle .",
    "grep -raFqsU -z -- needle .",
    "grep -raFqsU -x -- needle .",
    "grep -raFqsU --include='*.txt' -- needle .",
    "grep -raFqsU --exclude='*.dat' -- needle .",
    "grep -raFqsU --exclude-dir=sub -- needle .",
    "grep -raFqsU --ignore-case -- needle .",
    "grep -raFqsU --word-regexp -- needle .",
    "grep -raFqsU --files-with-matches -- needle .",
    "grep -raFqsU --count -- needle .",
    "grep -raFqsU --max-count=1 -- needle .",
    "grep -raFqsU --context=1 -- needle .",
  ])("refuses non-equivalent flag shape: %s", command => {
    expect(parseRecursiveLiteralGrep(command)).toBeNull();
  });
  it.each([
    "grep -raFqsU -e a -e b .", // multiple patterns
    "grep -raFqsU --regexp=a --regexp=b .",
    "grep -raFqsU -- needle", // no dir -> reads stdin
    "grep -raFqsU -- needle -", // stdin operand
    "grep -raFqsU -- needle ''", // empty dir operand
    "grep -raFqsU -- '' .", // empty pattern
    "grep -raFqsU -- '/needle/' .", // leading /: MSYS arg conversion class
    "grep -raFqsU -- '/needle' .",
    "grep -raFqsU -- '//needle' .",
    "grep -raFqsU -- '/' .",
    "grep -raFqsU -- 'nee\tdle' .", // control chars in pattern
    "grep -raFqsU -- 'nee\ndle' .",
    "grep -raFqsU -- 'nee\rdle' .",
    "grep -raFqsU -- 'néedle' .", // non-ASCII pattern
    "grep -raFqsU -- $'needle' .", // ANSI-C quoting refused by tokenizer
    "grep -raFqsU -- needle . | cat",
    "grep -raFqsU -- needle . > out.txt",
    "grep -raFqsU -- needle . ; echo done",
    "grep -raFqsU -- needle *.txt",
    "grep -raFqsU -- needle $HOME",
    "grep -raFqsU -- needle `pwd`",
    "grep -raFqsU -- needle {a,b}",
    "grep -raFqsU -- 'unbalanced .",
    "rg -raFqsU -- needle .", // wrong program
    "git grep -raFqsU -- needle .",
    "/usr/bin/grep -raFqsU -- needle .",
    "grepfoo -raFqsU -- needle .",
    "cat f | grep -raFqsU -- needle .",
    "",
  ])("refuses unprovable shape: %s", command => {
    expect(parseRecursiveLiteralGrep(command)).toBeNull();
  });
});

describe("buildRgReplacement", () => {
  it("emits the exact single-command rg template", () => {
    expect(buildRgReplacement({ pattern: "needle", dirs: ["."] }, "C:\\tools\\rg.exe")).toBe(
      "'C:/tools/rg.exe' --text -q -F --encoding none --no-ignore --hidden --no-config --no-messages -- 'needle' '.'",
    );
  });
  it("single-quotes and escapes pattern and every dir", () => {
    const cmd = buildRgReplacement(
      { pattern: "it's", dirs: ["s d", "中文", "C:\\a\\b"] },
      RG,
    );
    expect(cmd).toBe(
      "'C:/tools/rg.exe' --text -q -F --encoding none --no-ignore --hidden --no-config --no-messages -- 'it'\\''s' 's d' '中文' 'C:\\a\\b'",
    );
    expect(cmd.endsWith("-- 'it'\\''s' 's d' '中文' 'C:\\a\\b'")).toBe(true);
  });
  it("contains no pipeline, fallback, re-run, pipeline tool or MSYS excl prefix", () => {
    const cmd = buildRgReplacement({ pattern: "needle", dirs: ["."] }, RG);
    for (const forbidden of [
      "|",
      "||",
      "&&",
      ";",
      "tr ",
      "sort",
      "awk",
      "cut ",
      "sed ",
      "MSYS2_ARG_CONV_EXCL",
      "grep",
      ">",
      "<",
    ]) {
      expect(cmd.includes(forbidden), forbidden).toBe(false);
    }
    expect(cmd.startsWith(`'${RG}' `)).toBe(true);
  });
  it("uses --no-messages and --binary-equivalent flags, never -i/-w/globs", () => {
    const cmd = buildRgReplacement({ pattern: "needle", dirs: ["."] }, RG);
    expect(cmd).toContain("--no-messages");
    expect(cmd).toContain("--encoding none");
    expect(cmd.split(" ").filter(w => w === "--")).toHaveLength(1);
    for (const forbidden of ["-i", "-w", "-I", "--glob", "-n", "-H", "-l", "-c", "-v"]) {
      expect(cmd.split(" ")).not.toContain(forbidden);
    }
  });
});

describe("planAccelerationSync / planAccelerationAsync", () => {
  it("accelerates the exact grep -raFqsU shape with the fixed template", async () => {
    const command = "grep -raFqsU -- needle .";
    const expected = buildRgReplacement({ pattern: "needle", dirs: ["."] }, RG);
    const sync = plan(command);
    expect(sync).toEqual({ command: expected, accelerated: true, backend: "ripgrep" });
    expect(sync.command).toContain("--text -q -F --encoding none --no-ignore --hidden --no-config --no-messages --");
    const viaAsync = await planAccelerationAsync(command, cleanCwd, backend, {
      platform: "win32",
      env: cleanEnv,
      pathEnv: cleanPath,
      cwd: cleanCwd,
    });
    expect(viaAsync).toEqual(sync);
  });
  it("returns the ORIGINAL command untouched for every refused shape", async () => {
    for (const command of [
      "grep -rInF -- needle .",
      "grep -raFq -- needle .",
      "grep -raFqs -- needle .",
      "grep -raFqsUi -- needle .",
      "grep -raFqsU -- needle . | cat",
      "grep -raFqsU -- needle *.txt",
      "grep -raFqsU -- '/needle/' .",
      "grep -raFqsU -- needle",
      "git grep needle",
      "echo untouched",
    ]) {
      const sync = plan(command);
      expect(sync.accelerated, command).toBe(false);
      expect(sync.command, command).toBe(command);
      expect(typeof sync.refused, command).toBe("string");
      const viaAsync = await planAccelerationAsync(command, cleanCwd, backend, {
        platform: "win32",
        env: cleanEnv,
        pathEnv: cleanPath,
        cwd: cleanCwd,
      });
      expect(viaAsync.command, command).toBe(command);
      expect(viaAsync.accelerated, command).toBe(false);
    }
  });
  it("refuses non-Windows hosts (MSYS -U/-a semantics not applicable)", () => {
    for (const platform of ["linux", "darwin", "freebsd"]) {
      const p = plan("grep -raFqsU -- needle .", { platform });
      expect(p.accelerated, platform).toBe(false);
      expect(p.command).toBe("grep -raFqsU -- needle .");
    }
  });
  it("rejects an unrelated command before looking for a backend", () => {
    const prior = process.env.PATH;
    try {
      process.env.PATH = "C:\\missing-backend";
      resetAccelerateBackendCache();
      expect(planAccelerationSync("npm test", cleanCwd, { platform: "win32" }).refused).toBe("shape outside provable subset");
    } finally { process.env.PATH = prior; resetAccelerateBackendCache(); }
  });
  it("refuses a missing backend or missing pinned grep", () => {
    for (const b of [
      { missing: "rg not found on PATH" },
      { rgPath: undefined, grepPath: backend.grepPath, missing: "rg not found on PATH" },
      { rgPath: RG },
      {},
    ] as BackendInfo[]) {
      const p = plan("grep -raFqsU -- needle .", { backend: b });
      expect(p.accelerated, JSON.stringify(b)).toBe(false);
      expect(p.command).toBe("grep -raFqsU -- needle .");
    }
  });
  it("does not read the tree: nonexistent operands and nonexistent cwd still plan", () => {
    const ghostCwd = path.join(cleanCwd, "no-such-cwd-xyz");
    const cmd = "grep -raFqsU -- needle no-such-dir-xyz/deep missing.txt";
    const p = planAccelerationSync(cmd, ghostCwd, {
      platform: "win32",
      env: cleanEnv,
      pathEnv: cleanPath,
      cwd: ghostCwd,
      backend,
    });
    expect(p.accelerated).toBe(true);
    expect(p.command).toContain("'no-such-dir-xyz/deep' 'missing.txt'");
  });
  it("is cheap: 200 plans with injected backend stay bounded (no tree scan)", () => {
    const cmd = "grep -raFqsU -- needle .";
    const start = performance.now();
    for (let i = 0; i < 200; i++) expect(accel(cmd)).toBe(true);
    // Pure argv parsing + a handful of PATH metadata stats; a tree scan of the
    // repo/fixture would blow far past this generous bound.
    expect(performance.now() - start).toBeLessThan(3000);
  });
});

describe("environment integrity (conservative refusals)", () => {
  const cmd = "grep -raFqsU -- needle .";
  const refusedBy = (opts: Partial<PlanOptions>) => {
    const p = plan(cmd, opts);
    expect(p.accelerated).toBe(false);
    expect(p.command).toBe(cmd);
    expect(typeof p.refused).toBe("string");
    return p.refused!;
  };

  it("refuses BASH_ENV", () => {
    expect(refusedBy({ env: { ...cleanEnv, BASH_ENV: "C:/x/benv.sh" } })).toContain("BASH_ENV");
  });
  it("refuses exported grep functions (both spellings)", () => {
    expect(refusedBy({ env: { ...cleanEnv, "BASH_FUNC_grep%%": "() { :; }" } })).toContain("exported grep function");
    expect(refusedBy({ env: { ...cleanEnv, "BASH_FUNC_grep%": "() { :; }" } })).toContain("exported grep function");
  });
  it("refuses non-empty GREP_OPTIONS, allows empty", () => {
    expect(refusedBy({ env: { ...cleanEnv, GREP_OPTIONS: "-i" } })).toContain("GREP_OPTIONS");
    expect(plan(cmd, { env: { ...cleanEnv, GREP_OPTIONS: "" } }).accelerated).toBe(true);
  });
  it("refuses grep entries in cwd (grep, grep.exe, grep.cmd, grep.bat)", () => {
    for (const name of ["grep", "grep.exe", "grep.cmd", "grep.bat"]) {
      const dir = tempDir("cwdgrep");
      writeFileSync(path.join(dir, name), "shim");
      const p = plan(cmd, { cwd: dir });
      expect(p.accelerated, name).toBe(false);
      expect(p.command, name).toBe(cmd);
      expect(p.refused, name).toContain("grep entry in cwd");
    }
  });
  it("refuses a grep shim earlier on PATH than the pinned grep dir", () => {
    const shim = tempDir("shim");
    writeFileSync(path.join(shim, "grep.cmd"), "@echo SHIM");
    const pathEnv = `${shim};${PINNED_DIR}`;
    const reason = refusedBy({ pathEnv, env: { ...cleanEnv, PATH: pathEnv } });
    expect(reason).toContain("grep shim earlier on PATH");
  });
  it("accepts shims LATER on PATH than the pinned grep dir (unreachable)", () => {
    const shim = tempDir("lateshim");
    writeFileSync(path.join(shim, "grep.cmd"), "@echo SHIM");
    const pathEnv = `${PINNED_DIR};${shim}`;
    const p = plan(cmd, { pathEnv, env: { ...cleanEnv, PATH: pathEnv } });
    expect(p.accelerated).toBe(true);
  });
  it("refuses when the pinned grep dir is not reachable on PATH", () => {
    const pathEnv = "C:/fake/other/bin";
    const reason = refusedBy({ pathEnv, env: { ...cleanEnv, PATH: pathEnv } });
    expect(reason).toContain("pinned grep dir not reachable on PATH");
  });
  it("grepEnvironmentSuspect reports clean environment as undefined", () => {
    expect(grepEnvironmentSuspect(cleanPath, cleanEnv, cleanCwd, PINNED_DIR)).toBeUndefined();
  });
});

describe("accelerateSearch (async entry point)", () => {
  it("returns the original command when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const cmd = "grep -raFqsU -- needle .";
    expect(await accelerateSearch(cmd, cleanCwd, controller.signal)).toBe(cmd);
    expect(await accelerateSearch("grep -raFqsU -- needle . | cat", cleanCwd, controller.signal)).toBe(
      "grep -raFqsU -- needle . | cat",
    );
  });
  it("matches the planner decision on the current host (original when refused)", async () => {
    resetAccelerateBackendCache();
    const refusedCmd = "grep -i needle . | sort";
    expect(await accelerateSearch(refusedCmd, cleanCwd)).toBe(refusedCmd);
    const canonical = "grep -raFqsU -- needle .";
    const decision = planAccelerationSync(canonical, cleanCwd);
    expect(await accelerateSearch(canonical, cleanCwd)).toBe(decision.command);
    if (process.platform !== "win32") {
      expect(await accelerateSearch(canonical, cleanCwd)).toBe(canonical);
    }
  });
  it("never re-runs: an accelerated command is a single replacement command", async () => {
    const canonical = "grep -raFqsU -- needle .";
    // The host may legitimately refuse acceleration (e.g. GREP_OPTIONS).
    // Always exercise a proven replacement as well as the actual host path.
    const forced = await planAccelerationAsync(canonical, cleanCwd, backend, {
      platform: "win32", env: cleanEnv, pathEnv: cleanPath, cwd: cleanCwd,
    });
    expect(forced.accelerated).toBe(true);
    expect(forced.command).toBe(buildRgReplacement({ pattern: "needle", dirs: ["."] }, RG));
    const host = planAccelerationSync(canonical, cleanCwd);
    const actual = await accelerateSearch(canonical, cleanCwd);
    expect(actual).toBe(host.accelerated ? host.command : canonical);
    for (const out of [forced.command, ...(host.accelerated ? [actual] : [])]) {
      expect(out.includes("||")).toBe(false);
      expect(out.split("|").length).toBe(1);
      expect(out.includes("grep ")).toBe(false);
    }
  });
});
