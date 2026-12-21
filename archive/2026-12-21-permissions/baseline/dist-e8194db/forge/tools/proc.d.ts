import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { type ResolvedShell } from "./shell-select.js";
export type SpawnFn = typeof spawn;
export type SpawnSyncFn = typeof spawnSync;
export type ShellSpawnOptions = {
    cwd?: string;
    /** Merged over the parent environment — marker variables (FORGE_JOB_ID, ...) ride along here. */
    env?: Record<string, string | undefined>;
    /** Own process group on POSIX so the whole tree is signalable. Defaults per-platform (true off Windows). */
    detached?: boolean;
    windowsHide?: boolean;
    /** Full stdio override — job-runner passes ["ignore", logFd, logFd] so output lands in the log file directly. */
    stdio?: ChildProcess["stdio"];
    /** Test seam: fixed interpreter instead of resolveShell(). */
    shell?: ResolvedShell;
};
export declare const NON_INTERACTIVE_ENV: Record<string, string>;
export declare function shellSpawn(spawnFn: SpawnFn, cmd: string, opts?: ShellSpawnOptions): ChildProcess;
export declare function treeKillPlan(platform: string, pid: number, force?: boolean): {
    kind: "taskkill";
    args: string[];
} | {
    kind: "group";
    signal: string;
};
export declare function killTree(child: Pick<ChildProcess, "pid" | "kill">, opts?: {
    spawnFn?: SpawnFn;
    platform?: string;
}): void;
export declare function pidAlive(pid: number): boolean;
export declare function terminateTreeSync(pid: number, opts?: {
    graceMs?: number;
    spawnSyncFn?: SpawnSyncFn;
    platform?: string;
    wait?: boolean;
}): {
    graceful: boolean;
    forced: boolean;
};
