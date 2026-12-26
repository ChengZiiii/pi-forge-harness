import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { runFixedEntry } from "../../tools/run-check.js";
import { freeze, need, type Bindings } from "./data.js";

export type CheckGate = { trustedCheckRoot(): string; getActiveTools(): string[]; remainingMs(): number };
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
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
export function freezeCheck(project: string, bindings: Bindings, ref: string, scripts: string[] = []) {
  const root = realpathSync(project), def = structuredClone(bindings.checks[ref]);
  need(def && Number.isSafeInteger(def.timeout) && def.timeout > 0 && !def.args.some(a => a.includes("\0")), "check");
  const cwd = locate(root, def.cwd, true), entry = locate(root, def.entry);
  const js = /\.[cm]?js$/i.test(entry.path);
  need(js || (process.platform === "win32" ? /\.exe$/i.test(entry.path) : readFileSync(entry.path).subarray(0, 2).toString() !== "#!"), "check.entry");
  need(!/(?:^|[/])(?:cmd|powershell|pwsh|bash|sh|zsh|node|python[.0-9]*|perl|ruby|cscript|wscript)(?:[.]exe)?$/i.test(def.entry), "check.interpreter");
  need(!def.args.some(a => /^(?:-e|-c|--eval|--print|-command|-encodedcommand)(?:=|$)/i.test(a)), "check.inline");
  const executable = js ? process.execPath : entry.path;
  const argv = js ? [entry.path, ...def.args] : def.args;
  const artifacts = def.artifacts.map(a => bindings.artifacts[a]);
  const declared = (def as typeof def & { scripts?: string[] }).scripts ?? [];
  const files = [...new Set([...declared, ...scripts])].map(path => locate(root, path));
  return freeze({ root, ref, def, executable, argv, artifacts, scripts: [...scripts], cwd, entry, files,
    runtime: js ? hash(readFileSync(executable)) : entry.digest });
}
type Fixed = ReturnType<typeof freezeCheck>;
function evidence(fixed: Fixed, bindings: Bindings) {
  const current = freezeCheck(fixed.root, bindings, fixed.ref, fixed.scripts);
  need(JSON.stringify(current) === JSON.stringify(fixed), "check", "definition drift");
  return hash(JSON.stringify([fixed, fixed.artifacts.map(path => locate(fixed.root, path))]));
}
export async function runFrozenCheck(fixed: Fixed, bindings: Bindings, attempt: string, signal: AbortSignal, gate: CheckGate) {
  need(attempt && !signal.aborted, "check.attempt");
  const digest = evidence(fixed, bindings);
  const result = await runFixedEntry(fixed.executable, fixed.argv, fixed.cwd.path, signal, () => {
    need(realpathSync(gate.trustedCheckRoot()) === fixed.root && gate.getActiveTools().includes("bash"), "check.permission");
    return Math.min(gate.remainingMs(), fixed.def.timeout * 1000);
  });
  return { ...result, attempt, digest, ref: fixed.ref };
}
export function checkValue(fixed: Fixed, bindings: Bindings, attempt: string,
  receipt: Awaited<ReturnType<typeof runFrozenCheck>>, explicitFailure: boolean) {
  need(receipt.attempt === attempt && receipt.ref === fixed.ref && receipt.stopped && receipt.code !== null &&
    receipt.status === "exit" && (receipt.code === 0 || explicitFailure) && receipt.digest === evidence(fixed, bindings), "check.evidence");
  return { ok: receipt.code === 0 };
}
