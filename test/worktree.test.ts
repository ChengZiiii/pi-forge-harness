import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanupWorktree, createWorktree, pruneWorktrees } from "../src/worktree.js";

function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-wt-test-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# Test repo");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "pipe" });
  return dir;
}

function removeWorktree(repoDir: string, path: string): void {
  try {
    execFileSync("git", ["worktree", "remove", "--force", path], {
      cwd: repoDir,
      stdio: "pipe",
    });
  } catch {
    // Best-effort test cleanup.
  }
}

function removeBranch(repoDir: string, branch: string | undefined): void {
  if (!branch) return;
  try {
    execFileSync("git", ["branch", "-D", branch], { cwd: repoDir, stdio: "pipe" });
  } catch {
    // Best-effort test cleanup.
  }
}

describe("worktree", () => {
  let repoDir: string;

  beforeEach(() => {
    repoDir = initGitRepo();
  });

  afterEach(async () => {
    try {
      await pruneWorktrees(repoDir);
    } catch {
      // Best-effort test cleanup.
    }
    rmSync(repoDir, { recursive: true, force: true });
  });

  describe("createWorktree", () => {
    it("normalizes traversal input to a confined path and valid branch", async () => {
      const worktree = await createWorktree(repoDir, "../../etc/passwd");
      expect(worktree).toBeDefined();
      expect(resolve(worktree!.path).startsWith(resolve(tmpdir()))).toBe(true);
      expect(worktree!.branch).toBe("pi-agent-etc-passwd");
      expect(worktree!.branch).not.toMatch(/\.\./);
      execFileSync("git", ["check-ref-format", "--branch", worktree!.branch], {
        cwd: repoDir,
        stdio: "pipe",
      });
      removeWorktree(repoDir, worktree!.path);
    });

    it("creates a detached worktree in tmpdir", async () => {
      const worktree = await createWorktree(repoDir, "test-id-1");
      expect(worktree).toBeDefined();
      expect(existsSync(worktree!.path)).toBe(true);
      expect(worktree!.branch).toBe("pi-agent-test-id-1");
      expect(existsSync(join(worktree!.path, "README.md"))).toBe(true);
      removeWorktree(repoDir, worktree!.path);
    });

    it("throws explicitly outside a git repository", async () => {
      const nonGit = mkdtempSync(join(tmpdir(), "pi-wt-nongit-"));
      try {
        await expect(createWorktree(nonGit, "test-id-2")).rejects.toThrow(/git/i);
      } finally {
        rmSync(nonGit, { recursive: true, force: true });
      }
    });

    it("throws explicitly for a repository without commits", async () => {
      const emptyRepo = mkdtempSync(join(tmpdir(), "pi-wt-empty-"));
      try {
        execFileSync("git", ["init"], { cwd: emptyRepo, stdio: "pipe" });
        await expect(createWorktree(emptyRepo, "no-commits")).rejects.toThrow(/HEAD|commit/i);
      } finally {
        rmSync(emptyRepo, { recursive: true, force: true });
      }
    });

    it("uses unique paths for concurrent worktrees", async () => {
      const first = await createWorktree(repoDir, "multi-1");
      const second = await createWorktree(repoDir, "multi-2");
      expect(first).toBeDefined();
      expect(second).toBeDefined();
      expect(first!.path).not.toBe(second!.path);
      removeWorktree(repoDir, first!.path);
      removeWorktree(repoDir, second!.path);
    });

    it.each([
      ["empty string", "", "unknown"],
      ["null runtime bypass", null, "unknown"],
      ["undefined runtime bypass", undefined, "unknown"],
      ["number runtime bypass", 42, "unknown"],
      ["path separators only", "///", "unknown"],
      ["special characters only", "~~~", "unknown"],
      ["whitespace and controls", " \t\n ", "unknown"],
      ["spaces and punctuation", "My Agent!123", "My-Agent-123"],
      ["edge punctuation", "$$$abc$$$", "abc"],
      ["backslash traversal", "..\\..\\windows", "windows"],
      ["unicode prefix", "😀-agent", "agent"],
      ["accent normalization", "déploiement", "deploiement"],
    ])("normalizes %s", async (_name, input, expectedSuffix) => {
      const worktree = await createWorktree(repoDir, input as string);
      expect(worktree).toBeDefined();
      expect(worktree!.branch).toBe(`pi-agent-${expectedSuffix}`);
      expect(resolve(worktree!.path).startsWith(resolve(tmpdir()))).toBe(true);
      execFileSync("git", ["check-ref-format", "--branch", worktree!.branch], {
        cwd: repoDir,
        stdio: "pipe",
      });
      removeWorktree(repoDir, worktree!.path);
    });

    it("truncates identifiers to 64 normalized characters", async () => {
      const worktree = await createWorktree(repoDir, "a".repeat(100));
      expect(worktree).toBeDefined();
      expect(worktree!.branch).toBe(`pi-agent-${"a".repeat(64)}`);
      expect(worktree!.path).toContain(`pi-agent-${"a".repeat(64)}-`);
      removeWorktree(repoDir, worktree!.path);
    });

    it("rejects traversal and shell syntax from the exposed branch", async () => {
      const worktree = await createWorktree(repoDir, "../../../tmp/pwned; rm -rf ~");
      expect(worktree).toBeDefined();
      expect(worktree!.branch).toBe("pi-agent-tmp-pwned-rm-rf");
      expect(worktree!.branch).not.toMatch(/[\\/;~]/);
      expect(worktree!.branch).not.toMatch(/\.\./);
      execFileSync("git", ["check-ref-format", "--branch", worktree!.branch], {
        cwd: repoDir,
        stdio: "pipe",
      });
      removeWorktree(repoDir, worktree!.path);
    });
  });

  describe("cleanupWorktree", () => {
    it("removes a clean worktree", async () => {
      const worktree = await createWorktree(repoDir, "clean-1");
      const result = await cleanupWorktree(repoDir, worktree, "test cleanup");
      expect(result).toEqual({ hasChanges: false });
      expect(existsSync(worktree.path)).toBe(false);
    });

    it("preserves dirty work without committing, creating branches, or merging", async () => {
      const worktree = await createWorktree(repoDir, "dirty-1");
      writeFileSync(join(worktree.path, "new-file.txt"), "agent wrote this");
      const beforeHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, stdio: "pipe" }).toString().trim();
      const beforeBranches = execFileSync("git", ["branch", "--list"], { cwd: repoDir, stdio: "pipe" }).toString();

      const result = await cleanupWorktree(repoDir, worktree, "added new file");
      expect(result).toMatchObject({ hasChanges: true, path: worktree.path });
      expect(result.branch).toBeUndefined();
      expect(existsSync(join(worktree.path, "new-file.txt"))).toBe(true);
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, stdio: "pipe" }).toString().trim()).toBe(beforeHead);
      expect(execFileSync("git", ["branch", "--list"], { cwd: repoDir, stdio: "pipe" }).toString()).toBe(beforeBranches);
      removeWorktree(repoDir, worktree.path);
    });

    it("preserves dirty work even when git lock files are present", async () => {
      const worktree = await createWorktree(repoDir, "stage-failure");
      const changedFile = join(worktree.path, "important-agent-work.txt");
      writeFileSync(changedFile, "must not be deleted");
      const indexLock = execFileSync("git", ["rev-parse", "--git-path", "index.lock"], {
        cwd: worktree.path, stdio: "pipe",
      }).toString().trim();
      writeFileSync(indexLock, "held by test");

      const result = await cleanupWorktree(repoDir, worktree, "should be recoverable");
      expect(result).toMatchObject({ hasChanges: true, path: worktree.path });
      expect(result.branch).toBeUndefined();
      expect(existsSync(changedFile)).toBe(true);

      rmSync(indexLock, { force: true });
      removeWorktree(repoDir, worktree.path);
    });

    it("handles an already deleted worktree", async () => {
      const worktree = await createWorktree(repoDir, "gone-1");
      rmSync(worktree.path, { recursive: true, force: true });
      expect(await cleanupWorktree(repoDir, worktree, "already gone")).toEqual({ hasChanges: false });
    });

    it("preserves the path and reports an error when a clean worktree cannot be removed", async () => {
      const worktree = await createWorktree(repoDir, "locked-1");
      const lock = join(worktree.path, ".git");
      rmSync(lock, { recursive: true, force: true });
      // Removing the .git marker makes git refuse to remove this worktree.
      const result = await cleanupWorktree(repoDir, worktree, "locked");
      expect(result.hasChanges).toBe(true);
      expect(result.path).toBe(worktree.path);
      expect(result.error).toBeTruthy();
      removeWorktree(repoDir, worktree.path);
    });
  });

  describe("pruneWorktrees", () => {
    it("does not reject for a clean repository", async () => {
      await expect(pruneWorktrees(repoDir)).resolves.toBeUndefined();
    });

    it("does not reject outside a repository", async () => {
      const nonGit = mkdtempSync(join(tmpdir(), "pi-wt-prune-nongit-"));
      try {
        await expect(pruneWorktrees(nonGit)).resolves.toBeUndefined();
      } finally {
        rmSync(nonGit, { recursive: true, force: true });
      }
    });
  });
});
