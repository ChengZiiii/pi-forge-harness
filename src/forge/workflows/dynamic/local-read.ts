import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { join, relative as rel } from "node:path";
import { need, type Bindings, type LocalStep, type Step } from "./data.js";
import { transform } from "./local.js";

const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function locate(root: string, path: string) {
  let current = root;
  for (const part of path.split("/")) {
    need(part && !/[\\:\x00-\x1f]|[. ]$/.test(part), "local.path");
    current = join(current, part);
    need(!lstatSync(current).isSymbolicLink(), "local.link");
  }
  need(rel(root, realpathSync.native(current)) === rel(root, current), "local.path");
  return current;
}
function file(root: string, path: string, bytes: number) {
  const name = locate(root, path), before = lstatSync(name, { bigint: true });
  need(before.isFile() && before.nlink === 1n, "local.file");
  const fd = openSync(name, "r");
  try {
    const now = fstatSync(fd, { bigint: true });
    need(before.dev === now.dev && before.ino === now.ino && before.size === now.size && before.mtimeNs === now.mtimeNs, "local.file changed");
    const buffer = Buffer.alloc(Math.min(Number(now.size), bytes) + (now.size > BigInt(bytes) ? 1 : 0));
    const n = readSync(fd, buffer, 0, buffer.length, 0);
    const after = fstatSync(fd, { bigint: true });
    need(now.size === after.size && now.mtimeNs === after.mtimeNs && now.ino === after.ino, "local.file changed");
    return { text: buffer.subarray(0, Math.min(n, bytes)).toString("utf8"), truncated: n > bytes };
  } finally { closeSync(fd); }
}
function paths(root: string, ranges: string[]) {
  const found: string[] = []; let visited = 0;
  function walk(path: string) {
    need(++visited <= 4096, "local.scan", "directory limit");
    const name = locate(root, path), stat = lstatSync(name);
    if (stat.isDirectory()) {
      const dir = opendirSync(name);
      try {
        for (let entry; (entry = dir.readSync());) walk(`${path}/${entry.name}`);
      } finally { dir.closeSync(); }
    }
    else if (stat.isFile()) found.push(path);
  }
  for (const path of ranges) walk(path);
  return [...new Set(found)].sort(order);
}
function bounded(items: string[], max: number, extra = false) {
  const sorted = [...new Set(items)].sort(order);
  return { items: sorted.slice(0, max), truncated: extra || sorted.length > max };
}
export function evaluateLocal(project: string, b: Bindings, s: LocalStep, args: Record<string, unknown>) {
  if (!("module" in s)) return transform(s, args);
  const root = realpathSync.native(project), ranges = b.modules[s.module];
  need(ranges?.length, "local.module");
  if (s.op === "local.read") {
    const result = file(root, s.path, s.bytes), lines = result.text.split("\n");
    return { text: lines.slice(0, s.lines).join("\n"), truncated: result.truncated || lines.length > s.lines };
  }
  if (s.op === "local.glob") return bounded(paths(root, ranges).filter(p => p.includes(s.pattern)), s.max);
  if (s.op === "local.grep") {
    const items: { path: string; line: number; snippet: string }[] = []; let truncated = false, files = 0;
    for (const path of paths(root, ranges)) {
      if (++files > 128 || items.length === s.max) { truncated = true; break; }
      const content = file(root, path, 8192); truncated ||= content.truncated;
      content.text.split("\n").forEach((line, index) => {
        if (line.includes(s.pattern)) {
          if (items.length < s.max) items.push({ path, line: index + 1, snippet: line.slice(0, 192) });
          else truncated = true;
          if (line.length > 192) truncated = true;
        }
      });
    }
    return { items, truncated };
  }
  // Never inherit repository routing, injected config, pager or external diff commands.
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", LC_ALL: "C" };
  const git = (argv: string[]) => spawnSync("git", ["--no-optional-locks", "--no-pager", "-c", "core.fsmonitor=false",
    "-c", "core.untrackedCache=false", "-c", "core.hooksPath=", ...argv],
    { cwd: root, env, encoding: "utf8", maxBuffer: 65536, timeout: 5000, windowsHide: true });
  const top = git(["rev-parse", "--show-toplevel"]);
  need(top.status === 0 && realpathSync.native(top.stdout.trimEnd()) === root, "local.git.root");
  if (s.op !== "git.log") {
    const filters = git(["config", "--get-regexp", "^filter[.].*[.](clean|process)$"]);
    need(filters.status === 1, "local.git.filter", "external clean filters not allowed in read-only queries");
  }
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all", "-z"];
  const command = s.op === "git.status" ? ["status", "--porcelain=v1", "-z", "--no-renames", "--ignore-submodules=all", "--untracked-files=all"] :
    s.op === "git.diff" ? [...diff, "--numstat"] : s.op === "git.changedFiles" ? [...diff, "--name-only"] :
    ["log", "--no-show-signature", "--format=%h %s", "-n33"];
  // Only literal pathspecs from the trusted module table, never candidate text or results.
  const result = git([...command, "--", ...ranges.map(p => `:(literal)${p}`)]);
  const overflow = (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS";
  need(overflow || (!result.error && result.status === 0), "local.git", "fixed query failed");
  const rows = result.stdout.split(s.op === "git.log" ? "\n" : "\0");
  if (overflow) rows.pop();
  const complete = rows.filter(Boolean);
  const out = s.op === "git.log" ? { items: complete.slice(0, s.max), truncated: overflow || complete.length > s.max } : bounded(complete, s.max, overflow);
  while (Buffer.byteLength(JSON.stringify(out.items)) > 8192) { out.items.pop(); out.truncated = true; }
  return out;
}

/** Structural preflight only; never enumerate, run Git, or open files during preview. */
export function preflightLocal(root: string, bindings: Bindings, steps: Step[]) {
  for (const step of steps) {
    if ("module" in step) {
      try {
        if (step.op === "local.read") need(lstatSync(locate(root, step.path)).isFile(), "file");
        else if (step.op === "local.glob" || step.op === "local.grep") {
          for (const path of bindings.modules[step.module]) locate(root, path);
        } else locate(root, ".git");
      } catch { throw new Error(`${step.id}.module: invalid path, link or project root`); }
    }
    if (step.op === "if") { preflightLocal(root, bindings, step.then); preflightLocal(root, bindings, step.else); }
    if (step.op === "parallel") for (const branch of Object.values(step.branches)) preflightLocal(root, bindings, branch);
    if ("body" in step) preflightLocal(root, bindings, step.body);
  }
}

export function hasReads(steps: Step[]): boolean {
  return steps.some(step => "module" in step || (step.op === "if" && (hasReads(step.then) || hasReads(step.else))) ||
    (step.op === "parallel" && Object.values(step.branches).some(hasReads)) || ("body" in step && hasReads(step.body)));
}
