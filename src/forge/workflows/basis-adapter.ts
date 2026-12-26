import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { canonicalClaimPath } from "../ledger.js";
import type { WorkflowBasis } from "./launch-control.js";

const MAX_SOURCE_FILE_BYTES = 8 * 1024 * 1024;
const MAX_OPENSPEC_FILES = 1_000;
const MAX_OPENSPEC_TOTAL_BYTES = 16 * 1024 * 1024;

type Snapshot = { valid: true; digest: string } | { valid: false; reason: string };

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function readTrustedFile(root: string, target: string): Buffer {
  const resolved = path.resolve(target);
  if (!inside(root, resolved)) throw new Error("source path escapes the trusted project");
  const segments = path.relative(root, resolved).split(path.sep).filter(Boolean);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    const entry = lstatSync(current, { bigint: true });
    if (entry.isSymbolicLink()) throw new Error("source path contains a symbolic link");
    if (current !== resolved && !entry.isDirectory()) throw new Error("source path parent is not a directory");
  }
  const before = lstatSync(resolved, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) throw new Error("source must be a single-link regular file");
  if (before.size > BigInt(MAX_SOURCE_FILE_BYTES)) throw new Error("source exceeds the 8 MiB verification limit");
  const canonical = realpathSync.native(resolved);
  if (!inside(root, canonical)) throw new Error("source resolves outside the trusted project");
  const fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== before.dev || opened.ino !== before.ino) throw new Error("source changed during open");
    const buffer = Buffer.alloc(MAX_SOURCE_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (count <= 0) break;
      length += count;
    }
    if (length > MAX_SOURCE_FILE_BYTES) throw new Error("source grew beyond the verification limit");
    const after = fstatSync(fd, { bigint: true });
    const current = lstatSync(resolved, { bigint: true });
    if (opened.mtimeNs !== before.mtimeNs || opened.ctimeNs !== before.ctimeNs || after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeNs !== opened.mtimeNs || after.ctimeNs !== opened.ctimeNs || current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino || current.mtimeNs !== opened.mtimeNs || current.ctimeNs !== opened.ctimeNs || realpathSync.native(resolved) !== canonical) {
      throw new Error("source changed during verification");
    }
    return buffer.subarray(0, length);
  } finally { closeSync(fd); }
}

function digestFile(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Ignore only task checkbox state; preserve every other task byte in the source digest. */
function canonicalizeOpenSpecTasks(bytes: Buffer): Buffer {
  const canonical = Buffer.from(bytes);
  let fence: { marker: string; length: number } | undefined;
  for (let start = 0; start < canonical.length;) {
    const newline = canonical.indexOf(0x0a, start);
    const end = newline < 0 ? canonical.length : newline;
    const lineEnd = end > start && canonical[end - 1] === 0x0d ? end - 1 : end;
    const line = canonical.toString("utf8", start, lineEnd);
    if (fence) {
      const close = fence.marker === "`"
        ? new RegExp("^ {0,3}`{" + fence.length + ",}[ \t]*$")
        : new RegExp("^ {0,3}~{" + fence.length + ",}[ \t]*$");
      if (close.test(line)) fence = undefined;
    } else {
      const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
      if (opening && (opening[1]![0] !== "`" || !opening[2]!.includes("`"))) {
        fence = { marker: opening[1]![0]!, length: opening[1]!.length };
      } else {
        const checkbox = /^([ \t]*[-*][ \t]+\[)[ xX](\])(?=[ \t]+\d+(?:\.\d+)*[.)]?[ \t])/.exec(line);
        if (checkbox) canonical[start + checkbox[1]!.length] = 0x20;
      }
    }
    start = newline < 0 ? canonical.length : newline + 1;
  }
  return canonical;
}

function projectRoot(project: string, trustedProject: string): string {
  if (!path.isAbsolute(project) || canonicalClaimPath(project) !== trustedProject) throw new Error("source project does not match the current trusted project");
  return trustedProject;
}

function verifyFileBasis(basis: Extract<WorkflowBasis, { kind: "file" }>, trustedProject: string): Snapshot {
  const root = projectRoot(basis.project, trustedProject);
  if (!basis.path || path.isAbsolute(basis.path) || /[\0]/.test(basis.path) || basis.path.split(/[\\/]+/).some(part => part === "..")) {
    return { valid: false, reason: "file basis path must be a project-relative non-traversing path" };
  }
  const bytes = readTrustedFile(root, path.resolve(root, basis.path));
  return { valid: true, digest: digestFile(bytes) };
}

function collectMarkdown(root: string, directory: string, depth = 0): string[] {
  if (depth > 8) throw new Error("OpenSpec specification tree exceeds the directory-depth limit");
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  const result: string[] = [];
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error("OpenSpec source contains a symbolic link");
    if (entry.isDirectory()) result.push(...collectMarkdown(root, absolute, depth + 1));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) result.push(absolute);
  }
  if (result.some(file => !inside(root, file))) throw new Error("OpenSpec source resolves outside the trusted project");
  return result;
}

function verifyOpenSpecBasis(basis: Extract<WorkflowBasis, { kind: "openspec" }>, trustedProject: string): Snapshot {
  const root = projectRoot(basis.project, trustedProject);
  if (!/^[a-z0-9][a-z0-9-]{0,127}$/.test(basis.changeId)) throw new Error("invalid OpenSpec change ID");
  for (const directory of [path.join(root, "openspec"), path.join(root, "openspec", "changes")]) {
    const entry = lstatSync(directory);
    if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error("unsafe OpenSpec parent directory");
  }
  const change = path.join(root, "openspec", "changes", basis.changeId);
  const changeEntry = lstatSync(change);
  if (changeEntry.isSymbolicLink() || !changeEntry.isDirectory()) throw new Error("OpenSpec change path must be a project-local directory");
  const required = ["proposal.md", "design.md", "tasks.md"].map(name => path.join(change, name));
  for (const file of required) {
    const entry = lstatSync(file);
    if (entry.isSymbolicLink() || !entry.isFile()) throw new Error(`OpenSpec source is missing or unsafe: ${path.basename(file)}`);
  }
  const specs = path.join(change, "specs");
  const specsEntry = lstatSync(specs);
  if (specsEntry.isSymbolicLink() || !specsEntry.isDirectory()) throw new Error("OpenSpec specification delta path must be a project-local directory");
  const specFiles = collectMarkdown(root, specs);
  for (const file of specFiles) {
    const entry = lstatSync(file);
    if (entry.isSymbolicLink() || !entry.isFile() || !inside(change, file)) throw new Error("OpenSpec specification delta contains an unsafe path");
  }
  if (!specFiles.length) throw new Error("OpenSpec source has no specification delta markdown");
  const files = [...required, ...specFiles].sort((a, b) => path.relative(change, a).localeCompare(path.relative(change, b)));
  if (files.length > MAX_OPENSPEC_FILES) throw new Error("OpenSpec source exceeds the 1,000-file verification limit");
  const hash = createHash("sha256");
  let total = 0;
  for (const file of files) {
    const relative = path.relative(change, file).split(path.sep).join("/");
    const rawBytes = readTrustedFile(root, file);
    total += rawBytes.length;
    if (total > MAX_OPENSPEC_TOTAL_BYTES) throw new Error("OpenSpec source exceeds the 16 MiB verification limit");
    const bytes = relative === "tasks.md" ? canonicalizeOpenSpecTasks(rawBytes) : rawBytes;
    hash.update(relative, "utf8").update("\0").update(bytes).update("\0");
  }
  return { valid: true, digest: hash.digest("hex") };
}

/** Verify only local source identity and exact content; approval requires a separate trusted verifier. */
export function verifyWorkflowSourceSnapshot(basis: WorkflowBasis, trustedProject: string): Snapshot {
  try {
    if (basis.kind === "file") return verifyFileBasis(basis, trustedProject);
    if (basis.kind === "openspec") return verifyOpenSpecBasis(basis, trustedProject);
    return { valid: false, reason: `${basis.kind} source snapshot requires its session or Plan verifier` };
  } catch (error) {
    return { valid: false, reason: error instanceof Error ? error.message : "workflow source snapshot could not be verified" };
  }
}

/** Bind an external project source to an exact local snapshot; this does not establish approval. */
export function bindWorkflowSourceSnapshot(input: {
  kind: "file" | "openspec";
  project: string;
  trustedProject: string;
  path?: string;
  changeId?: string;
  approvalRef?: string;
}): Extract<WorkflowBasis, { kind: "file" | "openspec" }> {
  const provisional = input.kind === "file"
    ? { kind: "file" as const, project: input.project, path: input.path ?? "", digest: "0".repeat(64), ...(input.approvalRef ? { approvalRef: input.approvalRef } : {}) }
    : { kind: "openspec" as const, project: input.project, changeId: input.changeId ?? "", revision: "pending-snapshot", digest: "0".repeat(64), ...(input.approvalRef ? { approvalRef: input.approvalRef } : {}) };
  const snapshot = input.kind === "file"
    ? verifyFileBasis(provisional as Extract<WorkflowBasis, { kind: "file" }>, input.trustedProject)
    : verifyOpenSpecBasis(provisional as Extract<WorkflowBasis, { kind: "openspec" }>, input.trustedProject);
  if (!snapshot.valid) throw new Error(snapshot.reason);
  if (input.kind === "file") return { ...provisional, digest: snapshot.digest } as Extract<WorkflowBasis, { kind: "file" }>;
  return { ...provisional, revision: `sha256:${snapshot.digest}`, digest: snapshot.digest } as Extract<WorkflowBasis, { kind: "openspec" }>;
}

/** Only a direct user-approval rule can be witnessed here. An external record
 * reference is never interchangeable with a confirmation in Pi. */
export function directSourcePrompt(basis: WorkflowBasis, project: string): string {
  if (basis.kind !== "file" && basis.kind !== "openspec") throw new Error("External source required");
  if (basis.approvalRef !== undefined) throw new Error("External approval record requires its own trusted verifier");
  const snapshot = verifyWorkflowSourceSnapshot(basis, project);
  if (!snapshot.valid || snapshot.digest !== basis.digest ||
      (basis.kind === "openspec" && basis.revision !== `sha256:${snapshot.digest}`)) {
    throw new Error("Source changed; review and prepare again");
  }
  const source = basis.kind === "file" ? canonicalClaimPath(path.resolve(project, basis.path)) : basis.changeId;
  return JSON.stringify({ project, kind: basis.kind, source, digest: snapshot.digest }, null, 2);
}
