import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ArtifactError } from "./artifact-error.js";
import { runFixedEntry } from "../../tools/run-check.js";
import { freeze, need, type Bindings } from "./data.js";

export type CheckGate = { trustedCheckRoot(): string; getActiveTools(): string[]; remainingMs(): number };
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
// Read every byte at each independent drift boundary. A single batch shares
// the runtime digest between checks; no digest persists across boundaries.
function runtimeHash(file: string) {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(512 * 1024);
    const digest = createHash("sha256");
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (!read) return digest.digest("hex");
      digest.update(buffer.subarray(0, read));
    }
  } finally { closeSync(fd); }
}
function locate(root: string, relative: string, dir = false) {
  let path = root;
  if (relative !== ".") for (const part of relative.split("/")) {
    need(part && !/[\\:\0]|[. ]$/.test(part), "check.path");
    path = join(path, part);
    need(!lstatSync(path).isSymbolicLink(), "check.link");
  }
  const s = lstatSync(path, { bigint: true });
  need(dir ? s.isDirectory() : s.isFile() && s.nlink === 1n && s.size <= 128n * 1024n * 1024n, "check.file");
  return { path, identity: `${s.dev}:${s.ino}:${s.birthtimeNs}`, digest: dir ? "" : hash(readFileSync(path)) };
}
// Only called from trusted approval. A draft or plain shell CheckItem cannot stand in for this snapshot.
export function freezeCheck(project: string, bindings: Bindings, ref: string, scripts: string[] = [], runtimeDigests = new Map<string, string>()) {
  const root = realpathSync(project), def = structuredClone(bindings.checks[ref]);
  need(def && Number.isSafeInteger(def.timeout) && def.timeout > 0 && !def.args.some(a => a.includes("\0")), `$bindings.checks.${ref}`, "expected positive timeout and fixed arguments without NUL");
  const field = `$bindings.checks.${ref}`;
  function resolveFile(path: string, name: string, directory = false) {
    try { return locate(root, path, directory); }
    catch (error) {
      const cause = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable or unsupported";
      throw new Error(`${field}.${name}: ${cause} ${path}; bind an existing project ${directory ? "directory" : "fixed file"} (all checks are frozen, even unused ones)`);
    }
  }
  const cwd = resolveFile(def.cwd, "cwd", true), entry = resolveFile(def.entry, "entry");
  const js = /\.[cm]?js$/i.test(entry.path);
  need(js || (process.platform === "win32" ? /\.exe$/i.test(entry.path) : readFileSync(entry.path).subarray(0, 2).toString() !== "#!"), `${field}.entry`, "check.entry unsupported; use an existing fixed JS or native executable");
  need(!/(?:^|[/])(?:cmd|powershell|pwsh|bash|sh|zsh|node|python[.0-9]*|perl|ruby|cscript|wscript)(?:[.]exe)?$/i.test(def.entry), `${field}.entry`, "check.interpreter unsupported; bind the actual fixed entry, not an interpreter");
  need(!def.args.some(a => /^(?:-e|-c|--eval|--print|-command|-encodedcommand)(?:=|$)/i.test(a)), `${field}.args`, "check.inline unsupported; use fixed arguments, not inline code");
  const executable = js ? process.execPath : entry.path;
  const argv = js ? [entry.path, ...def.args] : def.args;
  const artifacts = def.artifacts.map(a => bindings.artifacts[a]);
  const declared = (def as typeof def & { scripts?: string[] }).scripts ?? [];
  const files = [...new Set([...declared, ...scripts])].map((path, i) => resolveFile(path, `scripts[${i}]`));
  if (js && !runtimeDigests.has(executable)) runtimeDigests.set(executable, runtimeHash(executable));
  return freeze({ root, ref, def, executable, argv, artifacts, scripts: [...scripts], cwd, entry, files,
    runtime: js ? runtimeDigests.get(executable)! : entry.digest });
}
export function freezeChecks(project: string, bindings: Bindings, refs: string[]) {
  const runtimeDigests = new Map<string, string>();
  return Object.fromEntries(refs.map(ref => [ref, freezeCheck(project, bindings, ref, [], runtimeDigests)]));
}
type Fixed = ReturnType<typeof freezeCheck>;
function evidence(fixed: Fixed, bindings: Bindings) {
  const current = freezeCheck(fixed.root, bindings, fixed.ref, fixed.scripts);
  need(JSON.stringify(current) === JSON.stringify(fixed), "check", "definition drift");
  const files = fixed.artifacts.map((path, i) => {
    try { return locate(fixed.root, path); }
    catch (error) {
      const reason = (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable or unsafe";
      throw new ArtifactError(fixed.def.artifacts[i], path, `${reason} during check ${fixed.ref}`);
    }
  });
  return { digest: hash(JSON.stringify([fixed, files])), artifactDigests: files.map(file => hash(JSON.stringify(file))) };
}
export async function runFrozenCheck(fixed: Fixed, bindings: Bindings, attempt: string, signal: AbortSignal, gate: CheckGate) {
  need(attempt && !signal.aborted, "check.attempt");
  const snapshot = evidence(fixed, bindings);
  const result = await runFixedEntry(fixed.executable, fixed.argv, fixed.cwd.path, signal, () => {
    need(realpathSync(gate.trustedCheckRoot()) === fixed.root && gate.getActiveTools().includes("bash"), "check.permission");
    return Math.min(gate.remainingMs(), fixed.def.timeout * 1000);
  });
  return { ...result, attempt, ...snapshot, ref: fixed.ref };
}
export function checkValue(fixed: Fixed, bindings: Bindings, attempt: string,
  receipt: Awaited<ReturnType<typeof runFrozenCheck>>, explicitFailure: boolean) {
  need(receipt.attempt === attempt && receipt.ref === fixed.ref && receipt.stopped && receipt.code !== null &&
    receipt.status === "exit" && (receipt.code === 0 || explicitFailure), "check.evidence");
  const current = evidence(fixed, bindings);
  if (receipt.digest !== current.digest && receipt.artifactDigests) {
    const i = current.artifactDigests.findIndex((digest, index) => digest !== receipt.artifactDigests[index]);
    if (i >= 0) throw new ArtifactError(fixed.def.artifacts[i], fixed.artifacts[i], `changed during check ${fixed.ref}`);
  }
  need(receipt.digest === current.digest, "check.evidence");
  return { ok: receipt.code === 0 };
}
