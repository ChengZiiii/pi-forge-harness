/**
 * schedule-store.ts — File-backed store for scheduled subagents.
 *
 * Session-scoped: each pi session owns its own schedules at
 * `<cwd>/.pi/subagent-schedules/<sessionId>.json`. `/new` starts a fresh
 * empty store; `/resume` reloads.
 *
 * Concurrency model: every mutation acquires an atomic lock directory,
 * re-reads the latest state from disk, applies the change, atomic-writes via
 * temp+rename, releases.
 */
import type { ScheduledSubagent } from "./types.js";
/** Resolve the storage path for a session-scoped store. */
export declare function resolveStorePath(cwd: string, sessionId: string): string;
export declare class ScheduleStore {
    private filePath;
    private lockPath;
    private jobs;
    private loadResult;
    constructor(filePath: string);
    /** Read-only load verdict for overview/summary callers (never re-opens the file). */
    getLoadStatus(): {
        readable: boolean;
        reason?: string;
    };
    static create(filePath: string): Promise<ScheduleStore>;
    /** Create the backing directory lazily — only when we're about to persist. */
    private ensureDir;
    /** Ensure a private regular backing file exists without overwriting a concurrent writer. */
    private ensureBackingFile;
    /** Reload from disk into the in-memory cache (async). */
    private load;
    /** Atomic write via temp file + rename (POSIX-atomic, Windows-safe). */
    private save;
    private acquireDirLock;
    private releaseDirLock;
    /** Acquire lock → reload → mutate → save → release. */
    private withLock;
    /** Read-only — returns a snapshot of the in-memory cache. */
    list(): ScheduledSubagent[];
    /** Read-only check — uses the cache. */
    hasName(name: string, exceptId?: string): boolean;
    get(id: string): ScheduledSubagent | undefined;
    add(job: ScheduledSubagent, maxSchedules?: number): Promise<void>;
    update(id: string, patch: Partial<ScheduledSubagent>): Promise<ScheduledSubagent | undefined>;
    remove(id: string): Promise<boolean>;
    /** Delete the backing file only after a lock-protected disk reload confirms it is empty. */
    deleteFileIfEmpty(): Promise<void>;
}
