import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, realpathSync, ftruncateSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import path from "node:path";
import { Type } from "@sinclair/typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Claim } from "./ledger.js";

const MAX_BYTES = 4 * 1024 * 1024;
const readSchema = Type.Object({ path: Type.String(), offset: Type.Optional(Type.Number()), limit: Type.Optional(Type.Number()) });
const writeSchema = Type.Object({ path: Type.String(), content: Type.String() });
const editSchema = Type.Object({ path: Type.String(), edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })) });

type PreparedClaim = Claim & { dev: bigint; ino: bigint; missing?: boolean };
type Prepared = { readonly root: string; readonly claims: PreparedClaim[] };
const key = (p: string) => process.platform === "win32" ? p.toLowerCase() : p;
function inside(root: string, target: string): boolean {
  const rel = path.relative(key(root), key(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}
function resolveInput(root: string, input: string): string {
  if (typeof input !== "string" || !input || input.includes("\0")) throw new Error("Invalid path");
  if (process.platform === "win32") {
    const value = input.replace(/\//g, "\\");
    if (/^(?:\\\\[?.]\\|\\\\)/.test(value) || /(^|\\)[^\\]*:[^\\]*/.test(value.replace(/^[a-z]:/i, "")) || value.split("\\").some(p => p !== "." && p !== ".." && /[. ]$/.test(p))) throw new Error("Unsafe Windows path");
  }
  const target = path.resolve(root, input);
  if (!inside(root, target)) throw new Error("Path outside workspace");
  return target;
}
function inspect(target: string, allowMissing = false): void {
  const parsed = path.parse(target);
  let current = parsed.root;
  for (const part of target.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    if (!existsSync(current)) {
      if (allowMissing) return;
      throw new Error("Target does not exist");
    }
    if (lstatSync(current, { bigint: true }).isSymbolicLink()) throw new Error("Reparse points and symlinks are forbidden");
  }
}

export function prepareScopedFiles(cwd: string, claims: readonly Claim[]): Prepared {
  const root = path.resolve(cwd);
  inspect(root);
  if (!lstatSync(root).isDirectory()) throw new Error("Workspace must be a directory");
  const normalized: PreparedClaim[] = claims.map(claim => {
    if (!["read", "write", "exclusive"].includes(claim.mode)) throw new Error("Invalid claim mode");
    const target = resolveInput(root, claim.path);
    inspect(target, true);
    if (!existsSync(target)) {
      if (claim.mode === "read") throw new Error("Read claim target must be an existing regular file");
      const parent = path.dirname(target);
      if (!inside(root, realpathSync.native(parent))) throw new Error("Claim parent outside workspace");
      if (!lstatSync(parent).isDirectory()) throw new Error("Claim parent must be a directory");
      return { path: target, mode: claim.mode, dev: -1n, ino: -1n, missing: true };
    }
    const stat = lstatSync(target, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error("Claim must be a single-link regular file (directories and links are not supported)");
    if (!inside(root, realpathSync.native(target))) throw new Error("Claim outside workspace");
    return { path: target, mode: claim.mode, dev: stat.dev, ino: stat.ino, missing: false };
  });
  return { root, claims: normalized };
}

function withFile<T>(cwd: string, prepared: Prepared, input: string, write: boolean, action: (fd: number, confirm: () => void, missing: boolean) => T, createMissing = false): T {
  if (key(path.resolve(cwd)) !== key(prepared.root)) throw new Error("Workspace does not match prepared claims");
  const target = resolveInput(prepared.root, input);
  const claims = prepared.claims.filter(c => key(c.path) === key(target) && (!write || c.mode !== "read"));
  if (!claims.length) throw new Error("Path not authorized by claims");
  const claim = claims[0];
  if (claim.missing) {
    if (!write) throw new Error("Authorized file does not exist");
    if (!createMissing) throw new Error("Cannot edit a missing file");
    inspect(target, true);
    if (existsSync(target)) throw new Error("Target appeared after preparation; refusing to overwrite");
    const parent = path.dirname(target);
    if (!inside(prepared.root, realpathSync.native(parent))) throw new Error("Path outside workspace");
    const fd = openSync(target, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW || 0), 0o600);
    try {
      const stat = fstatSync(fd, { bigint: true }), current = lstatSync(target, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || !current.isFile() || current.nlink !== 1n || stat.dev !== current.dev || stat.ino !== current.ino) throw new Error("New target identity changed");
      const confirm = () => {
        inspect(target);
        const now = fstatSync(fd, { bigint: true }), cur = lstatSync(target, { bigint: true });
        if (now.dev !== stat.dev || now.ino !== stat.ino || now.nlink !== 1n || cur.dev !== stat.dev || cur.ino !== stat.ino || cur.nlink !== 1n) throw new Error("Target changed during operation");
      };
      const value = action(fd, confirm, true);
      confirm();
      claim.dev = stat.dev;
      claim.ino = stat.ino;
      claim.missing = false;
      return value;
    } finally { closeSync(fd); }
  }
  inspect(target);
  const real = realpathSync.native(target);
  if (!inside(prepared.root, real)) throw new Error("Path outside workspace");
  const before = lstatSync(target, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || !claims.some(c => c.dev === before.dev && c.ino === before.ino)) throw new Error("Target is not the prepared single-link regular file");
  const fd = openSync(target, (write ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW || 0));
  try {
    const confirm = () => {
      inspect(target);
      const stat = fstatSync(fd, { bigint: true }), current = lstatSync(target, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || !current.isFile() || current.nlink !== 1n || before.dev !== stat.dev || before.ino !== stat.ino || current.dev !== stat.dev || current.ino !== stat.ino || key(realpathSync.native(target)) !== key(real)) throw new Error("Target changed during operation");
    };
    confirm();
    return action(fd, confirm, false);
  } finally { closeSync(fd); }
}
function readBounded(fd: number): string {
  const size = fstatSync(fd, { bigint: true }).size;
  if (size >= BigInt(MAX_BYTES)) throw new Error("File must be smaller than 4 MiB");
  const buffer = Buffer.alloc(Number(size) + 1);
  let length = 0, count: number;
  while (length < buffer.length && (count = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += count;
  if (length === buffer.length) throw new Error("File changed during read");
  const bytes = buffer.subarray(0, length);
  if (!isUtf8(bytes)) throw new Error("File is not valid UTF-8 text");
  return bytes.toString("utf8");
}
function replace(fd: number, content: string): void {
  const data = Buffer.from(content);
  let offset = 0;
  while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset, offset);
  ftruncateSync(fd, data.length);
}
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

export function scopedFileTools(cwd: string, prepared: Prepared, names: readonly string[]) {
  const versions = new Map<string, string>();
  const hash = (text: string) => createHash("sha256").update(text).digest("hex");
  const requireCurrent = (target: string, original: string) => {
    const prior = versions.get(key(target));
    if (prior === undefined) throw new Error("Must read the file before writing; no prior read version available");
    if (prior !== hash(original)) throw new Error("File changed since last read; re-read before writing");
  };
  const read: ToolDefinition<typeof readSchema> = {
    name: "read", label: "Read", description: "Read an authorized existing file.", parameters: readSchema,
    async execute(_id, args) {
      if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 1)) throw new Error("Invalid offset");
      if (args.limit !== undefined && (!Number.isSafeInteger(args.limit) || args.limit < 1)) throw new Error("Invalid limit");
      return withFile(cwd, prepared, args.path, false, (fd, confirm) => {
        const text = readBounded(fd); confirm();
        const target = resolveInput(prepared.root, args.path);
        versions.set(key(target), hash(text));
        return result(args.offset === undefined && args.limit === undefined ? text : text.split("\n").slice((args.offset ?? 1) - 1, args.limit === undefined ? undefined : (args.offset ?? 1) - 1 + args.limit).join("\n"));
      });
    },
  };
  const write: ToolDefinition<typeof writeSchema> = {
    name: "write", label: "Write", description: "Write an authorized file after reading its current content (or create a missing authorized file).", parameters: writeSchema,
    async execute(_id, args) {
      const target = resolveInput(prepared.root, args.path);
      return withFile(cwd, prepared, args.path, true, (fd, confirm, missing) => {
        if (!missing) {
          const original = readBounded(fd);
          requireCurrent(target, original);
        }
        confirm(); replace(fd, args.content);
        if (!missing) confirm();
        versions.set(key(target), hash(args.content));
        return result("File written");
      }, true);
    },
  };
  const edit: ToolDefinition<typeof editSchema> = {
    name: "edit", label: "Edit", description: "Replace unique text in an authorized existing file after reading its current content.", parameters: editSchema,
    async execute(_id, args) {
      const target = resolveInput(prepared.root, args.path);
      return withFile(cwd, prepared, args.path, true, (fd, confirm, missing) => {
        if (missing) throw new Error("Cannot edit a missing file");
        const original = readBounded(fd);
        requireCurrent(target, original);
        const ranges = args.edits.map(({ oldText, newText }) => {
          const start = original.indexOf(oldText);
          if (!oldText || start < 0 || original.indexOf(oldText, start + 1) !== -1) throw new Error("Edit text must match exactly once");
          return { start, end: start + oldText.length, newText };
        }).sort ( (a, b) => a.start - b.start );
        if (!ranges.length || ranges.some((r, i) => i > 0 && r.start < ranges[i - 1].end)) throw new Error("Edits must be non-overlapping");
        let text = original;
        for (const r of ranges.reverse()) text = text.slice(0, r.start) + r.newText + text.slice(r.end);
        confirm(); replace(fd, text); confirm();
        versions.set(key(target), hash(text));
        return result("File edited");
      });
    },
  };
  const writable = prepared.claims.some(c => c.mode !== "read");
  return [read, ...(writable ? [write, edit] : [])].filter(tool => names.includes(tool.name));
}
