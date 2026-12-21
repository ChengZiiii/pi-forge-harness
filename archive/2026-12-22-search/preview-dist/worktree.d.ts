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
export declare function createWorktree(cwd: string, agentId: string): Promise<WorktreeInfo>;
/**
 * Clean up a worktree after agent completion without side effects on source or
 * uncommitted work.
 * - If no changes: safely remove the worktree.
 * - If changes exist: preserve the worktree directory untouched and report its
 *   path; never run `git add`, `git commit`, create branches, or merge.
 * - If inspection or removal fails: preserve the worktree and return its path
 *   with a bounded diagnostic for manual recovery.
 */
export declare function cleanupWorktree(cwd: string, worktree: WorktreeInfo, _agentDescription?: string): Promise<WorktreeCleanupResult>;
/**
 * Prune any orphaned worktrees (crash recovery). Only removes stale metadata for
 * missing directories; never deletes a live working tree.
 */
export declare function pruneWorktrees(cwd: string): Promise<void>;
