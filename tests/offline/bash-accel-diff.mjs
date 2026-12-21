// Offline differential verification for the Bash byte-existence-query
// accelerator (bound-shell-and-accelerate-search, tasks 4.2/4.3).
//
// FINAL design: `grep -raFqsU [--] PATTERN DIR…` (quiet, binary-as-text,
// fixed-string, -s silent, -U raw-byte) is replaced by ONE command:
//   '<rg>' --text -q -F --encoding none --no-ignore --hidden --no-config
//          --no-messages -- 'PATTERN' 'DIR'…
// This is a byte-level EXISTENCE query accelerator (exit status only) — NOT
// general grep -rInF acceleration. Every other shape is returned untouched.
//
// Runs both the original grep command and the planner's replacement in real
// bash on this host and asserts equal exit status, empty stdout and empty
// stderr (<-q/-s) for every transplanted shape — including poison files where
// CR guessing without -U, BOM sniffing, UTF-16 decoding or NUL handling would
// diverge. Refused shapes must come back byte-identical to the input.
//
//   node tests/offline/bash-accel-diff.mjs
//
// Fixtures live under the OS temp dir and are removed on exit.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");

// Node 24 runs the TypeScript sources directly (type stripping), so the
// planner is loaded in-place — same bytes the extension ships from src/.
function fileUrl(p) {
  return "file:///" + p.replaceAll("\\", "/");
}
async function loadPlanner() {
  return await import(fileUrl(path.join(repo, "src", "forge", "shell", "accelerate.ts")));
}

const bash =
  process.env.PI_FORGE_TEST_BASH ||
  (process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "/bin/bash");

if (process.platform !== "win32") {
  console.log("bash-accel-diff: non-Windows host — MSYS grep -U/-a semantics not applicable; skipping");
  process.exit(0);
}

function msysPath(p) {
  const m = /^([A-Za-z]):\\(.*)$/.exec(p);
  return m ? `/${m[1].toLowerCase()}/${m[2].replaceAll("\\", "/")}` : p;
}

function buildFixture(root) {
  rmSync(root, { recursive: true, force: true });
  const s = path.join(root, "sample");
  for (const d of [
    "",
    "sub",
    "sub/deep",
    "s d",
    "中文",
    ".hiddendir",
    "ignored-dir",
    "poison",
    "binonly",
    "bomonly",
    "utf16only",
  ]) {
    mkdirSync(path.join(s, d), { recursive: true });
  }
  const text = {
    "needle.txt": "alpha\nthe needle here\nomega\n",
    "plain.txt": "nothing relevant\n",
    "multi.txt": "needle one\nfiller\nneedle two\n",
    "dashpat.txt": "--dashpat inside\n",
    "money.txt": "pa$tern here\n",
    "space-w.txt": "with space here\n",
    "quote.txt": "it's quoted\n",
    "slash.txt": "found /needle/ here\na/b slash dot\nC:/x path\n",
    "noeol.txt": "needle toe",
    "empty.txt": "",
    ".hiddenfile": "needle hidden file\n",
    ".hiddendir/needle-h.txt": "needle hidden dir\n",
    ".gitignore": "*.ignored\nignored-dir/\n",
    "ignored.ignored": "needle ignored\n",
    "ignored-dir/needle-i.txt": "needle ignored dir\n",
    "sub/needle-sub.txt": "sub needle\n",
    "sub/plain.txt": "sub plain\n",
    "sub/deep/needle-deep.txt": "deep needle\n",
    "s d/needle-sd.txt": "space dir needle\n",
    "中文/针.txt": "针 needle CJK\n",
    "binonly/bin-nomatch.bin": "zzz\u0000zzz\n",
  };
  for (const [n, c] of Object.entries(text)) {
    writeFileSync(path.join(s, n), Buffer.from(c, "utf8"));
  }
  writeFileSync(
    path.join(s, "bomonly/bom.txt"),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("needle after bom\n")]),
  );
  // CR-joined text: WITHOUT -U GNU grep guesses text mode and strips CRs, so
  // `needle`/`otherstuff` would match; WITH -U it reads raw bytes, so neither
  // matches (exit 1) — same as rg --text --encoding none.
  writeFileSync(
    path.join(s, "poison/crjoin.bin"),
    Buffer.from("ne\redle\r\nother\rstuff\r\n", "latin1"),
  );
  writeFileSync(
    path.join(s, "binonly/bin-before.bin"),
    Buffer.from("needle\n\u0000tail\n", "latin1"),
  );
  writeFileSync(
    path.join(s, "binonly/bin-after.bin"),
    Buffer.from("\u0000head\nneedle\n", "latin1"),
  );
  writeFileSync(path.join(s, "utf16only/u.txt"), Buffer.from("needle\u0000", "utf16le"));
  return s;
}

function run(command, cwd) {
  const r = spawnSync(bash, ["-c", command], {
    cwd,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const full = process.argv.includes("--full");
const verbose = full || process.argv.includes("--verbose");

let root;
try {
  root = mkdtempSync(path.join(tmpdir(), "pi-forge-accel-fix-"));
  const sample = buildFixture(root);
  const { planAccelerationAsync, planAccelerationSync } = await loadPlanner();
  const rootPosix = root.replaceAll("\\", "/");
  const msysSample = msysPath(sample);

  // --- Accelerated shapes: planner must produce a replacement and the
  // replacement must match GNU grep EXACTLY (exit, empty stdout, empty stderr).
  // expected = exit status when probed/derivable (checked in addition to EQ).
  const accelerated = [
    { name: "canonical hit", cmd: "grep -raFqsU -- needle .", expected: 0 },
    { name: "canonical no-match", cmd: "grep -raFqsU -- zzz_absent .", expected: 1 },
    { name: "alternate cluster order", cmd: "grep -qraFUs -- needle .", expected: 0 },
    { name: "harmless -n -h -H", cmd: "grep -rnaFqHsU -- needle .", expected: 0 },
    { name: "-e pattern", cmd: "grep -raFqsU -e needle .", expected: 0 },
    { name: "-e inline pattern", cmd: "grep -raFqsU -eneedle .", expected: 0 },
    { name: "grep.exe program", cmd: "grep.exe -raFqsU -- needle .", expected: 0 },
    {
      name: "long spellings",
      cmd: "grep --recursive --text --fixed-strings --quiet --no-messages --binary -- needle .",
      expected: 0,
    },
    {
      name: "long spellings (--silent)",
      cmd: "grep --recursive --text --fixed-strings --silent --no-messages --binary -- needle .",
      expected: 0,
    },
    { name: "pattern with space", cmd: "grep -raFqsU -- 'with space' .", expected: 0 },
    { name: "pattern with single quote", cmd: "grep -raFqsU -- \"it's\" .", expected: 0 },
    { name: "pattern with dollar", cmd: "grep -raFqsU -- 'pa$tern' .", expected: 0 },
    { name: "dash pattern after --", cmd: "grep -raFqsU -- --dashpat .", expected: 0 },
    { name: "slash-inner pattern a/b", cmd: "grep -raFqsU -- 'a/b' .", expected: 0 },
    { name: "slash-inner pattern C:/x", cmd: "grep -raFqsU -- 'C:/x' .", expected: 0 },
    { name: "slash-inner pattern x:/y", cmd: "grep -raFqsU -- 'x:/y' .", expected: 1 },
    { name: "sub dir relative", cmd: "grep -raFqsU -- needle sub", expected: 0 },
    { name: "sub dir trailing slash", cmd: "grep -raFqsU -- needle sub/", expected: 0 },
    { name: "multi dirs", cmd: "grep -raFqsU -- needle . sub", expected: 0 },
    { name: "spaced dir", cmd: "grep -raFqsU -- needle 's d'", expected: 0 },
    { name: "CJK dir", cmd: "grep -raFqsU -- needle 中文", expected: 0 },
    { name: "./sub dir", cmd: "grep -raFqsU -- needle ./sub", expected: 0 },
    { name: "../sample/sub dir", cmd: "grep -raFqsU -- needle ../sample/sub", expected: 0 },
    { name: "nested dir", cmd: "grep -raFqsU -- needle sub/deep", expected: 0 },
    { name: "hidden dir", cmd: "grep -raFqsU -- needle .hiddendir", expected: 0 },
    { name: "ignored dir traversed", cmd: "grep -raFqsU -- needle ignored-dir", expected: 0 },
    { name: "single file operand with space dir", cmd: "grep -raFqsU -- needle 's d/needle-sd.txt'", expected: 0 },
    { name: "MSYS /c/... absolute dir", cmd: `grep -raFqsU -- needle '${msysSample}/sub'`, expected: 0 },
    { name: "Windows C:/... absolute dir", cmd: `grep -raFqsU -- needle '${rootPosix}/sample/sub'`, expected: 0 },
    { name: "missing dir exit 2", cmd: "grep -raFqsU -- needle no-such-dir", expected: 2 },
    { name: "missing file exit 2", cmd: "grep -raFqsU -- needle no-such-file.txt", expected: 2 },
    { name: "hit + missing (hit first)", cmd: "grep -raFqsU -- needle . no-such-dir", expected: 0 },
    { name: "missing + hit (missing first)", cmd: "grep -raFqsU -- needle no-such-dir .", expected: 0 },
    { name: "no-match + missing", cmd: "grep -raFqsU -- zzz_absent . no-such-dir", expected: 2 },
    { name: "poison dir: CR-joined needs raw -U", cmd: "grep -raFqsU -- needle poison", expected: 1 },
    { name: "poison dir: CR-stripped word must NOT match", cmd: "grep -raFqsU -- otherstuff poison", expected: 1 },
    { name: "BOM file raw bytes", cmd: "grep -raFqsU -- needle bomonly", expected: 0 },
    { name: "UTF-16 starts with bytes 'n\\0e\\0…' (no raw needle)", cmd: "grep -raFqsU -- needle utf16only", expected: 1 },
    { name: "NUL after match", cmd: "grep -raFqsU -- needle binonly", expected: 0 },
    { name: "NUL-before file only", cmd: "grep -raFqsU -- needle 'binonly/bin-before.bin'", expected: 0 },
    { name: "NUL-after file only", cmd: "grep -raFqsU -- needle 'binonly/bin-after.bin'", expected: 0 },
  ];

  // --- Refused shapes: original command returned untouched (single execution).
  const refused = [
    "grep -rInF -- needle .",
    "grep -raFq -- needle .", // no -s
    "grep -raFqs -- needle .", // no -U: CR guessing diverges
    "grep -rFqsU -- needle .", // no -a
    "grep -aFqsU -- needle .", // no -r
    "grep -raFqsU -- needle", // no dir: stdin
    "grep -raFqsU -- needle -", // stdin operand
    "grep -raFqsUi -- needle .", // -i folding diverges
    "grep -raFqsUw -- needle .", // -w boundary classes differ
    "grep -raFqsUI -- needle .", // -I
    "grep -raFqsUl -- needle .",
    "grep -raFqsUc -- needle .",
    "grep -raFqsUv -- needle .",
    "grep -raFqsUo -- needle .",
    "grep -raFqsUL -- needle .",
    "grep -raFqsU -m1 -- needle .",
    "grep -raFqsU -A1 -- needle .",
    "grep -raFqsU -f p.txt .",
    "grep -raFqsU -e a -e b .",
    "grep -raFqsU --regexp=a --regexp=b .",
    "grep -raFqsU --include='*.txt' -- needle .",
    "grep -raFqsU --exclude='*.dat' -- needle .",
    "grep -raFqsU --exclude-dir=sub -- needle .",
    "grep -raFqsU -- needle . | cat",
    "grep -raFqsU -- needle . > out.txt",
    "grep -raFqsU -- needle . ; echo done",
    "grep -raFqsU -- needle *.txt",
    "grep -raFqsU -- needle $HOME",
    "grep -raFqsU -- needle `pwd`",
    "grep -raFqsU -- needle {a,b}",
    "grep -raFqsU -- 'unbalanced .",
    "grep -raFqsU -- '' .",
    "grep -raFqsU -- '/needle/' .", // leading /: MSYS arg conversion class
    "grep -raFqsU -- '/needle' .",
    "grep -raFqsU -- '//needle' .",
    "grep -raFqsU -- '/' .",
    "grep -raFqsU -- 'nee\tdle' .",
    "grep -raFqsU -- 'nee\ndle' .",
    "grep -raFqsU -- 'nee\rdle' .",
    "grep -raFqsU -- 'néedle' .",
    "grep -raFqsU -- $'needle' .",
    "grep -raFqsU -z -- needle .",
    "git grep -raFqsU needle",
    "rg -raFqsU -- needle .",
  ];

  let pass = 0;
  const failures = [];
  const ok = (msg) => {
    pass++;
    if (verbose) console.log("OK  ", msg);
  };
  const fail = (msg) => failures.push(msg);

  for (const c of accelerated) {
    const plan = await planAccelerationAsync(c.cmd, sample);
    if (!plan.accelerated) {
      fail(`${c.name}: expected acceleration, got refusal (${plan.refused})`);
      continue;
    }
    const g = run(c.cmd, sample);
    const a = run(plan.command, sample);
    const same =
      g.status === a.status &&
      Buffer.compare(g.stdout, a.stdout) === 0 &&
      Buffer.compare(g.stderr, a.stderr) === 0;
    if (!same) {
      fail(
        `${c.name}: status ${g.status}/${a.status} stdout ${g.stdout.length}/${a.stdout.length} ` +
          `stderr ${JSON.stringify(g.stderr.toString().slice(0, 80))}/${JSON.stringify(a.stderr.toString().slice(0, 80))}`,
      );
      continue;
    }
    if (c.expected !== undefined && g.status !== c.expected) {
      fail(`${c.name}: status ${g.status} !== expected ${c.expected}`);
      continue;
    }
    // -q + -s contract: nothing on stdout/stderr for either engine.
    if (g.stdout.length !== 0 || g.stderr.length !== 0) {
      fail(`${c.name}: expected quiet silent output, got out=${g.stdout.length} err=${g.stderr.length}`);
      continue;
    }
    ok(`EQ exit ${g.status} ${c.name}`);
  }

  for (const v0 of refused) {
    // Preserve the literal backslash-escaped control chars used in the list.
    const cmd = v0.replaceAll("\\t", "\t").replaceAll("\\n", "\n").replaceAll("\\r", "\r");
    const plan = await planAccelerationAsync(cmd, sample);
    if (plan.accelerated) {
      fail(`expected refusal: ${JSON.stringify(cmd)}`);
      continue;
    }
    if (plan.command !== cmd) {
      fail(`refusal must return original untouched: ${JSON.stringify(cmd)} -> ${JSON.stringify(plan.command)}`);
      continue;
    }
    ok(`refused ${JSON.stringify(cmd)}`);
  }

  // --- Environment refusals via injected planner options (no real env edit).
  {
    const fakeBackend = { rgPath: "C:/fake/rg.exe", grepPath: "C:/fake/git/usr/bin/grep.exe" };
    const cleanPath = "C:/fake/git/usr/bin";
    const cleanEnv = { PATH: cleanPath };
    const cleanCwd = path.join(root, "clean-cwd");
    mkdirSync(cleanCwd, { recursive: true });
    const shimDir = path.join(root, "shim");
    mkdirSync(shimDir, { recursive: true });
    writeFileSync(path.join(shimDir, "grep.cmd"), "@echo SHIM\r\n");
    const probe = "grep -raFqsU -- needle .";
    const envCases = [
      ["BASH_ENV", { env: { ...cleanEnv, BASH_ENV: "x.sh" } }],
      ["exported fn %%", { env: { ...cleanEnv, "BASH_FUNC_grep%%": "() { :; }" } }],
      ["exported fn %", { env: { ...cleanEnv, "BASH_FUNC_grep%": "() { :; }" } }],
      ["GREP_OPTIONS", { env: { ...cleanEnv, GREP_OPTIONS: "-i" } }],
      ["PATH shim before pinned", { pathEnv: `${shimDir};${cleanPath}`, env: { ...cleanEnv, PATH: `${shimDir};${cleanPath}` } }],
      ["non-Windows", { platform: "linux" }],
      ["missing backend", { backend: { missing: "rg not found" } }],
    ];
    for (const [label, opts] of envCases) {
      const plan = planAccelerationSync(probe, cleanCwd, {
        platform: "win32",
        backend: fakeBackend,
        pathEnv: cleanPath,
        env: cleanEnv,
        cwd: cleanCwd,
        ...opts,
      });
      if (plan.accelerated || plan.command !== probe) {
        fail(`env refusal failed: ${label}`);
      } else {
        ok(`env refused ${label}`);
      }
    }
  }

  console.log(`\npass=${pass} fail=${failures.length}`);
  if (failures.length) {
    for (const f of failures) console.error("FAIL " + f);
    process.exit(1);
  }
} finally {
  if (root) rmSync(root, { recursive: true, force: true });
}
console.log("bash-accel-diff: all grep -raFqsU shapes verified byte-identical or safely refused");
