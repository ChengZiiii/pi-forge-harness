#!/usr/bin/env node
// Task 1.2 independent backend probe for accelerate-native-project-search.
// Writes only under archive/2026-12-22-search/backends/. No product changes,
// no builds, no git writes, no desktop or model calls.
import {
  promises as fsp,
  linkSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  lstatSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "fixture");
const OUTSIDE = join(HERE, "outside-secret");
const EMPTY_HOME = join(HERE, "empty-home");
const EMPTY_TREE = join(HERE, "empty-tree");
const EVIDENCE = join(HERE, "evidence");
const MAX_FILE_BYTES = 8 * 1024 * 1024;

const now = () => performance.now();
const round3 = (n) => Math.round(n * 1000) / 1000;
const median = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  if (!a.length) return null;
  const m = Math.floor(a.length / 2);
  return round3(a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2);
};
const p95 = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  if (!a.length) return null;
  return round3(a[Math.min(a.length - 1, Math.ceil(a.length * 0.95) - 1)]);
};
const relFwd = (p) => relative(FIXTURE, resolve(p)).split(sep).join("/");
const relHERE = (p) => relative(HERE, resolve(p)).split(sep).join("/");
const normKey = (p) => {
  const x = resolve(p).replaceAll("\\", "/");
  return process.platform === "win32" ? x.toLowerCase() : x;
};
const equalPath = (a, b) => normKey(a) === normKey(b);
function containsPath(root, p) {
  const r = relative(root, resolve(p));
  if (process.platform === "win32") {
    const rl = r.toLowerCase();
    return rl === "" || (!isAbsolute(r) && rl !== ".." && !rl.startsWith("..\\") && !rl.startsWith("../"));
  }
  return r === "" || (!isAbsolute(r) && r !== ".." && !r.startsWith(".." + sep));
}
const isInternal = (p) => containsPath(FIXTURE, p);
const isGitName = (name) => name === ".git" || (process.platform === "win32" && name.toLowerCase() === ".git");
const hasGitSegment = (p) => {
  const parts = relFwd(p).split("/");
  return parts.some((x) => isGitName(x));
};
const identityOf = (info, fallback) => {
  if (info && info.ino !== undefined && info.dev !== undefined) return `${String(info.dev)}:${String(info.ino)}`;
  return normKey(fallback);
};
const sameIdentity = (a, b) => String(a.ino) === String(b.ino) && String(a.dev) === String(b.dev);

// ---------------------------------------------------------------------------
// Fixture: ~500 small files, hidden/ignore/binary/empty/hardlink/junction/nested .git
// ---------------------------------------------------------------------------
const IGNORED_PATHS = new Set([
  "ignored-dir/x.ts",
  "ignored-dir/y.log",
  "skip.log",
  "docs/ignored.md",
  "rgonly.txt",
  "nested/skip.tmp",
]);

function buildFixture() {
  for (const link of ["z-link-src", "z-link-out"]) {
    const p = join(FIXTURE, link);
    try {
      lstatSync(p);
      unlinkSync(p);
    } catch { /* absent */ }
  }
  rmSync(FIXTURE, { recursive: true, force: true });
  rmSync(OUTSIDE, { recursive: true, force: true });
  rmSync(EMPTY_HOME, { recursive: true, force: true });
  rmSync(EMPTY_TREE, { recursive: true, force: true });
  mkdirSync(EMPTY_HOME + "/.config", { recursive: true });
  mkdirSync(EMPTY_TREE, { recursive: true });
  mkdirSync(OUTSIDE, { recursive: true });

  const allFiles = [];
  const needleFiles = new Set();
  function put(rel, content, hasNeedle = false) {
    const abs = join(FIXTURE, rel.split("/").join(sep));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
    allFiles.push(rel);
    if (hasNeedle) needleFiles.add(rel);
  }
  function content(rel) {
    return `shared line ${rel}\nneedle ${rel}\n`;
  }

  // Root config/ignore files (no needle in config bodies).
  put(".gitignore", "ignored-dir/\n*.log\n!keep.log\n");
  put(".ignore", "docs/ignored.md\n");
  put(".rgignore", "rgonly.txt\n");
  put(".fdignore", "fdonly.txt\n");
  put("keep.log", content("keep.log"), true);
  put("rgonly.txt", content("rgonly.txt"), true);
  put("fdonly.txt", content("fdonly.txt"), true);
  put("empty.txt", "");
  put(
    "binary.bin",
    Buffer.concat([Buffer.from([0x00, 0x01, 0x02, 0x03]), Buffer.from("needle binary\n")]),
    false,
  );

  // .git directory content must always be excluded.
  put(".git/HEAD", "ref: refs/heads/main\n");
  put(".git/objects/o", "object\n");

  // src core + hardlink.
  put("src/a.ts", content("src/a.ts"), true);
  put("src/b.ts", "no match\n");
  put("src/c.js", content("src/c.js"), true);
  put("src/d.md", content("src/d.md"), true);
  put("src/e.txt", content("src/e.txt"), true);
  const aAbs = join(FIXTURE, "src", "a.ts");
  const hardAbs = join(FIXTURE, "src", "hardlink.ts");
  linkSync(aAbs, hardAbs);
  allFiles.push("src/hardlink.ts");
  needleFiles.add("src/hardlink.ts");

  // 16 x 16 files under src/dNN.
  for (let d = 0; d < 16; d++) {
    const dn = String(d).padStart(2, "0");
    for (let f = 0; f < 16; f++) {
      const fn = String(f).padStart(2, "0");
      const ext = [".ts", ".js", ".md", ".txt"][(d + f) % 4];
      const rel = `src/d${dn}/f${fn}${ext}`;
      put(rel, content(rel), true);
    }
  }

  // docs: 31 ordinary + 1 ignored.
  put("docs/ignored.md", content("docs/ignored.md"), true);
  for (let i = 0; i < 31; i++) {
    const nn = String(i).padStart(2, "0");
    const ext = [".md", ".txt", ".ts", ".js"][i % 4];
    const rel = `docs/doc${nn}${ext}`;
    put(rel, content(rel), true);
  }

  // bulk: 12 x 16 files.
  for (let d = 0; d < 12; d++) {
    const dn = String(d).padStart(2, "0");
    for (let f = 0; f < 16; f++) {
      const fn = String(f).padStart(2, "0");
      const ext = [".ts", ".js", ".md", ".txt"][(d * 3 + f) % 4];
      const rel = `bulk/b${dn}/f${fn}${ext}`;
      put(rel, content(rel), true);
    }
  }

  // Hidden entries.
  put(".hiddenfile", content(".hiddenfile"), true);
  put(".hidden-dir/h1.ts", content(".hidden-dir/h1.ts"), true);
  put(".hidden-dir/h2.txt", content(".hidden-dir/h2.txt"), true);

  // Ignored dir and log.
  put("ignored-dir/x.ts", content("ignored-dir/x.ts"), true);
  put("ignored-dir/y.log", content("ignored-dir/y.log"), true);
  put("skip.log", content("skip.log"), true);

  // Nested repository with its own ignore rule.
  put("nested/.git/HEAD", "ref: refs/heads/main\n");
  put("nested/.gitignore", "*.tmp\n");
  put("nested/ok.ts", content("nested/ok.ts"), true);
  put("nested/skip.tmp", content("nested/skip.tmp"), true);

  // External target (outside fixture root) and junctions.
  writeFileSync(join(OUTSIDE, "secret.txt"), "shared line outside\nneedle outside-secret\n");
  symlinkSync(join(FIXTURE, "src"), join(FIXTURE, "z-link-src"), "junction");
  symlinkSync(OUTSIDE, join(FIXTURE, "z-link-out"), "junction");

  const noIgnoreOracle = allFiles
    .filter((p) => !hasGitSegment(p))
    .filter((p) => p !== "src/hardlink.ts") // contract dedupes real-target hardlink after src/a.ts
    .sort();
  const ignoreOracle = noIgnoreOracle.filter((p) => !IGNORED_PATHS.has(p)).sort();
  const globTsOracle = noIgnoreOracle.filter((p) => p.split("/").pop().endsWith(".ts")).sort();
  const followAllowPaths = [...noIgnoreOracle, "z-link-out/secret.txt"].sort();

  const rowsNoIgnore = noIgnoreOracle
    .filter((p) => needleFiles.has(p))
    .sort()
    .map((p) => ({ path: p, line: 2, text: `needle ${p}` }));
  const rowsIgnore = ignoreOracle
    .filter((p) => needleFiles.has(p))
    .map((p) => ({ path: p, line: 2, text: `needle ${p}` }));
  const rowsFollowAllow = [
    ...rowsNoIgnore,
    { path: "z-link-out/secret.txt", line: 2, text: "needle outside-secret" },
  ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));

  const manifest = {
    root: FIXTURE,
    outside: OUTSIDE,
    regularPathsIncludingGitAndHardlink: allFiles.length,
    noIgnoreOracle,
    ignoreOracle,
    globTsOracle,
    followAllowPaths,
    ignoredPaths: [...IGNORED_PATHS].sort(),
    rowsNoIgnore,
    rowsIgnore,
    rowsFollowAllow,
    note:
      "noIgnoreOracle excludes .git trees and one hardlink duplicate (src/hardlink.ts) per contract; ignoreOracle applies .gitignore/.ignore/.rgignore (not .fdignore).",
  };
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, "fixture-manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

// ---------------------------------------------------------------------------
// Ignore + glob helpers (probe-local, fixture-focused but general for basics)
// ---------------------------------------------------------------------------
function globToRegExp(pattern, anchored) {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          out += "(?:.*/)?";
        } else out += ".*";
      } else out += "[^/]*";
    } else if (c === "?") out += "[^/]";
    else if ("\\^$.|+()[]{}".includes(c)) out += "\\" + c;
    else out += c;
  }
  return new RegExp((anchored ? "^" : "(?:^|/)") + out + "$");
}

function matchGlob(pattern, relPath) {
  return globToRegExp(pattern, pattern.includes("/")).test(relPath);
}

function parseIgnoreRules(text, baseRel, rules) {
  for (let raw of text.split(/\r?\n/)) {
    let line = raw.trimEnd();
    if (!line || line.startsWith("#")) continue;
    let negate = false;
    if (line.startsWith("!")) {
      negate = true;
      line = line.slice(1);
    }
    let directory = false;
    if (line.endsWith("/")) {
      directory = true;
      line = line.slice(0, -1);
    }
    const anchored = line.startsWith("/") || line.includes("/");
    if (line.startsWith("/")) line = line.slice(1);
    if (!line) continue;
    rules.push({ base: baseRel, regex: globToRegExp(line, anchored), negate, directory });
  }
}

function isIgnored(rules, relPath, isDir) {
  let ignored = false;
  for (const rule of rules) {
    let local = relPath;
    if (rule.base) {
      if (relPath === rule.base) local = "";
      else if (relPath.startsWith(rule.base + "/")) local = relPath.slice(rule.base.length + 1);
      else continue;
    }
    if (rule.directory && !isDir) continue;
    if (local !== "" && rule.regex.test(local)) ignored = !rule.negate;
  }
  return ignored;
}

function matchLines(bytes, pattern) {
  const text = bytes.toString("utf8");
  const lines = text.split(/\r?\n/);
  const re = new RegExp(pattern);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (re.test(line)) rows.push({ line: i + 1, text: line });
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Errors, policy, tracker
// ---------------------------------------------------------------------------
class LimitReached extends Error {
  constructor() {
    super("result limit reached");
    this.name = "LimitReached";
  }
}
class AuthDenied extends Error {
  constructor(path) {
    super(`External search denied: ${path}`);
    this.name = "AuthDenied";
  }
}
function classifyError(e) {
  if (e?.name === "LimitReached") return "limit";
  if (e?.name === "AuthDenied") return "auth_denied";
  if (e?.name === "ProbeAbort") return "aborted";
  if (e?.name === "ProbeTimeout") return "timeout";
  return "error";
}

class Policy {
  constructor({ signal, authorize }) {
    this.signal = signal;
    this.authorize = authorize ?? (async () => true);
    this.authEvents = [];
    this.abortAt = null;
    if (signal) {
      if (signal.aborted) this.abortAt = now();
      signal.addEventListener(
        "abort",
        () => {
          if (this.abortAt === null) this.abortAt = now();
        },
        { once: true },
      );
    }
  }
  check(deadline = null) {
    if (this.signal?.aborted) {
      const e = new Error("probe-aborted");
      e.name = "ProbeAbort";
      throw e;
    }
    if (deadline && now() > deadline) {
      const e = new Error("probe-timeout");
      e.name = "ProbeTimeout";
      throw e;
    }
  }
  async assertExternal(p, info, purpose) {
    const ev = {
      t: now(),
      path: relHERE(p),
      resolved: resolve(p),
      purpose,
      decision: null,
    };
    this.authEvents.push(ev);
    let ok;
    try {
      ok = await this.authorize({ path: resolve(p), purpose });
    } catch (e) {
      ev.decision = "error";
      throw e;
    }
    ev.decision = ok ? "allow" : "deny";
    if (!ok) throw new AuthDenied(relHERE(p));
  }
}

class Tracker {
  constructor({ signal, onOpen }) {
    this.signal = signal;
    this.onOpen = onOpen;
    this.t0 = now();
    this.opens = [];
    this.reads = [];
    this.closes = [];
    this.active = new Set();
    this.maxActive = 0;
    this.openErrors = [];
    this.dirListingPaths = [];
    this.counters = { lstatCalls: 0, statCalls: 0, realpathCalls: 0, fstatCalls: 0, dirListings: 0 };
  }
  async lstat(p) {
    this.counters.lstatCalls++;
    return fsp.lstat(p, { bigint: true });
  }
  async stat(p) {
    this.counters.statCalls++;
    return fsp.stat(p, { bigint: true });
  }
  async realpath(p) {
    this.counters.realpathCalls++;
    return fsp.realpath(p);
  }
  async readdir(p) {
    this.counters.dirListings++;
    this.dirListingPaths.push(resolve(p));
    return fsp.readdir(p, { withFileTypes: true });
  }
  async openFile(path, purpose = "content") {
    const openStartedAt = now();
    let handle;
    try {
      handle = await fsp.open(path, "r");
    } catch (e) {
      this.openErrors.push({ path: relHERE(path), code: e.code ?? null, purpose, at: openStartedAt });
      throw e;
    }
    const entry = {
      path: resolve(path),
      purpose,
      openStartedAt,
      openedAt: now(),
      afterAbort: this.signal?.aborted ?? false,
      reads: 0,
      bytes: 0,
    };
    this.opens.push(entry);
    if (this.onOpen) this.onOpen(entry, this);
    const self = this;
    const wrap = {
      entry,
      async stat(opts) {
        self.counters.fstatCalls++;
        return handle.stat(opts);
      },
      async read(buffer, offset, length, position) {
        const startedAt = now();
        const startedAfterAbort = self.signal?.aborted ?? false;
        let res;
        try {
          res = await handle.read(buffer, offset, length, position);
        } catch (e) {
          self.openErrors.push({
            path: relHERE(path),
            code: e.code ?? null,
            purpose,
            at: startedAt,
            op: "read",
          });
          throw e;
        }
        if (res.bytesRead > 0) {
          const ev = {
            path: resolve(path),
            purpose,
            bytes: res.bytesRead,
            startedAt,
            endedAt: now(),
            startedAfterAbort,
            completedAfterAbort: self.signal?.aborted ?? false,
          };
          self.reads.push(ev);
          entry.reads++;
          entry.bytes += res.bytesRead;
        }
        return res;
      },
      async close() {
        try {
          await handle.close();
        } finally {
          self.closes.push({ path: resolve(path), at: now() });
          self.active.delete(wrap);
        }
      },
    };
    this.active.add(wrap);
    this.maxActive = Math.max(this.maxActive, this.active.size);
    return wrap;
  }
  async readFile(path, { purpose = "content", maxBytes = MAX_FILE_BYTES } = {}) {
    const fd = await this.openFile(path, purpose);
    try {
      const st = await fd.stat({ bigint: true });
      const size = Math.min(Number(st.size), maxBytes);
      const buf = Buffer.allocUnsafe(size + 1);
      let total = 0;
      while (total < buf.length) {
        const { bytesRead } = await fd.read(buf, total, buf.length - total, total);
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total >= buf.length) break;
      }
      return buf.subarray(0, total);
    } finally {
      await fd.close();
    }
  }
  summary({ startedAt, endedAt, policy }) {
    const contentOpens = this.opens.filter((o) => o.purpose === "content");
    const contentReads = this.reads.filter((r) => r.purpose === "content");
    const ignoreOpens = this.opens.filter((o) => o.purpose === "ignore");
    const extContentOpens = contentOpens.filter((o) => !isInternal(o.path));
    const extContentReads = contentReads.filter((r) => !isInternal(r.path));
    const extDirListings = this.dirListingPaths.filter((p) => !isInternal(p));
    const firstAuthByPath = new Map();
    for (const ev of policy.authEvents) {
      if (!firstAuthByPath.has(normKey(ev.resolved))) firstAuthByPath.set(normKey(ev.resolved), ev.t);
    }
    const externalOpensBeforeAuth = extContentOpens
      .filter((o) => {
        const at = firstAuthByPath.get(normKey(o.path));
        return at === undefined || o.openedAt < at;
      })
      .map((o) => relHERE(o.path));
    const abortAt = policy.abortAt;
    return {
      elapsedMs: round3(endedAt - startedAt),
      abortAt: abortAt === null ? null : round3(abortAt - startedAt),
      abortToSettleMs: abortAt === null ? null : round3(endedAt - abortAt),
      dirListings: this.counters.dirListings,
      lstatCalls: this.counters.lstatCalls,
      statCalls: this.counters.statCalls,
      fstatCalls: this.counters.fstatCalls,
      realpathCalls: this.counters.realpathCalls,
      fileOpens: this.opens.length,
      contentFileOpens: contentOpens.length,
      ignoreFileOpens: ignoreOpens.length,
      openErrors: this.openErrors,
      contentReadCalls: contentReads.length,
      contentBytesRead: contentReads.reduce((n, r) => n + r.bytes, 0),
      ignoreBytesRead: this.reads
        .filter((r) => r.purpose === "ignore")
        .reduce((n, r) => n + r.bytes, 0),
      maxActiveHandles: this.maxActive,
      unclosedHandles: this.active.size,
      opensStartedAfterAbort:
        abortAt === null ? 0 : this.opens.filter((o) => o.openStartedAt > abortAt).length,
      opensCompletedAfterAbort:
        abortAt === null ? 0 : this.opens.filter((o) => o.openedAt > abortAt).length,
      opensInFlightAtAbortCompletedAfter:
        abortAt === null
          ? 0
          : this.opens.filter((o) => o.openStartedAt <= abortAt && o.openedAt > abortAt).length,
      readsStartedAfterAbort:
        abortAt === null ? 0 : this.reads.filter((r) => r.startedAt > abortAt).length,
      readsCompletedAfterAbort:
        abortAt === null ? 0 : this.reads.filter((r) => r.endedAt > abortAt).length,
      externalContentFileOpens: extContentOpens.length,
      externalContentOpenPaths: extContentOpens.map((o) => relHERE(o.path)),
      externalContentBytesRead: extContentReads.reduce((n, r) => n + r.bytes, 0),
      externalContentReadPaths: [...new Set(extContentReads.map((r) => relHERE(r.path)))],
      externalDirListings: extDirListings.length,
      externalDirListingPaths: extDirListings.map((p) => relHERE(p)),
      externalFileOpensBeforeAuth: externalOpensBeforeAuth,
      authCalls: policy.authEvents.length,
      authEvents: policy.authEvents.map((e) => ({
        t: round3(e.t - startedAt),
        path: e.path,
        purpose: e.purpose,
        decision: e.decision,
      })),
    };
  }
}

function createState() {
  return {
    records: [],
    visited: 0,
    scanned: 0,
    binaryExcluded: 0,
    skipped: 0,
    duplicates: 0,
    skippedPaths: [],
    seenFiles: new Set(),
  };
}

function processFileBytes(opts, state, displayPath, raw, check) {
  if (raw.length > MAX_FILE_BYTES) {
    state.skipped++;
    state.skippedPaths.push(displayPath + " (size)");
    return;
  }
  const bytes = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
  if (bytes.subarray(0, 8192).includes(0)) {
    state.binaryExcluded++;
    return;
  }
  state.scanned++;
  const rows = matchLines(bytes, opts.pattern);
  for (const row of rows) {
    check();
    state.records.push({ path: displayPath, line: row.line, text: row.text });
    if (state.records.length >= opts.limit) throw new LimitReached();
  }
}

async function readBoundedTracked(tracker, path, maxBytes, expected, check) {
  check();
  const fd = await tracker.openFile(path, "content");
  try {
    const [before, initialPath] = await Promise.all([fd.stat({ bigint: true }), tracker.realpath(path)]);
    if (
      !before.isFile() ||
      (expected?.ino !== undefined &&
        (!sameIdentity(before, expected) || before.isDirectory() !== expected.isDirectory())) ||
      !equalPath(initialPath, path)
    ) {
      throw new Error("Search target changed before read");
    }
    if (before.size > BigInt(maxBytes)) return Buffer.alloc(maxBytes + 1);
    const size = Number(before.size);
    const bytes = Buffer.allocUnsafe(size + 1);
    let total = 0;
    for (;;) {
      check();
      const { bytesRead } = await fd.read(bytes, total, bytes.length - total, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total >= bytes.length) break;
    }
    const [after, finalPath] = await Promise.all([fd.stat({ bigint: true }), tracker.realpath(path)]);
    if (after.size > BigInt(maxBytes)) return Buffer.alloc(maxBytes + 1);
    if (
      total !== Number(before.size) ||
      !sameIdentity(before, after) ||
      after.size !== before.size ||
      !equalPath(finalPath, path)
    ) {
      throw new Error("Search target changed");
    }
    return bytes.subarray(0, Math.min(total, size));
  } finally {
    await fd.close();
  }
}

// ---------------------------------------------------------------------------
// Backend 1: direct native recursion (fs native readdir/lstat/open/read, no auth/verify/batch)
// ---------------------------------------------------------------------------
async function loadRules(tracker, dirLogical, dirReal, inherited, opts) {
  if (!opts.ignoreMode) return inherited;
  const rules = [...inherited];
  for (const name of [".gitignore", ".ignore", ".rgignore"]) {
    const p = join(dirReal, name);
    let st;
    try {
      st = await tracker.lstat(p);
    } catch (e) {
      if (e.code === "ENOENT") continue;
      throw e;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const bytes = await tracker.readFile(p, { purpose: "ignore" });
    parseIgnoreRules(bytes.toString("utf8"), relFwd(dirLogical), rules);
  }
  return rules;
}

async function scanDirect(opts, policy, tracker, state) {
  const check = () => policy.check(opts.deadline);
  async function walkDir(logical, real, inherited, ancestors) {
    check();
    const rules = await loadRules(tracker, logical, real, inherited, opts);
    const entries = await tracker.readdir(real);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      check();
      state.visited++;
      const name = ent.name;
      if (isGitName(name)) continue;
      if (!opts.hidden && name.startsWith(".")) continue;
      const cl = join(logical, name);
      const cr = join(real, name);
      let isSym = ent.isSymbolicLink();
      let isDir = ent.isDirectory();
      let isFile = ent.isFile();
      let targetReal = cr;
      let info = null;
      if (isSym) {
        if (!opts.follow) continue;
        info = await tracker.stat(cr);
        if (info.isDirectory()) {
          isDir = true;
          isFile = false;
          targetReal = await tracker.realpath(cr);
        } else if (info.isFile()) {
          isDir = false;
          isFile = true;
          targetReal = await tracker.realpath(cr);
        } else continue;
      } else if (isFile) {
        info = await tracker.lstat(cr);
      }
      const rel = relFwd(cl);
      if (opts.ignoreMode && isIgnored(rules, rel, isDir)) continue;
      if (isDir) {
        const key = normKey(targetReal);
        if (ancestors.has(key)) continue;
        ancestors.add(key);
        try {
          await walkDir(cl, targetReal, rules, ancestors);
        } finally {
          ancestors.delete(key);
        }
      } else if (isFile) {
        if (opts.glob && !matchGlob(opts.glob, rel)) continue;
        const ident = identityOf(info, targetReal);
        if (state.seenFiles.has(ident)) {
          state.duplicates++;
          state.skipped++;
          continue;
        }
        state.seenFiles.add(ident);
        await handleFile({ logical: cl, real: targetReal, info });
      }
    }
  }
  async function handleFile(t) {
    check();
    if (opts.kind === "glob") {
      state.scanned++;
      state.records.push({ path: relFwd(t.logical) });
      if (state.records.length >= opts.limit) throw new LimitReached();
      return;
    }
    if (Number(t.info.size ?? 0) > MAX_FILE_BYTES) {
      state.skipped++;
      return;
    }
    const fd = await tracker.openFile(t.real, "content");
    try {
      const before = await fd.stat({ bigint: true });
      const size = Number(before.size);
      const bytes = Buffer.allocUnsafe(size + 1);
      let total = 0;
      while (total < bytes.length) {
        check();
        const { bytesRead } = await fd.read(bytes, total, bytes.length - total, total);
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total >= bytes.length) break;
      }
      processFileBytes(opts, state, relFwd(t.logical), bytes.subarray(0, Math.min(total, size)), check);
    } finally {
      await fd.close();
    }
  }
  const rootInfo = await tracker.lstat(FIXTURE);
  if (!rootInfo.isDirectory()) throw new Error("fixture root not a directory");
  const ancestors = new Set([normKey(FIXTURE)]);
  await walkDir(FIXTURE, FIXTURE, [], ancestors);
  return { status: "completed" };
}

// ---------------------------------------------------------------------------
// Controlled walker used by authorized-batch and handle-auth stream
// ---------------------------------------------------------------------------
async function walkControlled(opts, policy, tracker, state, onTarget) {
  const check = () => policy.check(opts.deadline);
  async function inspect(logical, candidate, explicit = false, countVisited = true) {
    check();
    if (countVisited) state.visited++;
    if (hasGitSegment(logical) || hasGitSegment(candidate)) return null;
    const lexical = await tracker.lstat(candidate);
    if (lexical.isSymbolicLink() && !opts.follow && !explicit) return null;
    if (
      !explicit &&
      opts.kind === "grep" &&
      lexical.isFile() &&
      !lexical.isSymbolicLink() &&
      lexical.ino !== undefined
    ) {
      return { logical, real: candidate, info: lexical };
    }
    const real = await tracker.realpath(candidate);
    if (hasGitSegment(real)) return null;
    const info = lexical.isSymbolicLink() ? await tracker.stat(real) : lexical;
    if (!lexical.isSymbolicLink() && !equalPath(candidate, real) && !explicit) {
      state.skipped++;
      state.skippedPaths.push(relFwd(logical) + " (path changed)");
      return null;
    }
    return { logical, real, info };
  }
  async function walkDir(t, inherited, ancestors) {
    check();
    const rules = await loadRules(tracker, t.logical, t.real, inherited, opts);
    const names = (await tracker.readdir(t.real)).map((e) => e.name).sort();
    for (let start = 0; start < names.length; start += 32) {
      check();
      const chunk = names.slice(start, start + 32);
      const targets = await Promise.all(
        chunk.map(async (name) => {
          check();
          return inspect(join(t.logical, name), join(t.real, name));
        }),
      );
      for (const target of targets) {
        check();
        if (!target) continue;
        if (opts.ignoreMode && isIgnored(rules, relFwd(target.logical), target.info.isDirectory())) {
          continue;
        }
        const action = await onTarget(target, rules);
        if (action === "descend") {
          const key = normKey(target.real);
          if (ancestors.has(key)) continue;
          ancestors.add(key);
          try {
            await walkDir(target, rules, ancestors);
          } finally {
            ancestors.delete(key);
          }
        }
      }
    }
  }
  const rootTarget = await inspect(FIXTURE, FIXTURE, true, false);
  if (!rootTarget) throw new Error("Search root excluded");
  if (!isInternal(rootTarget.real)) {
    await policy.assertExternal(rootTarget.real, rootTarget.info, "directory");
  }
  const ancestors = new Set([normKey(rootTarget.real)]);
  if (rootTarget.info.isDirectory()) await walkDir(rootTarget, [], ancestors);
  else {
    const action = await onTarget(rootTarget, []);
    void action;
  }
}

function makeAuthorizeVerify(opts, policy, tracker, state) {
  return async function authorizeVerify(t) {
    const check = () => policy.check(opts.deadline);
    if (!isInternal(t.real)) {
      await policy.assertExternal(t.real, t.info, t.info.isDirectory() ? "directory" : "file");
    }
    check();
    const nowInfo = await tracker.stat(t.real);
    const rp = await tracker.realpath(t.logical);
    if (
      !equalPath(rp, t.real) ||
      !sameIdentity(nowInfo, t.info) ||
      nowInfo.isDirectory() !== t.info.isDirectory()
    ) {
      state.skipped++;
      state.skippedPaths.push(relFwd(t.logical) + " (identity changed)");
      return false;
    }
    return true;
  };
}

// ---------------------------------------------------------------------------
// Backend 2: authorized batch (current 0.5.0 read path shape, 16-file batches)
// ---------------------------------------------------------------------------
async function scanAuthorizedBatch(opts, policy, tracker, state) {
  const check = () => policy.check(opts.deadline);
  const authorizeVerify = makeAuthorizeVerify(opts, policy, tracker, state);
  const pending = [];

  async function flushPending() {
    if (!pending.length) return;
    const batch = pending.splice(0);
    await scanBatch(batch);
  }
  async function scanBatch(batch) {
    check();
    const reads = await Promise.allSettled(
      batch.map(async (t) => {
        check();
        return readBoundedTracked(tracker, t.real, MAX_FILE_BYTES, t.info, check);
      }),
    );
    const files = [];
    const names = [];
    for (let i = 0; i < reads.length; i++) {
      check();
      const t = batch[i];
      const read = reads[i];
      if (read.status === "rejected") throw read.reason;
      const raw = read.value;
      if (raw.length > MAX_FILE_BYTES) {
        state.skipped++;
        continue;
      }
      const bytes = raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? raw.subarray(3) : raw;
      if (bytes.subarray(0, 8192).includes(0)) {
        state.binaryExcluded++;
        continue;
      }
      files.push(bytes);
      names.push(relFwd(t.logical));
    }
    for (let i = 0; i < files.length; i++) {
      check();
      state.scanned++;
      const rows = matchLines(files[i], opts.pattern);
      for (const row of rows) {
        check();
        state.records.push({ path: names[i], line: row.line, text: row.text });
        if (state.records.length >= opts.limit) throw new LimitReached();
      }
    }
  }

  const onTarget = async (t, rules) => {
    check();
    if (t.info.isDirectory()) {
      if (pending.length) await flushPending();
      if (!(await authorizeVerify(t))) return "done";
      return "descend";
    }
    if (!t.info.isFile()) return "done";
    if (opts.kind === "glob") {
      if (!(await authorizeVerify(t))) return "done";
      if (opts.glob && !matchGlob(opts.glob, relFwd(t.logical))) return "done";
      const ident = identityOf(t.info, t.real);
      if (state.seenFiles.has(ident)) {
        state.duplicates++;
        state.skipped++;
        return "done";
      }
      state.seenFiles.add(ident);
      state.scanned++;
      state.records.push({ path: relFwd(t.logical) });
      if (state.records.length >= opts.limit) throw new LimitReached();
      return "done";
    }
    if (pending.length && (opts.glob || !isInternal(t.real) || !equalPath(t.logical, t.real))) {
      await flushPending();
    }
    if ((!isInternal(t.real) || !equalPath(t.logical, t.real)) && !(await authorizeVerify(t))) {
      return "done";
    }
    if (opts.glob && !matchGlob(opts.glob, relFwd(t.logical))) return "done";
    const ident = identityOf(t.info, t.real);
    if (state.seenFiles.has(ident)) {
      state.duplicates++;
      state.skipped++;
      return "done";
    }
    state.seenFiles.add(ident);
    if (Number(t.info.size ?? 0) > MAX_FILE_BYTES) {
      state.skipped++;
      return "done";
    }
    pending.push(t);
    if (pending.length === 16 || pending.reduce((n, x) => n + Number(x.info.size ?? 0), 0) > MAX_FILE_BYTES) {
      await flushPending();
    }
    return "done";
  };

  await walkControlled(opts, policy, tracker, state, onTarget);
  if (pending.length) await flushPending();
  return { status: "completed" };
}

// ---------------------------------------------------------------------------
// Backend 3: handle-authorized stream (open -> fstat/realpath -> authorize -> read same handle)
// ---------------------------------------------------------------------------
async function scanHandleStream(opts, policy, tracker, state) {
  const check = () => policy.check(opts.deadline);
  const authorizeVerify = makeAuthorizeVerify(opts, policy, tracker, state);

  async function processFile(t) {
    check();
    if (opts.glob && !matchGlob(opts.glob, relFwd(t.logical))) return;
    const ident = identityOf(t.info, t.real);
    if (state.seenFiles.has(ident)) {
      state.duplicates++;
      state.skipped++;
      return;
    }
    state.seenFiles.add(ident);
    if (Number(t.info.size ?? 0) > MAX_FILE_BYTES) {
      state.skipped++;
      return;
    }
    const fd = await tracker.openFile(t.real, "content");
    try {
      const before = await fd.stat({ bigint: true });
      const initialPath = await tracker.realpath(t.real);
      if (
        !before.isFile() ||
        !sameIdentity(before, t.info) ||
        !equalPath(initialPath, t.real)
      ) {
        throw new Error("Search target changed before read");
      }
      if (!isInternal(t.real)) {
        await policy.assertExternal(t.real, t.info, "file");
        check();
      }
      if (before.size > BigInt(MAX_FILE_BYTES)) {
        state.skipped++;
        return;
      }
      const size = Number(before.size);
      const bytes = Buffer.allocUnsafe(size + 1);
      let total = 0;
      for (;;) {
        check();
        const { bytesRead } = await fd.read(bytes, total, bytes.length - total, total);
        if (bytesRead <= 0) break;
        total += bytesRead;
        if (total >= bytes.length) break;
      }
      const [after, finalPath] = await Promise.all([
        fd.stat({ bigint: true }),
        tracker.realpath(t.real),
      ]);
      if (
        total !== Number(before.size) ||
        !sameIdentity(before, after) ||
        after.size !== before.size ||
        !equalPath(finalPath, t.real)
      ) {
        throw new Error("Search target changed");
      }
      processFileBytes(
        opts,
        state,
        relFwd(t.logical),
        bytes.subarray(0, Math.min(total, size)),
        check,
      );
    } finally {
      await fd.close();
    }
  }

  const onTarget = async (t, rules) => {
    check();
    if (t.info.isDirectory()) {
      if (!(await authorizeVerify(t))) return "done";
      return "descend";
    }
    if (!t.info.isFile()) return "done";
    if (opts.kind === "glob") {
      if (!(await authorizeVerify(t))) return "done";
      if (opts.glob && !matchGlob(opts.glob, relFwd(t.logical))) return "done";
      const ident = identityOf(t.info, t.real);
      if (state.seenFiles.has(ident)) {
        state.duplicates++;
        state.skipped++;
        return "done";
      }
      state.seenFiles.add(ident);
      state.scanned++;
      state.records.push({ path: relFwd(t.logical) });
      if (state.records.length >= opts.limit) throw new LimitReached();
      return "done";
    }
    await processFile(t);
    return "done";
  };

  await walkControlled(opts, policy, tracker, state, onTarget);
  return { status: "completed" };
}

// ---------------------------------------------------------------------------
// Run helpers / comparisons
// ---------------------------------------------------------------------------
const BACKENDS = {
  "direct-native": scanDirect,
  "authorized-batch": scanAuthorizedBatch,
  "handle-auth-stream": scanHandleStream,
};

function normalizeRecords(records, kind) {
  const out = records.map((r) =>
    kind === "glob"
      ? { path: r.path }
      : { path: r.path, line: r.line, text: r.text },
  );
  out.sort((a, b) => {
    if (a.path !== b.path) return a.path < b.path ? -1 : 1;
    return (a.line ?? 0) - (b.line ?? 0);
  });
  return out;
}

async function runBackendOnce(backendName, opts, runConfig = {}) {
  const controller = runConfig.controller ?? new AbortController();
  if (runConfig.prestartAbort) controller.abort(new Error("pre-aborted"));
  const policy = new Policy({ signal: controller.signal, authorize: runConfig.authorize });
  const onOpen = runConfig.onOpen ? runConfig.onOpen(controller) : undefined;
  const tracker = new Tracker({ signal: controller.signal, onOpen });
  const state = createState();
  const startedAt = now();
  let status = "completed";
  let error = null;
  try {
    const fn = BACKENDS[backendName];
    if (!fn) throw new Error("unknown backend " + backendName);
    const r = await fn(opts, policy, tracker, state);
    status = r?.status ?? "completed";
  } catch (e) {
    status = classifyError(e);
    error = `${e?.name ?? "Error"}: ${e?.message ?? String(e)}`;
  }
  const endedAt = now();
  const records = normalizeRecords(state.records, opts.kind);
  const summary = tracker.summary({ startedAt, endedAt, policy });
  return {
    backend: backendName,
    status,
    error,
    counts: {
      visited: state.visited,
      scanned: state.scanned,
      binaryExcluded: state.binaryExcluded,
      skipped: state.skipped,
      duplicates: state.duplicates,
      records: records.length,
    },
    records,
    summary,
  };
}

function comparePathLists(expected, actualRecords) {
  const actualAll = actualRecords.map((r) => r.path);
  const actualUnique = [...new Set(actualAll)].sort();
  const expectedSet = new Set(expected);
  const actualSet = new Set(actualUnique);
  const missing = expected.filter((p) => !actualSet.has(p));
  const extra = actualUnique.filter((p) => !expectedSet.has(p));
  return {
    equal: missing.length === 0 && extra.length === 0,
    expectedCount: expected.length,
    actualCount: actualUnique.length,
    duplicateRecordCount: actualAll.length - actualUnique.length,
    missing,
    extra,
  };
}

function compareRows(expected, actualRecords, maxList = 12) {
  const key = (r) => `${r.path}\u0000${r.line}\u0000${r.text}`;
  const expMap = new Map();
  for (const r of expected) expMap.set(key(r), (expMap.get(key(r)) ?? 0) + 1);
  const actMap = new Map();
  for (const r of actualRecords) actMap.set(key(r), (actMap.get(key(r)) ?? 0) + 1);
  const missing = [];
  for (const [k, n] of expMap) {
    const got = actMap.get(k) ?? 0;
    for (let i = got; i < n; i++) if (missing.length < maxList) missing.push(k.split("\u0000"));
  }
  const extra = [];
  for (const [k, n] of actMap) {
    const exp = expMap.get(k) ?? 0;
    for (let i = exp; i < n; i++) if (extra.length < maxList) extra.push(k.split("\u0000"));
  }
  const expTotal = expected.length;
  const actTotal = actualRecords.length;
  return {
    equal: missing.length === 0 && extra.length === 0 && expTotal === actTotal,
    expectedCount: expTotal,
    actualCount: actTotal,
    missing,
    extra,
  };
}

// ---------------------------------------------------------------------------
// External child tools (fd / rg --files)
// ---------------------------------------------------------------------------
function resolveBinary(name) {
  try {
    const out = execFileSync("where", [name], { encoding: "utf8" });
    const line = out
      .split(/\r?\n/)
      .map((x) => x.trim())
      .filter(Boolean)[0];
    if (line) return line;
  } catch { /* fall through */ }
  return name;
}
function toolVersion(bin) {
  try {
    const out = execFileSync(bin, ["--version"], { encoding: "utf8" });
    return out.split(/\r?\n/)[0].trim();
  } catch (e) {
    return `unavailable: ${e?.message ?? e}`;
  }
}

const CHILD_ENV = {
  ...process.env,
  HOME: EMPTY_HOME,
  USERPROFILE: EMPTY_HOME,
  XDG_CONFIG_HOME: join(EMPTY_HOME, ".config"),
  APPDATA: join(EMPTY_HOME, "AppData"),
  LOCALAPPDATA: join(EMPTY_HOME, "AppDataLocal"),
};

function parseChildPaths(stdout) {
  const out = [];
  for (const line of stdout.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    const abs = isAbsolute(s) ? resolve(s) : resolve(FIXTURE, s);
    out.push(relFwd(abs));
  }
  return out.sort();
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runChildProcess(bin, args, opts = {}) {
  const cwd = opts.cwd ?? HERE;
  const env = opts.env ?? CHILD_ENV;
  const startedAt = now();
  if (opts.prestartAbort) {
    return Promise.resolve({
      bin,
      args,
      spawned: false,
      status: "aborted_before_spawn",
      elapsedMs: 0,
      killLatencyMs: 0,
      paths: [],
      stdoutBytes: 0,
      bytesAfterKill: 0,
      aliveAfterClose: false,
    });
  }
  return new Promise((resolveRun) => {
    let child;
    try {
      child = spawn(bin, args, { cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      resolveRun({ bin, args, spawned: false, error: String(e) });
      return;
    }
    const pid = child.pid;
    let spawnAt = null;
    let killAt = null;
    let killed = false;
    let aliveAtKill = null;
    let linesAtKill = 0;
    let bytesAfterKill = 0;
    let outLen = 0;
    let errLen = 0;
    const chunks = [];
    let stderr = "";
    let killWhy = null;
    const kill = (why) => {
      if (killed) return;
      killed = true;
      killWhy = why;
      killAt = now();
      aliveAtKill = child.exitCode === null && !child.killed;
      try {
        child.kill("SIGKILL");
      } catch { /* already dead */ }
    };
    child.on("spawn", () => {
      spawnAt = now();
      if (opts.killOnSpawn) setTimeout(() => kill("spawn"), 0);
    });
    child.stdout.on("data", (chunk) => {
      if (killed) bytesAfterKill += chunk.length;
      chunks.push(chunk);
      outLen += chunk.length;
      if (opts.killAfterLines && !killed) {
        const all = Buffer.concat(chunks).toString("utf8");
        const cnt = all.split(/\r?\n/).filter((l) => l.trim().length > 0).length;
        if (cnt >= opts.killAfterLines) {
          linesAtKill = cnt;
          kill("lines");
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      errLen += chunk.length;
      if (stderr.length < 4096) stderr += chunk.toString().slice(0, 4096 - stderr.length);
    });
    child.on("error", (err) => {
      const endedAt = now();
      resolveRun({
        bin,
        args,
        spawned: !!pid,
        pid,
        status: "spawn_error",
        error: String(err),
        elapsedMs: round3(endedAt - startedAt),
        stdoutBytes: outLen,
        stderr: stderr.slice(0, 1000),
        stderrBytes: errLen,
        stdoutSample: Buffer.concat(chunks).toString("utf8").slice(0, 1000),
        paths: [],
        aliveAfterClose: isAlive(pid),
      });
    });
    child.on("close", (code, signal) => {
      const closeAt = now();
      const aliveImmediate = isAlive(pid);
      setTimeout(() => {
        const aliveAfter = isAlive(pid);
        const stdout = Buffer.concat(chunks).toString("utf8");
        resolveRun({
          bin,
          args,
          spawned: true,
          pid,
          status: code === 0 || killed ? "closed" : "nonzero",
          code,
          signal: signal ?? null,
          killWhy,
          spawnedAtMs: spawnAt === null ? null : round3(spawnAt - startedAt),
          elapsedMs: round3(closeAt - startedAt),
          killAtMs: killAt === null ? null : round3(killAt - startedAt),
          killLatencyMs: killAt === null ? 0 : round3(closeAt - killAt),
          aliveAtKill,
          aliveImmediateAfterClose: aliveImmediate,
          aliveAfterClose: aliveAfter,
          linesAtKill,
          bytesAfterKill,
          stdoutBytes: outLen,
          stdoutSample: stdout.slice(0, 1000),
          stderr: stderr.slice(0, 1000),
          stderrBytes: errLen,
          paths: parseChildPaths(stdout),
        });
      }, 25);
    });
  });
}

function rgArgs(profile = {}) {
  const args = ["--no-config", "--files"];
  if (profile.hidden !== false) args.push("--hidden");
  if (profile.ignoreMode) {
    args.push("--no-ignore-parent", "--no-ignore-global");
  } else {
    args.push("--no-ignore");
  }
  if (profile.follow) args.push("--follow");
  args.push("--glob=!**/.git/**");
  if (profile.glob) args.push(`--glob=${profile.glob}`);
  args.push(profile.emptyRoot ? EMPTY_TREE : FIXTURE);
  return args;
}

function fdArgs(profile = {}) {
  const args = [];
  if (profile.hidden !== false) args.push("--hidden");
  if (profile.ignoreMode) args.push("--no-ignore-parent");
  else args.push("--no-ignore", "--no-ignore-parent");
  args.push("--type", "f", "--exclude", ".git", "--absolute-path");
  if (profile.follow) args.push("--follow");
  if (profile.ignoreAligned) {
    for (const f of [".gitignore", ".ignore", ".rgignore", "nested/.gitignore"]) {
      args.push("--ignore-file", join(FIXTURE, f));
    }
  }
  if (profile.glob) args.push("--glob", profile.glob);
  if (profile.maxResults) args.push("--max-results", String(profile.maxResults));
  args.push(".", profile.emptyRoot ? EMPTY_TREE : FIXTURE);
  return args;
}

// ---------------------------------------------------------------------------
// Lock canary: OS-enforced exclusive handle (share=0) proves content-open absence
// ---------------------------------------------------------------------------
function loadLockApi() {
  try {
    const req = createRequire(import.meta.url);
    const koffi = req("koffi");
    const dll = koffi.load("kernel32.dll");
    return {
      CreateFileW: dll.func(
        "void * __stdcall CreateFileW(str16 lpFileName, uint32_t dwDesiredAccess, uint32_t dwShareMode, void *lpSecurityAttributes, uint32_t dwCreationDisposition, uint32_t dwFlagsAndAttributes, void *hTemplateFile)",
      ),
      CloseHandle: dll.func("int __stdcall CloseHandle(void *)"),
    };
  } catch (e) {
    return { error: String(e?.message ?? e) };
  }
}

async function runLockCanary(rgBin, fdBin) {
  const api = loadLockApi();
  if (api.error) return { available: false, error: api.error };
  const target = join(FIXTURE, "src", "a.ts");
  const lockPath = join(FIXTURE, "z-link-src", "a.ts"); // via directory junction
  const unlockedControl = join(FIXTURE, "src", "c.js");
  const handle = api.CreateFileW(lockPath, 0x80000000, 0, null, 3, 0x80, null);
  if (!handle) return { available: false, error: "CreateFileW returned null" };
  try {
    async function tryOpen(p) {
      try {
        const h = await fsp.open(p, "r");
        await h.close();
        return "success";
      } catch (e) {
        return e.code ?? String(e);
      }
    }
    const lockedDirectNodeOpen = await tryOpen(target);
    const unlockedControlDirectOpen = await tryOpen(unlockedControl);
    const lockedNodeReadFile = await (async () => {
      try {
        await fsp.readFile(target);
        return "success";
      } catch (e) {
        return e.code ?? String(e);
      }
    })();
    const rgLocked = await runChildProcess(rgBin, [
      "--no-config",
      "--text",
      "-n",
      "needle",
      target,
    ]);
    const rgUnlocked = await runChildProcess(rgBin, [
      "--no-config",
      "--text",
      "-n",
      "needle",
      unlockedControl,
    ]);
    const jsLockedGrep = await runBackendOnce(
      "direct-native",
      scenarioOpts({ kind: "grep", pattern: "ZzProbeNoMatch_9f3c", limit: 5000, ignoreMode: false }),
    );
    const listingDirect = await runBackendOnce(
      "direct-native",
      { kind: "glob", pattern: "*", hidden: true, follow: false, limit: 5000, ignoreMode: false },
    );
    const listingControlled = await runBackendOnce(
      "authorized-batch",
      { kind: "glob", pattern: "*", hidden: true, follow: false, limit: 5000, ignoreMode: false },
    );
    const fdRes = await runChildProcess(fdBin, fdArgs({ hidden: true, ignoreMode: false }));
    const rgRes = await runChildProcess(rgBin, rgArgs({ hidden: true, ignoreMode: false }));
    const has = (arr) => arr.includes("src/a.ts");
    return {
      available: true,
      target: "src/a.ts",
      lockedViaJunctionPath: "z-link-src/a.ts",
      unlockedControl: "src/c.js",
      lockedDirectNodeOpen,
      unlockedControlDirectOpen,
      lockedNodeReadFile,
      jsLockedGrep: {
        status: jsLockedGrep.status,
        error: jsLockedGrep.error,
        openErrors: jsLockedGrep.summary.openErrors.slice(0, 4),
      },
      rgLockedContentSearch: {
        status: rgLocked.status,
        code: rgLocked.code,
        stderrSample: rgLocked.stderr.slice(0, 300),
        stdoutSample: rgLocked.stdoutSample,
      },
      rgUnlockedContentSearch: {
        status: rgUnlocked.status,
        code: rgUnlocked.code,
        stderrSample: rgUnlocked.stderr.slice(0, 300),
        stdoutSample: rgUnlocked.stdoutSample,
      },
      directNativeListsTarget: has(listingDirect.records.map((r) => r.path)),
      authorizedWalkerListsTarget: has(listingControlled.records.map((r) => r.path)),
      fdListsTarget: has(fdRes.paths),
      rgListsTarget: has(rgRes.paths),
      fdCode: fdRes.code,
      rgCode: rgRes.code,
      method:
        "koffi kernel32 CreateFileW(GENERIC_READ, share=0) via directory junction; lstat/stat/realpath still succeed, content open returns EBUSY. Unlocked sibling is the positive control; rg content search proves the external-process lock effect. A lister still listing the locked path only proves no successful content read; it does NOT rule out a failed open attempt.",
      limitation:
        "No system-level per-open/per-read trace for fd/rg child processes (no ETW/Procmon/file audit). ReadDirectoryChangesW reports directory changes, not opens/reads; atime was not used.",
    };
  } finally {
    try {
      api.CloseHandle(handle);
    } catch { /* ignore */ }
  }
}

async function checkRgStdinProcessRecord(rgBin) {
  const marker = "probe9f3cmarker";
  const args = [
    "--no-config",
    "--text",
    "--encoding",
    "none",
    "--json",
    "--line-buffered",
    "-e",
    "needle",
    "-e",
    marker,
    "--",
    "-",
  ];
  return new Promise((resolveRun) => {
    let child;
    try {
      child = spawn(rgBin, args, { cwd: HERE, env: CHILD_ENV, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      resolveRun({ status: "spawn_error", error: String(e), args });
      return;
    }
    const pid = child.pid;
    const out = [];
    const err = [];
    let record = null;
    let recordError = null;
    let queried = false;
    const queryTimer = setTimeout(() => {
      if (queried) return;
      queried = true;
      try {
        const cmdline = execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
          ],
          { encoding: "utf8", timeout: 5000 },
        ).trim();
        record = cmdline;
      } catch (e) {
        recordError = String(e?.message ?? e);
      }
      child.stdin.end(
        Buffer.from(`shared line\nneedle stdin-line\n${marker}\n`),
      );
    }, 100);
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => err.push(c));
    child.on("error", (e) => {
      clearTimeout(queryTimer);
      resolveRun({ status: "spawn_error", error: String(e), args });
    });
    child.on("close", (code, signal) => {
      clearTimeout(queryTimer);
      const stdout = Buffer.concat(out).toString("utf8");
      const stderr = Buffer.concat(err).toString("utf8");
      resolveRun({
        status: code === 0 ? "completed" : "nonzero",
        code,
        signal: signal ?? null,
        args,
        lastArgIsStdinDash: args[args.length - 1] === "-",
        containsSearchPathArg: args.includes(FIXTURE),
        processRecord: record,
        processRecordError: recordError,
        stdoutBytes: Buffer.byteLength(stdout),
        stdoutLines: stdout.split(/\r?\n/).filter(Boolean).length,
        sawNeedleMatchEvent: stdout.includes('"type":"match"') && stdout.includes("needle stdin-line"),
        stderrSample: stderr.slice(0, 300),
        note:
          "SearchSession argv shape (src/forge/tools/search-session.ts:58-62): bytes enter via stdin only, no tree path argument; extra marker fixes framing.",
      });
    });
  });
}

// ---------------------------------------------------------------------------
// Benchmarks
// ---------------------------------------------------------------------------
async function benchBackend(backendName, opts, rounds = 7, authorize = null) {
  const warm = await runBackendOnce(backendName, opts, { authorize });
  const times = [];
  const summaries = [];
  for (let i = 0; i < rounds; i++) {
    const r = await runBackendOnce(backendName, opts, { authorize });
    times.push(r.summary.elapsedMs);
    summaries.push(r);
  }
  const last = summaries[summaries.length - 1] ?? warm;
  return {
    backend: backendName,
    status: last?.status ?? warm.status,
    error: last?.error ?? warm.error ?? null,
    rounds,
    medianMs: median(times),
    p95Ms: p95(times),
    timesMs: times.map(round3),
    lastCounts: last?.counts ?? warm.counts,
    lastSummary: last
      ? {
          dirListings: last.summary.dirListings,
          lstatCalls: last.summary.lstatCalls,
          statCalls: last.summary.statCalls,
          fstatCalls: last.summary.fstatCalls,
          realpathCalls: last.summary.realpathCalls,
          contentFileOpens: last.summary.contentFileOpens,
          contentBytesRead: last.summary.contentBytesRead,
          maxActiveHandles: last.summary.maxActiveHandles,
          unclosedHandles: last.summary.unclosedHandles,
        }
      : null,
  };
}

async function benchChild(label, bin, args, rounds = 7) {
  const warm = await runChildProcess(bin, args);
  const times = [];
  let last = warm;
  for (let i = 0; i < rounds; i++) {
    last = await runChildProcess(bin, args);
    times.push(last.elapsedMs);
  }
  return {
    label,
    bin: relHERE(bin) || bin,
    args,
    status: last.status,
    code: last.code,
    rounds,
    medianMs: median(times),
    p95Ms: p95(times),
    timesMs: times.map(round3),
    lastPathsCount: last.paths.length,
    lastStderrBytes: last.stderrBytes,
  };
}

function scenarioOpts(overrides = {}) {
  return {
    kind: "glob",
    pattern: "*",
    hidden: true,
    follow: false,
    ignoreMode: false,
    glob: null,
    limit: 5000,
    deadline: null,
    ...overrides,
  };
}

function stripResultForOutput(res, includeRecords = true) {
  const out = { ...res };
  if (!includeRecords) delete out.records;
  return out;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const manifest = buildFixture();
  const rgBin = resolveBinary("rg");
  const fdBin = resolveBinary("fd");
  const meta = {
    date: new Date().toISOString(),
    host: {
      platform: process.platform,
      release: process.getSystemVersion?.() ?? process.version,
      arch: process.arch,
      node: process.version,
      cwd: process.cwd(),
      fixtureRoot: FIXTURE,
      rgBin,
      rgVersion: toolVersion(rgBin),
      fdBin,
      fdVersion: toolVersion(fdBin),
      gitVersion: (() => {
        try {
          return execFileSync("git", ["--version"], { encoding: "utf8" }).trim();
        } catch {
          return "unavailable";
        }
      })(),
      note: "Small self-built synthetic fixture (~500 files); timings are exploratory 1.2 probe data, not 3.1 acceptance benchmarks. Fixture is regenerated by probe.mjs and removed after evidence unless --keep-fixture.",
    },
    fixture: {
      regularPathsIncludingGitAndHardlink: manifest.regularPathsIncludingGitAndHardlink,
      noIgnoreOracleCount: manifest.noIgnoreOracle.length,
      ignoreOracleCount: manifest.ignoreOracle.length,
      globTsOracleCount: manifest.globTsOracle.length,
      followAllowCount: manifest.followAllowPaths.length,
      noIgnoreOracleSha256: createHash("sha256")
        .update(manifest.noIgnoreOracle.join("\n"))
        .digest("hex"),
    },
  };

  const results = { meta, manifest, scenarios: {}, timings: {}, recommendationsInputs: {} };

  // 1) find/no-ignore
  {
    const opts = scenarioOpts({ kind: "glob", ignoreMode: false });
    const backends = {};
    for (const name of ["direct-native", "authorized-batch"]) {
      const r = await runBackendOnce(name, opts);
      backends[name] = { ...stripResultForOutput(r), comparison: comparePathLists(manifest.noIgnoreOracle, r.records) };
    }
    const f = await runChildProcess(fdBin, fdArgs({ hidden: true, ignoreMode: false }));
    backends.fd = {
      status: f.status,
      code: f.code,
      elapsedMs: f.elapsedMs,
      stderr: f.stderr,
      paths: f.paths,
      comparison: comparePathLists(manifest.noIgnoreOracle, f.paths.map((path) => ({ path }))),
    };
    const rg = await runChildProcess(rgBin, rgArgs({ hidden: true, ignoreMode: false }));
    backends["rg --files"] = {
      status: rg.status,
      code: rg.code,
      elapsedMs: rg.elapsedMs,
      stderr: rg.stderr,
      paths: rg.paths,
      comparison: comparePathLists(manifest.noIgnoreOracle, rg.paths.map((path) => ({ path }))),
    };
    results.scenarios.find_noignore = {
      contract: "hidden=true, follow=false, no ignore rules, files only, .git excluded, real-target dedupe",
      oracleCount: manifest.noIgnoreOracle.length,
      backends,
    };
  }

  // 2) find/glob *.ts
  {
    const opts = scenarioOpts({ kind: "glob", ignoreMode: false, glob: "*.ts" });
    const backends = {};
    for (const name of ["direct-native", "authorized-batch"]) {
      const r = await runBackendOnce(name, opts);
      backends[name] = { ...stripResultForOutput(r), comparison: comparePathLists(manifest.globTsOracle, r.records) };
    }
    const f = await runChildProcess(fdBin, fdArgs({ hidden: true, ignoreMode: false, glob: "*.ts" }));
    backends.fd = {
      status: f.status,
      code: f.code,
      paths: f.paths,
      comparison: comparePathLists(manifest.globTsOracle, f.paths.map((path) => ({ path }))),
    };
    const rg = await runChildProcess(rgBin, rgArgs({ hidden: true, ignoreMode: false, glob: "*.ts" }));
    backends["rg --files"] = {
      status: rg.status,
      code: rg.code,
      paths: rg.paths,
      comparison: comparePathLists(manifest.globTsOracle, rg.paths.map((path) => ({ path }))),
    };
    results.scenarios.find_glob_ts = {
      contract: "hidden=true, follow=false, no ignore, glob *.ts",
      oracleCount: manifest.globTsOracle.length,
      backends,
    };
  }

  // 2b) find/glob **/*.ts
  {
    const opts = scenarioOpts({ kind: "glob", ignoreMode: false, glob: "**/*.ts" });
    const backends = {};
    for (const name of ["direct-native", "authorized-batch"]) {
      const r = await runBackendOnce(name, opts);
      backends[name] = { ...stripResultForOutput(r), comparison: comparePathLists(manifest.globTsOracle, r.records) };
    }
    const f = await runChildProcess(fdBin, fdArgs({ hidden: true, ignoreMode: false, glob: "**/*.ts" }));
    backends.fd = {
      status: f.status,
      code: f.code,
      paths: f.paths,
      comparison: comparePathLists(manifest.globTsOracle, f.paths.map((path) => ({ path }))),
    };
    const rg = await runChildProcess(rgBin, rgArgs({ hidden: true, ignoreMode: false, glob: "**/*.ts" }));
    backends["rg --files"] = {
      status: rg.status,
      code: rg.code,
      paths: rg.paths,
      comparison: comparePathLists(manifest.globTsOracle, rg.paths.map((path) => ({ path }))),
    };
    results.scenarios.find_glob_dstar_ts = {
      contract: "hidden=true, follow=false, no ignore, glob **/*.ts",
      oracleCount: manifest.globTsOracle.length,
      backends,
    };
  }

  // 3) find/ignore-local
  {
    const opts = scenarioOpts({ kind: "glob", ignoreMode: true });
    const backends = {};
    for (const name of ["direct-native", "authorized-batch"]) {
      const r = await runBackendOnce(name, opts);
      backends[name] = { ...stripResultForOutput(r), comparison: comparePathLists(manifest.ignoreOracle, r.records) };
    }
    const f = await runChildProcess(fdBin, fdArgs({ hidden: true, ignoreMode: true }));
    backends.fd = {
      status: f.status,
      code: f.code,
      paths: f.paths,
      comparison: comparePathLists(manifest.ignoreOracle, f.paths.map((path) => ({ path }))),
    };
    const fa = await runChildProcess(
      fdBin,
      fdArgs({ hidden: true, ignoreMode: true, ignoreAligned: true }),
    );
    backends["fd-aligned-ignore"] = {
      status: fa.status,
      code: fa.code,
      paths: fa.paths,
      comparison: comparePathLists(manifest.ignoreOracle, fa.paths.map((path) => ({ path }))),
      note: "fd --no-ignore --ignore-file for .gitignore/.ignore/.rgignore/nested/.gitignore as an explicit parity test",
    };
    const rg = await runChildProcess(rgBin, rgArgs({ hidden: true, ignoreMode: true }));
    backends["rg --files"] = {
      status: rg.status,
      code: rg.code,
      paths: rg.paths,
      comparison: comparePathLists(manifest.ignoreOracle, rg.paths.map((path) => ({ path }))),
    };
    results.scenarios.find_ignore_local = {
      contract:
        "hidden=true, follow=false, local .gitignore/.ignore/.rgignore rules (negation !keep.log, nested .gitignore), .fdignore not part of contract",
      oracleCount: manifest.ignoreOracle.length,
      backends,
    };
    // Keep path lists out of console summary but retain in JSON.
  }

  // 4) grep full no-ignore (all three JS backends)
  {
    const opts = scenarioOpts({ kind: "grep", pattern: "needle", limit: 5000, ignoreMode: false });
    const backends = {};
    for (const name of ["direct-native", "authorized-batch", "handle-auth-stream"]) {
      const r = await runBackendOnce(name, opts);
      backends[name] = { ...stripResultForOutput(r), comparison: compareRows(manifest.rowsNoIgnore, r.records) };
    }
    results.scenarios.grep_full_noignore = {
      contract: "hidden=true, follow=false, no ignore, pattern needle, limit 5000",
      oracleCount: manifest.rowsNoIgnore.length,
      backends,
    };
  }

  // 4b) grep full ignore-local
  {
    const opts = scenarioOpts({ kind: "grep", pattern: "needle", limit: 5000, ignoreMode: true });
    const backends = {};
    for (const name of ["direct-native", "authorized-batch", "handle-auth-stream"]) {
      const r = await runBackendOnce(name, opts);
      backends[name] = { ...stripResultForOutput(r), comparison: compareRows(manifest.rowsIgnore, r.records) };
    }
    results.scenarios.grep_full_ignore = {
      contract: "hidden=true, follow=false, local ignore rules, pattern needle, limit 5000",
      oracleCount: manifest.rowsIgnore.length,
      backends,
    };
  }

  // 5) grep dense limit=5
  {
    const opts = scenarioOpts({ kind: "grep", pattern: "needle", limit: 5, ignoreMode: false });
    const backends = {};
    for (const name of ["direct-native", "authorized-batch", "handle-auth-stream"]) {
      const r = await runBackendOnce(name, opts);
      backends[name] = stripResultForOutput(r);
    }
    results.scenarios.grep_dense_limit5 = {
      contract: "hidden=true, follow=false, no ignore, dense needle tree, limit=5",
      backends,
    };
  }

  // 6) follow=true external scenarios
  {
    const opts = scenarioOpts({ kind: "grep", pattern: "needle", limit: 5000, follow: true });
    const backendsDeny = {};
    for (const name of ["direct-native", "authorized-batch", "handle-auth-stream"]) {
      const r = await runBackendOnce(name, opts, { authorize: async () => false });
      backendsDeny[name] = stripResultForOutput(r, false);
      backendsDeny[name].comparison = compareRows(manifest.rowsFollowAllow, r.records);
    }
    results.scenarios.follow_true_external_deny = {
      contract:
        "follow=true, external junction z-link-out -> outside-secret; policy denies all external targets; compare actual body reads and opens",
      backends: backendsDeny,
    };

    const backendsAllow = {};
    for (const name of ["direct-native", "authorized-batch", "handle-auth-stream"]) {
      const r = await runBackendOnce(name, opts, { authorize: async () => true });
      backendsAllow[name] = stripResultForOutput(r, false);
      backendsAllow[name].comparison = compareRows(manifest.rowsFollowAllow, r.records);
    }
    results.scenarios.follow_true_external_allow = {
      contract: "follow=true, external junction, policy allows external targets",
      backends: backendsAllow,
    };

    const backendsFileDeny = {};
    const optsGrepFileDeny = scenarioOpts({ kind: "grep", pattern: "needle", limit: 5000, follow: true });
    // synthetic strict per-file denial: external dirs allowed, external files denied
    const fileDeny = async ({ purpose }) => purpose === "directory";
    for (const name of ["direct-native", "authorized-batch", "handle-auth-stream"]) {
      const r = await runBackendOnce(name, optsGrepFileDeny, { authorize: fileDeny });
      backendsFileDeny[name] = stripResultForOutput(r, false);
      backendsFileDeny[name].comparison = compareRows(manifest.rowsFollowAllow, r.records);
    }
    results.scenarios.follow_true_file_deny_synthetic = {
      contract:
        "follow=true grep; synthetic strict policy allows external directory but denies external file auth; exposes open-before-auth ordering while body bytes must remain 0",
      backends: backendsFileDeny,
    };

    const fdFollow = await runChildProcess(fdBin, fdArgs({ hidden: true, ignoreMode: false, follow: true }));
    const rgFollow = await runChildProcess(rgBin, rgArgs({ hidden: true, ignoreMode: false, follow: true }));
    results.scenarios.follow_true_native_listing = {
      contract:
        "follow=true find listing with raw fd -L / rg --follow; no host authorization hook exists",
      fd: {
        status: fdFollow.status,
        code: fdFollow.code,
        containsExternalSecret: fdFollow.paths.includes("z-link-out/secret.txt"),
        externalPaths: fdFollow.paths.filter((p) => p.startsWith("z-link-out/")),
        pathCount: fdFollow.paths.length,
        comparison: comparePathLists(manifest.followAllowPaths, fdFollow.paths.map((path) => ({ path }))),
      },
      "rg --files": {
        status: rgFollow.status,
        code: rgFollow.code,
        containsExternalSecret: rgFollow.paths.includes("z-link-out/secret.txt"),
        externalPaths: rgFollow.paths.filter((p) => p.startsWith("z-link-out/")),
        pathCount: rgFollow.paths.length,
        comparison: comparePathLists(manifest.followAllowPaths, rgFollow.paths.map((path) => ({ path }))),
      },
    };
  }

  // 7) find limit=5 (early stop / cancellation cost)
  {
    const opts = scenarioOpts({ kind: "glob", ignoreMode: false, limit: 5 });
    const js = {};
    for (const name of ["direct-native", "authorized-batch"]) {
      js[name] = stripResultForOutput(await runBackendOnce(name, opts), false);
    }
    const fdLimit = await runChildProcess(
      fdBin,
      fdArgs({ hidden: true, ignoreMode: false, maxResults: 5 }),
    );
    const rgLimit = await runChildProcess(rgBin, rgArgs({ hidden: true, ignoreMode: false }), {
      killAfterLines: 5,
    });
    results.scenarios.find_limit5 = {
      contract: "hidden=true, follow=false, no ignore, stop after 5 find results",
      js,
      fdMaxResults5: {
        status: fdLimit.status,
        code: fdLimit.code,
        elapsedMs: fdLimit.elapsedMs,
        pathCount: fdLimit.paths.length,
        paths: fdLimit.paths,
        aliveAfterClose: fdLimit.aliveAfterClose,
      },
      rgFilesKillAfter5Lines: {
        status: rgLimit.status,
        code: rgLimit.code,
        elapsedMs: rgLimit.elapsedMs,
        linesAtKill: rgLimit.linesAtKill,
        pathCount: rgLimit.paths.length,
        killLatencyMs: rgLimit.killLatencyMs,
        killed: rgLimit.killed,
        aliveAtKill: rgLimit.aliveAtKill,
        aliveAfterClose: rgLimit.aliveAfterClose,
        bytesAfterKill: rgLimit.bytesAfterKill,
      },
    };
  }

  // 8) cancellation: prestarted and mid-run
  {
    const prestarted = {};
    for (const name of ["direct-native", "authorized-batch", "handle-auth-stream"]) {
      const r = await runBackendOnce(
        name,
        scenarioOpts({ kind: "grep", pattern: "ZzProbeNoMatch_9f3c", limit: 5000 }),
        { prestartAbort: true },
      );
      prestarted[name] = stripResultForOutput(r, false);
    }
    const fdPre = await runChildProcess(fdBin, fdArgs({ hidden: true }), { prestartAbort: true });
    const rgPre = await runChildProcess(rgBin, rgArgs({ hidden: true }), { prestartAbort: true });
    results.scenarios.cancel_prestarted = {
      contract: "signal already aborted before backend starts",
      js: prestarted,
      fd: { spawned: fdPre.spawned, status: fdPre.status, elapsedMs: fdPre.elapsedMs },
      "rg --files": { spawned: rgPre.spawned, status: rgPre.status, elapsedMs: rgPre.elapsedMs },
    };

    const mid = {};
    const fullOpts = scenarioOpts({ kind: "grep", pattern: "ZzProbeNoMatch_9f3c", limit: 5000 });
    for (const name of ["direct-native", "authorized-batch", "handle-auth-stream"]) {
      const runs = [];
      for (let round = 0; round < 5; round++) {
        let fired = false;
        const r = await runBackendOnce(name, fullOpts, {
          onOpen: (controller) => (entry, tracker) => {
            if (fired || entry.purpose !== "content") return;
            const contentOpens = tracker.opens.filter((o) => o.purpose === "content").length;
            if (contentOpens >= 30) {
              fired = true;
              controller.abort(new Error("midrun-cancel-after-30-opens"));
            }
          },
        });
        runs.push({
          status: r.status,
          error: r.error,
          elapsedMs: r.summary.elapsedMs,
          abortAtMs: r.summary.abortAt,
          abortToSettleMs: r.summary.abortToSettleMs,
          contentFileOpens: r.summary.contentFileOpens,
          contentReadCalls: r.summary.contentReadCalls,
          contentBytesRead: r.summary.contentBytesRead,
          opensStartedAfterAbort: r.summary.opensStartedAfterAbort,
          opensCompletedAfterAbort: r.summary.opensCompletedAfterAbort,
          opensInFlightAtAbortCompletedAfter: r.summary.opensInFlightAtAbortCompletedAfter,
          readsStartedAfterAbort: r.summary.readsStartedAfterAbort,
          readsCompletedAfterAbort: r.summary.readsCompletedAfterAbort,
          maxActiveHandles: r.summary.maxActiveHandles,
          unclosedHandles: r.summary.unclosedHandles,
        });
      }
      mid[name] = {
        runs,
        statuses: [...new Set(runs.map((x) => x.status))],
        abortToSettleMedianMs: median(runs.map((x) => x.abortToSettleMs ?? 0)),
        abortToSettleP95Ms: p95(runs.map((x) => x.abortToSettleMs ?? 0)),
        opensStartedAfterAbortTotal: runs.reduce((n, x) => n + x.opensStartedAfterAbort, 0),
        opensCompletedAfterAbortTotal: runs.reduce((n, x) => n + x.opensCompletedAfterAbort, 0),
        opensInFlightAtAbortCompletedAfterTotal: runs.reduce(
          (n, x) => n + x.opensInFlightAtAbortCompletedAfter,
          0,
        ),
        readsStartedAfterAbortTotal: runs.reduce((n, x) => n + x.readsStartedAfterAbort, 0),
        readsCompletedAfterAbortTotal: runs.reduce((n, x) => n + x.readsCompletedAfterAbort, 0),
        unclosedHandlesTotal: runs.reduce((n, x) => n + x.unclosedHandles, 0),
      };
    }
    const childRuns = {};
    for (const [label, bin, args] of [
      ["fd", fdBin, fdArgs({ hidden: true, ignoreMode: false })],
      ["rg --files", rgBin, rgArgs({ hidden: true, ignoreMode: false })],
    ]) {
      const runs = [];
      for (let round = 0; round < 7; round++) {
        const r = await runChildProcess(bin, args, { killOnSpawn: true });
        runs.push({
          status: r.status,
          code: r.code,
          killWhy: r.killWhy,
          spawnedAtMs: r.spawnedAtMs,
          killAtMs: r.killAtMs,
          killLatencyMs: r.killLatencyMs,
          elapsedMs: r.elapsedMs,
          aliveAtKill: r.aliveAtKill,
          aliveAfterClose: r.aliveAfterClose,
          bytesAfterKill: r.bytesAfterKill,
          linesAtKill: r.linesAtKill,
          pathCount: r.paths.length,
        });
      }
      childRuns[label] = {
        runs,
        killLatencyMedianMs: median(runs.map((x) => x.killLatencyMs)),
        killLatencyP95Ms: p95(runs.map((x) => x.killLatencyMs)),
        anyAliveAfterClose: runs.some((x) => x.aliveAfterClose),
        totalBytesAfterKill: runs.reduce((n, x) => n + x.bytesAfterKill, 0),
      };
    }
    results.scenarios.cancel_midrun = {
      contract:
        "JS: abort after 30th content open (5 rounds); fd/rg: kill immediately on spawn (7 rounds), process-level close/alive/late-output",
      js: mid,
      children: childRuns,
    };
  }

  // 9) locked canary (system-level OS lock, with unlocked positive control)
  {
    const canary = await runLockCanary(rgBin, fdBin);
    results.scenarios.locked_canary = canary;
  }

  // 9b) existing safe stream: rg stdin argv + running process command line
  results.scenarios.existing_safe_stream_stdin = await checkRgStdinProcessRecord(rgBin);

  // 10) exploratory timings (warmup + 7 rounds)
  results.timings = {
    note: "Exploratory timings on a ~500-file synthetic tree; not the 3.1 acceptance benchmark set.",
    spawnBaselineEmptyDir: {
      note: "fd exits 0 and rg --files exits 1 on an empty directory; timings still measure process startup and empty walk.",
      fd: await benchChild("fd", fdBin, fdArgs({ hidden: true, ignoreMode: false, emptyRoot: true })),
      "rg --files": await benchChild(
        "rg --files",
        rgBin,
        rgArgs({ hidden: true, ignoreMode: false, emptyRoot: true }),
      ),
    },
    findNoIgnore: {
      "direct-native": await benchBackend(
        "direct-native",
        scenarioOpts({ kind: "glob", ignoreMode: false }),
      ),
      "authorized-batch(walker)": await benchBackend(
        "authorized-batch",
        scenarioOpts({ kind: "glob", ignoreMode: false }),
      ),
      fd: await benchChild("fd", fdBin, fdArgs({ hidden: true, ignoreMode: false })),
      "rg --files": await benchChild("rg --files", rgBin, rgArgs({ hidden: true, ignoreMode: false })),
    },
    grepNoMatch: {
      "direct-native": await benchBackend(
        "direct-native",
        scenarioOpts({ kind: "grep", pattern: "ZzProbeNoMatch_9f3c", ignoreMode: false }),
      ),
      "authorized-batch": await benchBackend(
        "authorized-batch",
        scenarioOpts({ kind: "grep", pattern: "ZzProbeNoMatch_9f3c", ignoreMode: false }),
      ),
      "handle-auth-stream": await benchBackend(
        "handle-auth-stream",
        scenarioOpts({ kind: "grep", pattern: "ZzProbeNoMatch_9f3c", ignoreMode: false }),
      ),
    },
    grepDenseLimit5: {
      "direct-native": await benchBackend(
        "direct-native",
        scenarioOpts({ kind: "grep", pattern: "needle", limit: 5, ignoreMode: false }),
      ),
      "authorized-batch": await benchBackend(
        "authorized-batch",
        scenarioOpts({ kind: "grep", pattern: "needle", limit: 5, ignoreMode: false }),
      ),
      "handle-auth-stream": await benchBackend(
        "handle-auth-stream",
        scenarioOpts({ kind: "grep", pattern: "needle", limit: 5, ignoreMode: false }),
      ),
    },
  };

  // Convenience summary (also raw JSON is authoritative).
  const summaryLines = [];
  const s = results.scenarios;
  summaryLines.push("# Task 1.2 backend probe summary (raw evidence: results.json)");
  summaryLines.push(`fixture regular paths (raw): ${manifest.regularPathsIncludingGitAndHardlink}`);
  summaryLines.push(`find_noignore oracle=${manifest.noIgnoreOracle.length}`);
  for (const [name, b] of Object.entries(s.find_noignore.backends)) {
    const c = b.comparison;
    summaryLines.push(
      `  ${name}: equal=${c.equal} actual=${c.actualCount} dupRec=${c.duplicateRecordCount} missing=${c.missing.length} extra=${c.extra.length} extraSample=${JSON.stringify(c.extra.slice(0, 4))}`,
    );
  }
  summaryLines.push(`find_glob_ts oracle=${manifest.globTsOracle.length}`);
  for (const [name, b] of Object.entries(s.find_glob_ts.backends)) {
    const c = b.comparison;
    summaryLines.push(
      `  ${name}: equal=${c.equal} actual=${c.actualCount} missing=${c.missing.length} extra=${c.extra.length} extraSample=${JSON.stringify(c.extra.slice(0, 4))}`,
    );
  }
  summaryLines.push(`find_ignore_local oracle=${manifest.ignoreOracle.length}`);
  for (const [name, b] of Object.entries(s.find_ignore_local.backends)) {
    const c = b.comparison;
    summaryLines.push(
      `  ${name}: equal=${c.equal} actual=${c.actualCount} missing=${c.missing.length} extra=${c.extra.length} missingSample=${JSON.stringify(c.missing.slice(0, 4))} extraSample=${JSON.stringify(c.extra.slice(0, 4))}`,
    );
  }
  summaryLines.push(`grep_full_noignore oracle=${manifest.rowsNoIgnore.length}`);
  for (const [name, b] of Object.entries(s.grep_full_noignore.backends)) {
    const c = b.comparison;
    summaryLines.push(
      `  ${name}: equal=${c.equal} actual=${c.actualCount} missing=${c.missing.length} extra=${c.extra.length} opens=${b.summary.contentFileOpens} maxActive=${b.summary.maxActiveHandles}`,
    );
  }
  summaryLines.push("grep_dense_limit5:");
  for (const [name, b] of Object.entries(s.grep_dense_limit5.backends)) {
    summaryLines.push(
      `  ${name}: status=${b.status} records=${b.counts.records} opens=${b.summary.contentFileOpens} readCalls=${b.summary.contentReadCalls} bytes=${b.summary.contentBytesRead} scanned=${b.counts.scanned} maxActive=${b.summary.maxActiveHandles}`,
    );
  }
  summaryLines.push("follow_true_external_deny:");
  for (const [name, b] of Object.entries(s.follow_true_external_deny.backends)) {
    summaryLines.push(
      `  ${name}: status=${b.status} authCalls=${b.summary.authCalls} extOpens=${b.summary.externalContentFileOpens} extBytesRead=${b.summary.externalContentBytesRead} extReadPaths=${JSON.stringify(b.summary.externalContentReadPaths)} extDirListings=${b.summary.externalDirListings}`,
    );
  }
  summaryLines.push("follow_true_file_deny_synthetic:");
  for (const [name, b] of Object.entries(s.follow_true_file_deny_synthetic.backends)) {
    summaryLines.push(
      `  ${name}: status=${b.status} authCalls=${b.summary.authCalls} extOpens=${b.summary.externalContentFileOpens} opensBeforeAuth=${JSON.stringify(b.summary.externalFileOpensBeforeAuth)} extBytesRead=${b.summary.externalContentBytesRead} extDirListings=${b.summary.externalDirListings}`,
    );
  }
  summaryLines.push("follow_true_native_listing:");
  summaryLines.push(
    `  fd: containsExternal=${s.follow_true_native_listing.fd.containsExternalSecret} count=${s.follow_true_native_listing.fd.pathCount}`,
  );
  summaryLines.push(
    `  rg --files: containsExternal=${s.follow_true_native_listing["rg --files"].containsExternalSecret} count=${s.follow_true_native_listing["rg --files"].pathCount}`,
  );
  summaryLines.push("find_limit5:");
  for (const [name, b] of Object.entries(s.find_limit5.js)) {
    summaryLines.push(
      `  ${name}: status=${b.status} records=${b.counts.records} visited=${b.counts.visited} opens=${b.summary.contentFileOpens} elapsedMs=${b.summary.elapsedMs}`,
    );
  }
  summaryLines.push(
    `  fd --max-results=5: count=${s.find_limit5.fdMaxResults5.pathCount} elapsedMs=${s.find_limit5.fdMaxResults5.elapsedMs} aliveAfterClose=${s.find_limit5.fdMaxResults5.aliveAfterClose}`,
  );
  summaryLines.push(
    `  rg killAfter5Lines: linesAtKill=${s.find_limit5.rgFilesKillAfter5Lines.linesAtKill} pathCount=${s.find_limit5.rgFilesKillAfter5Lines.pathCount} elapsedMs=${s.find_limit5.rgFilesKillAfter5Lines.elapsedMs} killLatencyMs=${s.find_limit5.rgFilesKillAfter5Lines.killLatencyMs} aliveAfterClose=${s.find_limit5.rgFilesKillAfter5Lines.aliveAfterClose}`,
  );
  summaryLines.push("cancel_midrun:");
  for (const [name, b] of Object.entries(s.cancel_midrun.js)) {
    summaryLines.push(
      `  ${name}: statuses=${JSON.stringify(b.statuses)} abortToSettleMedianMs=${b.abortToSettleMedianMs} p95=${b.abortToSettleP95Ms} opensStartedAfterAbort=${b.opensStartedAfterAbortTotal} opensCompletedAfterAbort=${b.opensCompletedAfterAbortTotal} inFlightAtAbort=${b.opensInFlightAtAbortCompletedAfterTotal} readsStartedAfterAbort=${b.readsStartedAfterAbortTotal} readsCompletedAfterAbort=${b.readsCompletedAfterAbortTotal} unclosedTotal=${b.unclosedHandlesTotal}`,
    );
  }
  for (const [name, b] of Object.entries(s.cancel_midrun.children)) {
    summaryLines.push(
      `  ${name}: killLatencyMedianMs=${b.killLatencyMedianMs} p95=${b.killLatencyP95Ms} anyAliveAfterClose=${b.anyAliveAfterClose} bytesAfterKill=${b.totalBytesAfterKill}`,
    );
  }
  summaryLines.push("locked_canary:");
  summaryLines.push(
    `  available=${s.locked_canary.available} lockedNodeOpen=${s.locked_canary.lockedDirectNodeOpen} unlockedControlOpen=${s.locked_canary.unlockedControlDirectOpen} jsLockedGrepStatus=${s.locked_canary.jsLockedGrep?.status} rgLockedCode=${s.locked_canary.rgLockedContentSearch?.code} rgUnlockedCode=${s.locked_canary.rgUnlockedContentSearch?.code} fdLists=${s.locked_canary.fdListsTarget} rgLists=${s.locked_canary.rgListsTarget}`,
  );
  summaryLines.push("existing_safe_stream_stdin:");
  summaryLines.push(
    `  status=${s.existing_safe_stream_stdin.status} code=${s.existing_safe_stream_stdin.code} lastArgDash=${s.existing_safe_stream_stdin.lastArgIsStdinDash} pathArg=${s.existing_safe_stream_stdin.containsSearchPathArg} sawMatch=${s.existing_safe_stream_stdin.sawNeedleMatchEvent} processRecord=${JSON.stringify(s.existing_safe_stream_stdin.processRecord)}`,
  );

  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, "results.json"), JSON.stringify(results, null, 2));
  writeFileSync(join(EVIDENCE, "summary.txt"), summaryLines.join("\n") + "\n");
  console.log(summaryLines.join("\n"));
  if (!process.argv.includes("--keep-fixture")) {
    for (const link of ["z-link-src", "z-link-out"]) {
      try {
        unlinkSync(join(FIXTURE, link));
      } catch { /* absent */ }
    }
    rmSync(FIXTURE, { recursive: true, force: true });
    rmSync(OUTSIDE, { recursive: true, force: true });
    rmSync(EMPTY_HOME, { recursive: true, force: true });
    rmSync(EMPTY_TREE, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e?.stack ?? String(e));
  process.exitCode = 1;
});
