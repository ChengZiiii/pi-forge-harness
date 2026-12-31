import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(message: string, public readonly code: string, public readonly context?: Record<string, unknown>) { super(message); this.name = "AgentRunnerError"; }
  },
}));
import { cleanupWorktree, createWorktree, type WorktreeInfo } from "../src/worktree.js";
import { AgentManager } from "../src/agent-manager.js";
import { ForgeLedger } from "../src/forge/ledger.js";
import { registerAgents } from "../src/agent-types.js";
import { runAgent } from "../src/agent-runner.js";

const tempDirs: string[] = [];
const trackedWorktrees: Array<{ repo: string; path: string }> = [];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function normalizePath(value: string): string {
  return resolve(value).replace(/\\/g, "/").toLowerCase();
}

function isInsideTmpdir(value: string): boolean {
  const base = normalizePath(tmpdir());
  const target = normalizePath(value);
  return target !== base && target.startsWith(`${base}/`);
}

function initGitRepo(prefix = "pi-wt-stage3-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  git(dir, ["config", "user.email", "test@test.com"]);
  git(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "README.md"), "# Base\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

async function createTrackedWorktree(repoDir: string, agentId: string): Promise<WorktreeInfo> {
  const worktree = await createWorktree(repoDir, agentId);
  trackedWorktrees.push({ repo: repoDir, path: worktree.path });
  return worktree;
}

function listedWorktreePaths(repoDir: string): string[] {
  return git(repoDir, ["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => normalizePath(line.slice("worktree ".length).trim()));
}

afterEach(() => {
  for (const { repo, path } of trackedWorktrees.splice(0)) {
    try {
      git(repo, ["worktree", "unlock", path]);
    } catch {
      /* best effort */
    }
    try {
      git(repo, ["worktree", "remove", "--force", path]);
    } catch {
      /* best effort */
    }
    try {
      if (existsSync(path)) rmSync(path, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      git(dir, ["worktree", "prune"]);
    } catch {
      /* best effort */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

describe("worktree stage 3.8 contract", () => {
  it("creates isolated real worktrees in parallel without changing source HEAD or working tree", async () => {
    const repoDir = initGitRepo();
    const sourceHead = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const sourceStatus = git(repoDir, ["status", "--porcelain"]);

    const first = await createTrackedWorktree(repoDir, "parallel-a");
    const second = await createTrackedWorktree(repoDir, "parallel-b");

    expect(first.path).not.toBe(second.path);
    for (const worktree of [first, second]) {
      expect(isInsideTmpdir(worktree.path)).toBe(true);
      expect(existsSync(worktree.path)).toBe(true);
      expect(git(worktree.path, ["rev-parse", "--is-inside-work-tree"]).trim()).toBe("true");
      expect(git(worktree.path, ["rev-parse", "HEAD"]).trim()).toBe(sourceHead);
      expect(readFileSync(join(worktree.path, "README.md"), "utf8")).toContain("# Base");
      expect(worktree.branch).toMatch(/^pi-agent-/);
    }

    const listed = listedWorktreePaths(repoDir);
    expect(listed).toContain(normalizePath(first.path));
    expect(listed).toContain(normalizePath(second.path));

    writeFileSync(join(first.path, "only-first.txt"), "first");
    writeFileSync(join(second.path, "only-second.txt"), "second");

    expect(existsSync(join(first.path, "only-second.txt"))).toBe(false);
    expect(existsSync(join(second.path, "only-first.txt"))).toBe(false);
    expect(existsSync(join(repoDir, "only-first.txt"))).toBe(false);
    expect(existsSync(join(repoDir, "only-second.txt"))).toBe(false);

    expect(git(repoDir, ["rev-parse", "HEAD"]).trim()).toBe(sourceHead);
    expect(git(repoDir, ["status", "--porcelain"])).toBe(sourceStatus);
    expect(readFileSync(join(repoDir, "README.md"), "utf8")).toBe("# Base\n");

    rmSync(join(first.path, "only-first.txt"));
    rmSync(join(second.path, "only-second.txt"));
    expect(await cleanupWorktree(repoDir, first, "done")).toEqual({ hasChanges: false });
    expect(await cleanupWorktree(repoDir, second, "done")).toEqual({ hasChanges: false });
    expect(existsSync(first.path)).toBe(false);
    expect(existsSync(second.path)).toBe(false);
  });

  it("fails explicitly outside git, without HEAD, or with a missing working directory", async () => {
    const nonGit = mkdtempSync(join(tmpdir(), "pi-wt-stage3-nongit-"));
    tempDirs.push(nonGit);
    writeFileSync(join(nonGit, "marker.txt"), "untouched");

    await expect(createWorktree(nonGit, "no-git")).rejects.toThrow(/not inside a git working tree/i);
    expect(readFileSync(join(nonGit, "marker.txt"), "utf8")).toBe("untouched");

    const emptyRepo = mkdtempSync(join(tmpdir(), "pi-wt-stage3-nohead-"));
    tempDirs.push(emptyRepo);
    git(emptyRepo, ["init", "-q"]);
    await expect(createWorktree(emptyRepo, "no-head")).rejects.toThrow(/no HEAD commit/i);
    expect(git(emptyRepo, ["status", "--porcelain"])).toBe("");

    const missing = join(nonGit, "does-not-exist");
    await expect(createWorktree(missing, "missing")).rejects.toThrow(/does not exist/i);
  });

  it("refuses dirty source input without stashing, committing, cleaning, or copying it", async () => {
    const repoDir = initGitRepo();
    writeFileSync(join(repoDir, "README.md"), "# Modified locally\n");
    writeFileSync(join(repoDir, "untracked-note.txt"), "keep me\n");

    const headBefore = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const statusBefore = git(repoDir, ["status", "--porcelain"]);
    const branchesBefore = git(repoDir, ["for-each-ref", "--format=%(refname)", "refs/heads"]);

    await expect(createWorktree(repoDir, "dirty-input")).rejects.toThrow(/uncommitted changes/i);

    expect(readFileSync(join(repoDir, "README.md"), "utf8")).toBe("# Modified locally\n");
    expect(readFileSync(join(repoDir, "untracked-note.txt"), "utf8")).toBe("keep me\n");
    expect(git(repoDir, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
    expect(git(repoDir, ["status", "--porcelain"])).toBe(statusBefore);
    expect(git(repoDir, ["stash", "list"])).toBe("");
    expect(git(repoDir, ["for-each-ref", "--format=%(refname)", "refs/heads"])).toBe(branchesBefore);
    expect(listedWorktreePaths(repoDir)).toHaveLength(1);
  });

  it("allows ignored files in the source while still refusing uncommitted input", async () => {
    const repoDir = initGitRepo();
    writeFileSync(join(repoDir, ".gitignore"), "ignored-output/\n");
    git(repoDir, ["add", ".gitignore"]);
    git(repoDir, ["commit", "-q", "-m", "ignore output"]);
    mkdirSync(join(repoDir, "ignored-output"));
    writeFileSync(join(repoDir, "ignored-output", "cache.txt"), "cache");

    const worktree = await createTrackedWorktree(repoDir, "ignored-source");
    expect(readFileSync(join(worktree.path, "README.md"), "utf8")).toBe("# Base\n");
    expect(existsSync(join(worktree.path, "ignored-output"))).toBe(false);
    expect(await cleanupWorktree(repoDir, worktree, "clean")).toEqual({ hasChanges: false });
  });

  it("fails explicitly when git worktree add fails instead of falling back to cwd", async () => {
    const repoDir = initGitRepo();
    const headBefore = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const blocker = join(repoDir, ".git", "worktrees");
    expect(existsSync(blocker)).toBe(false);
    writeFileSync(blocker, "block worktree metadata creation");

    try {
      await expect(createWorktree(repoDir, "add-failure")).rejects.toThrow(/git worktree add failed/i);
    } finally {
      rmSync(blocker, { force: true });
    }

    expect(git(repoDir, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
    expect(git(repoDir, ["status", "--porcelain"])).toBe("");
    expect(git(repoDir, ["branch", "--list", "pi-agent-*"])).toBe("");
    expect(listedWorktreePaths(repoDir)).toHaveLength(1);
  });

  it("preserves a dirty worktree without committing, branching, merging, or changing source", async () => {
    const repoDir = initGitRepo();
    const worktree = await createTrackedWorktree(repoDir, "dirty-cleanup");
    writeFileSync(join(worktree.path, "agent-new.txt"), "agent output");
    writeFileSync(join(worktree.path, "README.md"), "# Changed in worktree\n");

    const sourceHead = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const branchesBefore = git(repoDir, ["for-each-ref", "--format=%(refname)", "refs/heads"]);
    const sourceStatusBefore = git(repoDir, ["status", "--porcelain"]);

    const result = await cleanupWorktree(repoDir, worktree, "agent did work");

    expect(result.hasChanges).toBe(true);
    expect(result.path).toBe(worktree.path);
    expect(result.branch).toBeUndefined();
    expect(result.error).toMatch(/preserved/i);
    expect(existsSync(worktree.path)).toBe(true);
    expect(readFileSync(join(worktree.path, "agent-new.txt"), "utf8")).toBe("agent output");
    expect(readFileSync(join(worktree.path, "README.md"), "utf8")).toBe("# Changed in worktree\n");

    expect(git(worktree.path, ["rev-parse", "HEAD"]).trim()).toBe(sourceHead);
    expect(git(worktree.path, ["status", "--porcelain"])).toContain("agent-new.txt");
    expect(git(worktree.path, ["diff", "--cached", "--name-only"]).trim()).toBe("");

    expect(existsSync(join(repoDir, "agent-new.txt"))).toBe(false);
    expect(readFileSync(join(repoDir, "README.md"), "utf8")).toBe("# Base\n");
    expect(git(repoDir, ["rev-parse", "HEAD"]).trim()).toBe(sourceHead);
    expect(git(repoDir, ["status", "--porcelain"])).toBe(sourceStatusBefore);
    expect(git(repoDir, ["for-each-ref", "--format=%(refname)", "refs/heads"])).toBe(branchesBefore);
    expect(git(repoDir, ["branch", "--list", "pi-agent-*"])).toBe("");
  });

  it("removes a clean worktree and reports no changes", async () => {
    const repoDir = initGitRepo();
    const worktree = await createTrackedWorktree(repoDir, "clean-remove");
    const headBefore = git(repoDir, ["rev-parse", "HEAD"]).trim();

    const result = await cleanupWorktree(repoDir, worktree, "no work");

    expect(result).toEqual({ hasChanges: false });
    expect(existsSync(worktree.path)).toBe(false);
    expect(git(repoDir, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
    expect(git(repoDir, ["status", "--porcelain"])).toBe("");
  });

  it("preserves a clean worktree when removal fails and reports the path", async () => {
    const repoDir = initGitRepo();
    const worktree = await createTrackedWorktree(repoDir, "locked-cleanup");
    git(repoDir, ["worktree", "lock", "--reason", "test lock", worktree.path]);

    try {
      const result = await cleanupWorktree(repoDir, worktree, "cleanup");

      expect(result.hasChanges).toBe(false);
      expect(result.path).toBe(worktree.path);
      expect(result.error).toMatch(/could not be removed/i);
      expect(existsSync(worktree.path)).toBe(true);
    } finally {
      try {
        git(repoDir, ["worktree", "unlock", worktree.path]);
      } catch {
        /* best effort */
      }
    }
  });

  it("preserves a worktree when inspection fails", async () => {
    const repoDir = initGitRepo();
    const worktree = await createTrackedWorktree(repoDir, "inspect-failure");
    writeFileSync(join(worktree.path, "kept.txt"), "keep");
    rmSync(join(worktree.path, ".git"), { force: true });

    const result = await cleanupWorktree(repoDir, worktree, "cleanup");

    expect(result.hasChanges).toBe(true);
    expect(result.path).toBe(worktree.path);
    expect(result.error).toMatch(/Unable to inspect worktree/i);
    expect(existsSync(worktree.path)).toBe(true);
    expect(readFileSync(join(worktree.path, "kept.txt"), "utf8")).toBe("keep");
  });

  it("treats an already removed worktree as clean", async () => {
    const repoDir = initGitRepo();
    const worktree = await createTrackedWorktree(repoDir, "already-gone");
    rmSync(worktree.path, { recursive: true, force: true });

    expect(await cleanupWorktree(repoDir, worktree, "already gone")).toEqual({ hasChanges: false });
  });
});

describe("worktree manager admission integration (stage 3.8)", () => {
  it("runs in the isolated worktree, resolves claims against it, and preserves dirty output without commits or merges", async () => {
    const repoDir = initGitRepo();
    const outside = mkdtempSync(join(tmpdir(), "pi-wt-ledger-"));
    tempDirs.push(outside);
    const ledger = new ForgeLedger(join(outside, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: repoDir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner");
    registerAgents(new Map());
    const manager = new AgentManager();
    manager.setPersistence(ledger, "r", generation);
    const headBefore = git(repoDir, ["rev-parse", "HEAD"]).trim();
    const statusBefore = git(repoDir, ["status", "--porcelain"]);
    vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, options: any) => {
      expect(options.cwd).toBeTruthy();
      writeFileSync(join(options.cwd, "agent-new.txt"), "worktree output");
      const session = { sessionId: options.agentId, dispose: vi.fn() } as any;
      options.onBeforePrompt?.(session);
      options.onSessionCreated?.(session);
      return { responseText: "done", session, aborted: false, steered: false } as any;
    });
    try {
      const id = manager.spawn({} as any, { cwd: repoDir } as any, "general-purpose", "work", {
        description: "worktree admission", isBackground: true, isolation: "worktree",
        claims: [{ path: "agent-new.txt", mode: "write" }],
      });
      const record = manager.getRecord(id)!;
      await record.promise;
      expect(record.status).toBe("completed");
      const result = record.worktreeResult!;
      expect(result.hasChanges).toBe(true);
      expect(result.path).toBeTruthy();
      trackedWorktrees.push({ repo: repoDir, path: result.path! });
      expect(existsSync(join(result.path!, "agent-new.txt"))).toBe(true);
      expect(record.result).toContain("Detached worktree preserved");
      expect(record.result).toContain(result.path!);
      expect(record.result).toContain(result.error!);
      expect(result.branch).toBeUndefined();
      const claims = ledger.claimsForDispatch ? ledger.claimsForDispatch(id) : undefined;
      if (claims) expect(claims.every(c => c.path.toLowerCase().startsWith(result.path!.toLowerCase()))).toBe(true);
      expect(existsSync(join(repoDir, "agent-new.txt"))).toBe(false);
      expect(git(repoDir, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
      expect(git(repoDir, ["status", "--porcelain"])).toBe(statusBefore);
    } finally { manager.dispose(); ledger.close(); registerAgents(new Map()); }
  });
});
