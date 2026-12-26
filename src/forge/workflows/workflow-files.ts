import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export const workflowDigestText = (text: string) => createHash("sha256").update(text).digest("hex");

/** Check every component, including dangling symlinks and Windows junctions. Never infer a project root. */
export function workflowPath(root: string, relative: string, create = false): string {
  const parts = relative.split("/");
  if (!path.isAbsolute(root) || !lstatSync(root).isDirectory() || parts.some(part => !part || part.includes("\\") || part === "." || part === ".." ||
      /[\:*?"<>|\x00-\x1f]|[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part))) throw new Error("unsafe project path");
  let base = root;
  for (const [i, part] of parts.entries()) {
    const file = path.join(base, part);
    if (existsSync(base) && readdirSync(base).some(name => name.toLowerCase() === part.toLowerCase() && name !== part)) throw new Error("path case conflict");
    const directory = i < parts.length - 1;
    if (directory && create && !existsSync(file)) mkdirSync(file);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat && (directory ? !stat.isDirectory() : !stat.isFile())) throw new Error("unsafe file or link");
    base = file;
  }
  return base;
}

export function readWorkflowFile(root: string, relative: string): string | undefined {
  const file = workflowPath(root, relative);
  if (!existsSync(file)) return;
  return readFileSync(file, "utf8");
}

export function writableWorkflowPath(root: string, relative: string) {
  let file = workflowPath(root, relative);
  while (!existsSync(file)) file = path.dirname(file);
  accessSync(file, constants.W_OK);
}

/** expected = undefined means create only. The caller supplies the last observed contents, not a blind read. */
export function atomicWorkflowFile(root: string, relative: string, text: string, expected: string | undefined) {
  const file = workflowPath(root, relative, true);
  const check = () => {
    if (readWorkflowFile(root, relative) !== expected) throw new Error(`${relative}: changed or deleted; compare and merge before retrying`);
  };
  check();
  if (text === expected) return;
  const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
  try {
    check();
    if (expected === undefined) linkSync(temp, file);
    else renameSync(temp, file);
  } finally { if (existsSync(temp)) unlinkSync(temp); }
}
