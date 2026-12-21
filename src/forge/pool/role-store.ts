/**
 * Protected role file storage.
 *
 * Every manual create/update/delete goes through this serialized layer. UI
 * code must not call writeFile/unlink/rename on role files directly. Each
 * operation re-verifies host context, trust, root containment, non-link
 * identity, and the raw-byte version baseline immediately before mutating.
 */
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  readlink,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import {
  isPathWithin,
  normalizePathForCompare,
  resolveRoleTarget,
  type RoleEnvironment,
  type RoleTarget,
} from "./role-target.js";
import {
  validateRoleContent,
  type RoleValidationOptions,
  type RoleValidationPolicy,
} from "./validation.js";

export type RoleStoreErrorCode =
  | "trust-changed"
  | "cwd-changed"
  | "agent-dir-changed"
  | "untrusted-project"
  | "unsafe-path"
  | "symlink"
  | "not-regular"
  | "not-found"
  | "exists"
  | "version-conflict"
  | "path-redirected"
  | "validation"
  | "io";

export class RoleStoreError extends Error {
  readonly code: RoleStoreErrorCode;
  readonly currentVersion?: string;
  readonly currentRaw?: string;
  readonly path?: string;

  constructor(
    code: RoleStoreErrorCode,
    message: string,
    details: { currentVersion?: string; currentRaw?: string; path?: string; cause?: unknown } = {},
  ) {
    super(message, { cause: details.cause });
    this.name = "RoleStoreError";
    this.code = code;
    this.currentVersion = details.currentVersion;
    this.currentRaw = details.currentRaw;
    this.path = details.path;
  }
}

export interface RoleStoreResult {
  status: "written" | "deleted" | "noop";
  path: string;
  version?: string;
  bytes?: number;
}

const locks = new Map<string, Promise<unknown>>();

/** In-process serialization keyed by canonical target path; cross-process races are detected by version rechecks. */
export function withRoleStoreLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(task);
  const guarded = run.then(() => undefined, () => undefined);
  locks.set(key, guarded);
  return run.finally(() => {
    if (locks.get(key) === guarded) locks.delete(key);
  });
}

/** Test helper: wait for all current role locks to settle. */
export async function waitForRoleStoreIdle(): Promise<void> {
  await Promise.allSettled([...locks.values()]);
}

export function resetRoleStoreLocksForTests(): void {
  locks.clear();
}

function hashContent(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function roleContentVersion(content: string): string {
  return hashContent(content);
}

function assertEnvironmentMatchesTarget(env: RoleEnvironment, target: RoleTarget): void {
  if (normalizePathForCompare(env.cwd) !== normalizePathForCompare(target.cwd)) {
    throw new RoleStoreError(
      "cwd-changed",
      "Host working directory changed while editing; preview confirmation is stale. Reload and review the draft.",
      { path: target.path },
    );
  }
  if (normalizePathForCompare(env.agentDir) !== normalizePathForCompare(target.agentDir)) {
    throw new RoleStoreError(
      "agent-dir-changed",
      "Global agent directory changed while editing; confirmation is stale.",
      { path: target.path },
    );
  }
  if (env.projectTrusted !== target.projectTrusted) {
    throw new RoleStoreError(
      "trust-changed",
      "Project trust changed while editing; the old confirmation is no longer valid.",
      { path: target.path },
    );
  }
  if (target.scope === "project" && !env.projectTrusted) {
    throw new RoleStoreError(
      "untrusted-project",
      "Project is not trusted; project role files cannot be written.",
      { path: target.path },
    );
  }
  if (target.scope === "builtin") {
    throw new RoleStoreError(
      "unsafe-path",
      "Built-in definitions are embedded and cannot be written directly; eject or override first.",
      { path: target.path },
    );
  }
  if (!target.path) {
    throw new RoleStoreError("unsafe-path", "Role target has no file path.");
  }
  const root = target.scope === "project" ? env.projectAgentsDir : env.globalAgentsDir;
  if (!isPathWithin(root, target.path)) {
    throw new RoleStoreError("unsafe-path", "Role path escapes its scope directory.", { path: target.path });
  }
  if (normalizePathForCompare(root) !== normalizePathForCompare(target.root)) {
    throw new RoleStoreError(
      "path-redirected",
      "Role scope root changed while editing; confirmation is stale.",
      { path: target.path },
    );
  }
}

/**
 * Verify that no existing component from the scope root to the target is a
 * symlink/junction and that the canonical root still contains the path.
 */
async function assertSafePathComponents(root: string, path: string): Promise<void> {
  const rootStat = await lstatOrNull(root);
  if (rootStat) {
    if (rootStat.isSymbolicLink()) {
      throw new RoleStoreError("symlink", "Role directory is a symbolic link/junction; refusing to write.");
    }
    if (!rootStat.isDirectory()) {
      throw new RoleStoreError("unsafe-path", "Role root is not a directory.");
    }
  }
  const rel = relative(root, path);
  if (!rel || rel.startsWith("..") || rel.includes(`..${"/"}`) || rel.includes(`..${"\\"}`)) {
    throw new RoleStoreError("unsafe-path", "Role path is outside its scope directory.");
  }
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0 || segments.some((segment) => segment === "." || segment === "..")) {
    throw new RoleStoreError("unsafe-path", "Role path contains an unsafe segment.");
  }
  let cursor = root;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    const stat = await lstatOrNull(cursor);
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw new RoleStoreError("symlink", `Role path component "${segment}" is a symbolic link/junction.`);
    }
    const isLast = cursor === path;
    if (!isLast && !stat.isDirectory()) {
      throw new RoleStoreError("unsafe-path", `Role path parent "${segment}" is not a directory.`);
    }
    if (isLast && !stat.isFile()) {
      throw new RoleStoreError("not-regular", "Role target is not a regular file.");
    }
  }
  const existing = await lstatOrNull(root);
  if (existing) {
    const canonicalRoot = await realpath(root);
    // If the target exists, verify its canonical path stays inside the root.
    const targetStat = await lstatOrNull(path);
    if (targetStat) {
      const canonicalTarget = await realpath(path);
      if (!isPathWithin(canonicalRoot, canonicalTarget)) {
        throw new RoleStoreError("path-redirected", "Role target resolves outside its scope directory.");
      }
    }
    // Ensure the canonical root itself still matches the expected root (no
    // parent directory redirection e.g. symlinked .pi).
    const expectedParent = await realpath(dirname(root)).catch(() => dirname(root));
    const actualParent = await realpath(dirname(canonicalRoot)).catch(() => dirname(canonicalRoot));
    if (normalizePathForCompare(expectedParent) !== normalizePathForCompare(actualParent)) {
      throw new RoleStoreError("path-redirected", "Role directory root was redirected.");
    }
  }
}

async function lstatOrNull(path: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function requireFreshTarget(env: RoleEnvironment, target: RoleTarget): Promise<RoleTarget> {
  assertEnvironmentMatchesTarget(env, target);
  const fresh = resolveRoleTarget(env, target.roleName, target.scope, { path: target.path });
  if (fresh.key !== target.key) {
    throw new RoleStoreError("path-redirected", "Role target identity changed; refusing stale write.", {
      path: target.path,
    });
  }
  if (fresh.issue) {
    const code: RoleStoreErrorCode = /symbolic|link|junction/i.test(fresh.issue)
      ? "symlink"
      : /not a regular/i.test(fresh.issue)
        ? "not-regular"
        : /untrusted/i.test(fresh.issue)
          ? "untrusted-project"
          : "unsafe-path";
    throw new RoleStoreError(code, fresh.issue, { path: target.path });
  }
  await assertSafePathComponents(fresh.root, fresh.path!);
  return fresh;
}

function checkPolicyValidation(content: string, options: RoleValidationOptions): void {
  try {
    validateRoleContent(content, options);
  } catch (error) {
    throw new RoleStoreError("validation", (error as Error).message, { cause: error });
  }
}

export interface CreateRoleFileInput {
  env: RoleEnvironment;
  target: RoleTarget;
  content: string;
  validation?: RoleValidationOptions;
}

/** Exclusive create; never overwrites an existing file. Directories are created only here, after confirmation. */
export async function createRoleFile(input: CreateRoleFileInput): Promise<RoleStoreResult> {
  const { env, target, content } = input;
  if (!target.path) {
    throw new RoleStoreError("unsafe-path", "Create requires a file target.", { path: target.path });
  }
  const policy: RoleValidationPolicy = input.validation?.policy ?? "create";
  const validationOptions: RoleValidationOptions = {
    policy,
    roleName: input.validation?.roleName ?? target.roleName,
    ...(input.validation?.extensionTools ? { extensionTools: input.validation.extensionTools } : {}),
  };
  checkPolicyValidation(content, validationOptions);

  return withRoleStoreLock(target.key, async () => {
    assertEnvironmentMatchesTarget(env, target);
    const fresh = resolveRoleTarget(env, target.roleName, target.scope, { path: target.path });
    if (fresh.exists) {
      const currentRaw = await readFile(fresh.path!, "utf8").catch(() => undefined);
      throw new RoleStoreError("exists", `Role file already exists at ${fresh.path}.`, {
        path: fresh.path,
        currentVersion: fresh.version,
        currentRaw,
      });
    }
    if (fresh.issue) {
      throw new RoleStoreError("unsafe-path", fresh.issue, { path: fresh.path });
    }
    const root = fresh.root;
    const existingRoot = await lstatOrNull(root);
    if (existingRoot && existingRoot.isSymbolicLink()) {
      throw new RoleStoreError("symlink", "Role directory is a symbolic link/junction.", { path: fresh.path });
    }
    try {
      await mkdir(root, { recursive: true });
    } catch (error) {
      throw new RoleStoreError("io", `Unable to create role directory: ${(error as Error).message}`, {
        path: fresh.path,
        cause: error,
      });
    }
    await assertSafePathComponents(root, fresh.path!);
    // Recheck exclusivity immediately before opening with wx.
    const pre = await lstatOrNull(fresh.path!);
    if (pre) {
      throw new RoleStoreError("exists", `Role file appeared before create at ${fresh.path}.`, {
        path: fresh.path,
      });
    }
    let handle;
    try {
      handle = await open(fresh.path!, "wx");
      await handle.writeFile(content, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
    } catch (error) {
      try { await handle?.close(); } catch { /* ignore */ }
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new RoleStoreError("exists", `Role file already exists at ${fresh.path}.`, {
          path: fresh.path,
          cause: error,
        });
      }
      // Clean up only a file that was actually created by this operation.
      if (handle !== undefined || (error as NodeJS.ErrnoException).syscall === "write") {
        await unlink(fresh.path!).catch(() => undefined);
      }
      throw new RoleStoreError("io", `Role create failed: ${(error as Error).message}`, {
        path: fresh.path,
        cause: error,
      });
    }
    const written = await readFile(fresh.path!).catch(() => undefined);
    if (!written || written.byteLength === 0) {
      await unlink(fresh.path!).catch(() => undefined);
      throw new RoleStoreError("io", "Role file could not be verified after create.", { path: fresh.path });
    }
    return {
      status: "written" as const,
      path: fresh.path!,
      version: hashContent(written),
      bytes: written.byteLength,
    };
  });
}

export interface UpdateRoleFileInput {
  env: RoleEnvironment;
  target: RoleTarget;
  expectedVersion: string;
  expectedRaw?: string;
  content: string;
  validation?: RoleValidationOptions;
}

/** Version-checked safe replacement with same-directory temp file and post-write verification. */
export async function updateRoleFile(input: UpdateRoleFileInput): Promise<RoleStoreResult> {
  const { env, target, expectedVersion, content } = input;
  if (!target.path) {
    throw new RoleStoreError("unsafe-path", "Update requires a file target.", { path: target.path });
  }
  const validationOptions: RoleValidationOptions = {
    policy: input.validation?.policy ?? "legacy",
    ...(input.validation?.roleName ? { roleName: input.validation.roleName } : {}),
    ...(input.validation?.extensionTools ? { extensionTools: input.validation.extensionTools } : {}),
  };
  checkPolicyValidation(content, validationOptions);

  return withRoleStoreLock(target.key, async () => {
    const fresh = await requireFreshTarget(env, target);
    if (!fresh.exists || !fresh.path) {
      throw new RoleStoreError("not-found", `Role file does not exist at ${target.path}.`, {
        path: target.path,
      });
    }
    const before = await readFile(fresh.path);
    const beforeVersion = hashContent(before);
    const currentRaw = before.toString("utf8");
    if (beforeVersion !== expectedVersion || (input.expectedRaw !== undefined && currentRaw !== input.expectedRaw)) {
      throw new RoleStoreError(
        "version-conflict",
        "Role file changed on disk while editing; reload and review before saving.",
        { path: fresh.path, currentVersion: beforeVersion, currentRaw },
      );
    }
    if (currentRaw === content) {
      return { status: "noop" as const, path: fresh.path, version: beforeVersion, bytes: before.byteLength };
    }

    const dir = dirname(fresh.path);
    const tempPath = join(dir, `.${basename(fresh.path)}.${randomUUID()}.tmp`);
    let tempHandle;
    try {
      tempHandle = await open(tempPath, "wx");
      await tempHandle.writeFile(content, "utf8");
      await tempHandle.sync();
      await tempHandle.close();
      tempHandle = undefined;

      // Re-verify trust/context and current bytes immediately before replace.
      await requireFreshTarget(env, target);
      const justBefore = await readFile(fresh.path).catch(() => undefined);
      if (!justBefore || hashContent(justBefore) !== expectedVersion) {
        const currentVersion = justBefore ? hashContent(justBefore) : undefined;
        throw new RoleStoreError(
          "version-conflict",
          "Role file changed just before replacement; save was not applied.",
          {
            path: fresh.path,
            currentVersion,
            currentRaw: justBefore?.toString("utf8"),
          },
        );
      }
      await rename(tempPath, fresh.path);
      tempHandle = undefined;
    } catch (error) {
      if (tempHandle) {
        try { await tempHandle.close(); } catch { /* ignore */ }
      }
      await unlink(tempPath).catch(() => undefined);
      if (error instanceof RoleStoreError) throw error;
      throw new RoleStoreError("io", `Role update failed: ${(error as Error).message}`, {
        path: fresh.path,
        cause: error,
      });
    }

    const after = await readFile(fresh.path).catch(() => undefined);
    if (!after || hashContent(after) !== hashContent(content)) {
      throw new RoleStoreError(
        "io",
        "Role file content could not be verified after replacement; inspect the file before retrying.",
        { path: fresh.path },
      );
    }
    return {
      status: "written" as const,
      path: fresh.path,
      version: hashContent(after),
      bytes: after.byteLength,
    };
  });
}

export interface DeleteRoleFileInput {
  env: RoleEnvironment;
  target: RoleTarget;
  expectedVersion: string;
}

/** Version-checked deletion of exactly the selected copy. */
export async function deleteRoleFile(input: DeleteRoleFileInput): Promise<RoleStoreResult> {
  const { env, target, expectedVersion } = input;
  if (!target.path) {
    throw new RoleStoreError("unsafe-path", "Delete requires a file target.", { path: target.path });
  }
  return withRoleStoreLock(target.key, async () => {
    const fresh = await requireFreshTarget(env, target);
    if (!fresh.exists || !fresh.path) {
      throw new RoleStoreError("not-found", `Role file no longer exists at ${target.path}.`, {
        path: target.path,
      });
    }
    const raw = await readFile(fresh.path);
    const currentVersion = hashContent(raw);
    if (currentVersion !== expectedVersion) {
      throw new RoleStoreError(
        "version-conflict",
        "Role file changed on disk before deletion; refusing stale delete.",
        { path: fresh.path, currentVersion, currentRaw: raw.toString("utf8") },
      );
    }
    try {
      await unlink(fresh.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new RoleStoreError("version-conflict", "Role file disappeared before deletion.", {
          path: fresh.path,
        });
      }
      throw new RoleStoreError("io", `Role delete failed: ${(error as Error).message}`, {
        path: fresh.path,
        cause: error,
      });
    }
    const check = await access(fresh.path, constants.F_OK).then(() => true, () => false);
    if (check) {
      throw new RoleStoreError("io", "Role file still exists after deletion.", { path: fresh.path });
    }
    return { status: "deleted" as const, path: fresh.path, version: currentVersion, bytes: raw.byteLength };
  });
}

/** Read raw bytes + version through the safe target (no link following). */
export async function readRoleFile(
  env: RoleEnvironment,
  target: RoleTarget,
): Promise<{ raw: string; version: string; bytes: Uint8Array }> {
  const fresh = await requireFreshTarget(env, target);
  if (!fresh.exists || !fresh.path) {
    throw new RoleStoreError("not-found", `Role file does not exist at ${target.path}.`, {
      path: target.path,
    });
  }
  const bytes = await readFile(fresh.path);
  return { raw: bytes.toString("utf8"), version: hashContent(bytes), bytes };
}

export async function readLinkTargetForDiagnostics(path: string): Promise<string | undefined> {
  try {
    return await readlink(path);
  } catch {
    return undefined;
  }
}
