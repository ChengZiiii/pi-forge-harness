/**
 * progress.ts — Slow AI command progress for TUI and RPC hosts.
 *
 * A call is invisible until it has run for one second; from then on the
 * summary refreshes at most once per second and is withdrawn immediately
 * when the call stops. State lives in per-session hosts (project + session
 * id), so several Pi hosts in one process never clear each other's calls.
 * Only sanitized labels, relative scope and elapsed/deadline values are
 * rendered; commands, arguments, environment and raw output never reach the
 * shared widget. Every UI interaction is best-effort and non-blocking:
 * failures are swallowed and never affect the launched command or its result.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
export declare const PROGRESS_WIDGET_KEY = "pi-forge-shell-progress";
export declare const PROGRESS_WIDGET_PLACEMENT: "aboveEditor";
export declare const SLOW_CALL_THRESHOLD_MS = 1000;
export declare const PROGRESS_REFRESH_MS = 1000;
export type ProgressKind = "search" | "ordinary" | "build";
export interface ProgressInfo {
    id: string;
    kind: ProgressKind;
    seconds: number;
    worker?: string;
    scope?: string;
    background?: boolean;
}
export interface ProgressHandle {
    output: () => void;
    stop: () => void;
}
export interface ProgressEntryView {
    id: string;
    kind: ProgressKind;
    seconds: number;
    worker?: string;
    scope?: string;
    background?: boolean;
    startedAt: number;
    outputSeen: boolean;
}
/** Convert a scope into a display-safe relative path; never expose absolute paths. */
export declare function sanitizeProgressScope(raw: unknown, cwd?: unknown): string | undefined;
/** Sanitize a worker attempt label for shared display (never used as identity). */
export declare function sanitizeProgressWorker(raw: unknown): string;
/** Render safe summary lines for active slow calls (English default, Chinese opt-in). */
export declare function renderProgressLines(entries: readonly ProgressEntryView[], now: number): string[] | undefined;
export declare function startProgress(ctx: ExtensionContext, info: ProgressInfo): ProgressHandle;
/**
 * Bind main-session grep/find tool events once from extension-main. Handlers
 * are synchronous, guarded, scoped to the event's own session host, and never
 * throw into the host. Forge search off means native tools run: no Forge
 * budget exists, so nothing is displayed for them.
 */
export declare function bindProgress(pi: ExtensionAPI): void;
/** Test-only reset; production code never calls this. */
export declare function __resetProgressForTests(): void;
