/**
 * worktree.ts — Git worktree isolation for agents.
 *
 * Creates a real, isolated git worktree rooted at the source repository's HEAD.
 * Creation is strict: missing git/HEAD, dirty source inputs, or `git worktree add`
 * failures throw instead of silently falling back to the source working directory.
 *
 * Cleanup never stages, commits, creates branches, merges, or deletes a dirty
 * worktree. Uncommitted work is preserved in place for explicit review/delivery.
 */

import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFileCb);
const GIT_MAX_BUFFER = 10 * 1024 * 1024;

/**
 * Normalize an untrusted runtime identifier to one conservative component that
 * is safe for both temporary directory names and Git branch names.
 */
function sanitizeAgentId(agentId: string): string {
  if (typeof agentId !== "string" || agentId === "") return "unknown";

  const cleaned = agentId
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/[-_]{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");

  return cleaned.slice(0, 64).replace(/[-_]+$/g, "") || "unknown";
}

export interface WorktreeInfo {
  /** Absolute path to the isolated real git worktree rooted at HEAD. */
  path: string;
  /**
   * Suggested branch name for a future authorized delivery. This module never
   * creates or commits to this branch automatically.
   */
  branch: string;
}

export interface WorktreeCleanupResult {
  /** Whether changes were found, or conservatively assumed after an inspection failure. */
  hasChanges: boolean;
  /** Unused compatibility field; cleanupWorktree no longer creates or commits branches. */
  branch?: string;
  /** Worktree path when preserved because changes exist or cleanup was not safe. */
  path?: string;
  /** Bounded diagnostic when manual review, delivery, or recovery is required. */
  error?: string;
}

async function runGit(cwd: string, args: string[], timeout: number): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    timeout,
    maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout.toString();
}

/**
 * Safely truncates a string to a maximum length without splitting surrogate pairs
 * or using O(N) array spread operations.
 */
function safeTruncate(str: string, maxLen: number): string {
  if (typeof str !== "string") return "";
  if (str.length <= maxLen) return str;
  let validLen = 0;
  for (let i = 0; i < maxLen; i++) {
    const code = str.charCodeAt(i);
    // High surrogate check
    if (code >= 0xD800 && code <= 0xDBFF) {
      if (i + 1 >= maxLen) break;
      validLen += 2;
      i++; // Skip low surrogate
    } else {
      validLen += 1;
    }
  }
  return str.slice(0, validLen);
}

function sanitizeDiagnostic(value: string): string {
  return value.replace(/[\r\n\x00-\x1F]+/g, " ").replace(/\s+/g, " ").trim();
}

function formatGitError(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    const cleaned = sanitizeDiagnostic(stderr);
    if (cleaned) return safeTruncate(cleaned, 500);
  }
  const value = error instanceof Error ? error.message : String(error);
  return safeTruncate(sanitizeDiagnostic(value), 500) || "Unknown git error";
}

function formatCleanupError(error: unknown): string {
  const message = formatGitError(error);
  return message === "Unknown git error" ? "Unknown worktree cleanup error" : message;
}

function summarizePorcelainStatus(status: string): string {
  const entries = status
    .split(/\r?\n/)
    .map((line) => sanitizeDiagnostic(line))
    .filter((line) => line.length > 0);
  if (entries.length === 0) return "";
  const shown = entries.slice(0, 5).join("; ");
  const extra = entries.length > 5 ? ` (+${entries.length - 5} more)` : "";
  return safeTruncate(`${shown}${extra}`, 300);
}

/**
 * Create a real isolated git worktree at the source repository's HEAD.
 *
 * Throws a clear Error instead of returning undefined / falling back to cwd when:
 * - cwd is missing or not inside a git working tree
 * - the repository has no HEAD commit
 * - the source working tree has uncommitted changes (source is never stashed,
 *   committed, or cleaned automatically; dirty inputs are refused explicitly)
 * - `git worktree add` fails or the created worktree cannot be verified
 */
export async function createWorktree(cwd: string, agentId: string): Promise<WorktreeInfo & { sourceRoot: string }> {
  if (typeof cwd !== "string" || cwd.trim() === "" || !existsSync(cwd)) {
    throw new Error(`Cannot create worktree: working directory does not exist: ${String(cwd)}`);
  }
  try {
    if (!statSync(cwd).isDirectory()) {
      throw new Error("not a directory");
    }
  } catch (error) {
    throw new Error(`Cannot create worktree: working directory is not accessible: ${formatGitError(error)}`);
  }

  // Verify we're inside a git working tree and HEAD points at a real commit.
  let insideWorkTree: string;
  try {
    insideWorkTree = (await runGit(cwd, ["rev-parse", "--is-inside-work-tree"], 5000)).trim();
  } catch (error) {
    throw new Error(
      `Cannot create worktree: ${cwd} is not inside a git working tree (or git is unavailable): ${formatGitError(error)}`,
    );
  }
  if (insideWorkTree !== "true") {
    throw new Error(`Cannot create worktree: ${cwd} is not inside a git working tree`);
  }

  let sourceHead: string;
  try {
    sourceHead = (await runGit(cwd, ["rev-parse", "--verify", "HEAD^{commit}"], 5000)).trim();
  } catch (error) {
    throw new Error(
      `Cannot create worktree: source repository has no HEAD commit; initialize and commit at least once: ${formatGitError(error)}`,
    );
  }
  if (!sourceHead) {
    throw new Error("Cannot create worktree: source repository has no HEAD commit");
  }

  let topLevel: string;
  try {
    topLevel = (await runGit(cwd, ["rev-parse", "--show-toplevel"], 5000)).trim();
  } catch (error) {
    throw new Error(`Cannot create worktree: unable to resolve git repository root: ${formatGitError(error)}`);
  }
  if (!topLevel) {
    throw new Error("Cannot create worktree: unable to resolve git repository root");
  }

  // Dirty input is refused explicitly. Never stash, commit, reset, or copy over
  // the source working tree; uncommitted files may be inputs the worktree lacks.
  let status: string;
  try {
    status = (await runGit(topLevel, ["status", "--porcelain", "--untracked-files=normal"], 10000)).trim();
  } catch (error) {
    throw new Error(`Cannot create worktree: unable to inspect source working tree status: ${formatGitError(error)}`);
  }
  if (status) {
    const summary = summarizePorcelainStatus(status);
    throw new Error(
      `Cannot create worktree: source working tree has uncommitted changes; refusing to modify or copy dirty input. ` +
        `Clean or commit the source working tree first. Changed entries: ${summary}`,
    );
  }

  const safeId = sanitizeAgentId(agentId);
  const branch = `pi-agent-${safeId}`;
  const suffix = randomUUID().slice(0, 8);
  const worktreePath = join(tmpdir(), `pi-agent-${safeId}-${suffix}`);
  const existedBefore = existsSync(worktreePath);
  if (existedBefore) {
    throw new Error(`Cannot create worktree: destination already exists: ${worktreePath}`);
  }

  try {
    // Create detached worktree at HEAD in an isolated real working directory.
    await runGit(topLevel, ["worktree", "add", "--detach", worktreePath, "HEAD"], 30000);
  } catch (error) {
    // Remove only a partially-created destination we know did not exist before.
    if (!existedBefore && existsSync(worktreePath)) {
      try {
        rmSync(worktreePath, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
    throw new Error(`Cannot create worktree: git worktree add failed: ${formatGitError(error)}`);
  }

  if (!existsSync(worktreePath)) {
    throw new Error(`Cannot create worktree: git worktree add did not create ${worktreePath}`);
  }

  // Verify the new worktree is a real checkout rooted at the source HEAD.
  try {
    const createdHead = (await runGit(worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], 5000)).trim();
    if (createdHead !== sourceHead) {
      await removeWorktree(topLevel, worktreePath);
      throw new Error(
        `Cannot create worktree: created worktree HEAD ${safeTruncate(createdHead, 12)} does not match source HEAD ${safeTruncate(sourceHead, 12)}`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Cannot create worktree:")) {
      throw error;
    }
    await removeWorktree(topLevel, worktreePath);
    throw new Error(`Cannot create worktree: unable to verify created worktree HEAD: ${formatGitError(error)}`);
  }

  return { path: worktreePath, branch, sourceRoot: topLevel };
}

/**
 * Clean up a worktree after agent completion without side effects on source or
 * uncommitted work.
 * - If no changes: safely remove the worktree.
 * - If changes exist: preserve the worktree directory untouched and report its
 *   path; never run `git add`, `git commit`, create branches, or merge.
 * - If inspection or removal fails: preserve the worktree and return its path
 *   with a bounded diagnostic for manual recovery.
 */
export async function cleanupWorktree(
  cwd: string,
  worktree: WorktreeInfo,
  _agentDescription?: string,
): Promise<WorktreeCleanupResult> {
  if (!worktree || typeof worktree.path !== "string" || !existsSync(worktree.path)) {
    return { hasChanges: false };
  }

  let status: string;
  try {
    status = (
      await runGit(worktree.path, ["status", "--porcelain", "--untracked-files=normal"], 10000)
    ).trim();
  } catch (error) {
    // We could not prove the worktree is clean. Preserve it conservatively.
    return {
      hasChanges: true,
      path: worktree.path,
      error: `Unable to inspect worktree; preserved for recovery: ${formatCleanupError(error)}`,
    };
  }

  if (status) {
    // Uncommitted work exists. Preserve the worktree as-is for explicit review
    // and delivery; do not stage, commit, branch, merge, or remove it.
    return {
      hasChanges: true,
      path: worktree.path,
      error: `Worktree has uncommitted changes; preserved for manual review and delivery (no automatic staging, commit, branch, or merge): ${summarizePorcelainStatus(status)}`,
    };
  }

  const removalError = await removeWorktree(cwd, worktree.path);
  return removalError === undefined
    ? { hasChanges: false }
    : {
        hasChanges: false,
        path: worktree.path,
        error: `Clean worktree could not be removed; path preserved for manual cleanup: ${removalError}`,
      };
}

/**
 * Remove a clean worktree without --force so a late untracked/modified file
 * cannot be silently deleted. Returns undefined on success, or an error message.
 */
async function removeWorktree(cwd: string, worktreePath: string): Promise<string | undefined> {
  if (!existsSync(worktreePath)) return undefined;
  try {
    await runGit(cwd, ["worktree", "remove", worktreePath], 10000);
  } catch (error) {
    return formatCleanupError(error);
  }
  return existsSync(worktreePath) ? `worktree path still exists after removal: ${worktreePath}` : undefined;
}

/**
 * Prune any orphaned worktrees (crash recovery). Only removes stale metadata for
 * missing directories; never deletes a live working tree.
 */
export async function pruneWorktrees(cwd: string): Promise<void> {
  try {
    await runGit(cwd, ["worktree", "prune"], 5000);
  } catch {
    /* ignore */
  }
}
