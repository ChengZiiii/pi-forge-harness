/**
 * background.ts — Foreground-approved background build/test commands.
 *
 * A background task exists only after the current user explicitly approved the
 * exact command in a live confirmation dialog (spec: bound-shell-and-accelerate-search,
 * "当次授权的后台命令管理"). Approval is bound to project, session, worker
 * attempt, call id, command, real cwd, effective environment fingerprint and
 * the authorization generation; it is consumed exactly once and cannot start a
 * second time. Commands run under the executor's process supervisor via the
 * injected `launch` callback — never `&` shell operators.
 *
 * State is stored per bound (pi, manager) runtime and per owning
 * project/session. Listing and stopping only ever touch tasks owned by the
 * calling session; a cross-session or cross-role replay starts nothing.
 */
import type { BackgroundManagerPort } from "./background-contract.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
export interface BackgroundLaunchInput {
    command: string;
    cwd: string;
    env?: NodeJS.ProcessEnv;
}
export interface BackgroundLaunchHandle {
    done: Promise<{
        exitCode: number | null;
        reason?: string;
        unknown?: boolean;
    }>;
}
export type BackgroundRequestContext = {
    id: string;
    command: string;
    cwd: string;
    seconds: number;
    worker?: string;
    /** Tool-call abort signal (the model's call). */
    signal?: AbortSignal;
    /** Owning agent/parent abort signal (worker or main session budget). */
    ownerSignal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    /**
     * Actually start the supervised process. Must resolve only after a real
     * spawn receipt (spec: 用持有进程的执行器，不返回伪成功).
     */
    launch: (stop: AbortSignal, output: (chunk: string) => void) => Promise<BackgroundLaunchHandle>;
};
export type BackgroundTaskStatus = "running" | "stopping" | "completed" | "stopped" | "error" | "unknown";
export interface BackgroundTaskView {
    id: string;
    requestId: string;
    /** Safe short summary; never the full command or its arguments. */
    commandSummary: string;
    /** Project-relative scope (or "external"); never a leaked absolute path. */
    scope: string;
    seconds: number;
    startedAt: number;
    elapsedMs: number;
    status: BackgroundTaskStatus;
    initiator: "main" | "worker";
    workerLabel?: string;
    exitCode?: number | null;
    reason?: string;
    /** Bounded, sanitized tail lines only. */
    outputTail: string[];
    outputTruncated: boolean;
    outputLineCount: number;
    /** True when an unverified stop still holds a shared background seat. */
    occupancyRetained: boolean;
}
export interface StopBackgroundResult {
    ok: boolean;
    status?: BackgroundTaskStatus;
    reason?: string;
}
/** Bind one runtime session. Registers Pi session/shutdown lifecycle itself. */
export declare function bindBackground(pi: ExtensionAPI, manager: BackgroundManagerPort, notify?: (taskId: string, view: BackgroundTaskView) => void): void;
/** Reset module state (tests only). Force-releases seats so suites stay isolated. */
export declare function __resetBackgroundForTests(): void;
export declare function __setBackgroundApprovalTimeoutForTests(ms: number): void;
export declare function __setBackgroundShutdownGraceForTests(ms: number): void;
/** Live task views owned by the calling session (bounded, sanitized). */
export declare function listBackgroundTasks(ctx: ExtensionContext | undefined, manager?: BackgroundManagerPort): BackgroundTaskView[];
/** Fetch one owned task view; other sessions' task ids resolve to undefined. */
export declare function getBackgroundTask(ctx: ExtensionContext | undefined, manager: BackgroundManagerPort | undefined, id: string): BackgroundTaskView | undefined;
/** Request termination of an owned task. Never touches another session's task. */
export declare function stopBackgroundTask(ctx: ExtensionContext | undefined, manager: BackgroundManagerPort | undefined, id: string): StopBackgroundResult;
/** Stop request helper for internal lifecycle paths (owner/parent/revocation). */
export declare function recheckBackgroundAuthorizations(manager?: BackgroundManagerPort): void;
/** Bounded, sanitized output summary used by the management UI. */
export declare function formatBackgroundTaskDetails(view: BackgroundTaskView): string;
/**
 * Request a background build/test. The current user must approve the exact
 * command in this moment; one approval starts exactly one task (spec
 * 5.1/5.2). Throws when approval is missing, stale, capacity is exhausted, a
 * conflict exists or the executor fails to produce a real launch receipt.
 */
export declare function requestBackground(ctx: ExtensionContext, req: BackgroundRequestContext): Promise<string>;
/** Await every live task's settlement (bounded by callers). */
export declare function backgroundCompletions(manager?: BackgroundManagerPort): Promise<unknown>[];
/** Terminate and verify all tasks of the bound runtime on session shutdown. */
export declare function shutdownBackground(manager: BackgroundManagerPort | undefined, reason: string): Promise<void>;
