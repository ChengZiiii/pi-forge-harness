/**
 * workers-widget.ts — Read-only RPC worker summary (`pi-forge-workers`).
 *
 * Shows active Forge subagents for the current main RPC session as plain text
 * lines above the editor. Only the host session's registered active records
 * are counted; the projection never mutates records or triggers business
 * actions. TUI/print/json sessions are untouched.
 */
export declare const WORKERS_WIDGET_KEY = "pi-forge-workers";
export declare const WORKERS_WIDGET_PLACEMENT: "aboveEditor";
export declare const WORKERS_REFRESH_MS = 1000;
export type WorkerStatus = "running" | "queued";
export interface WorkerSourceRecord {
    id?: unknown;
    type?: unknown;
    status?: unknown;
    startedAt?: unknown;
    spawnedAt?: unknown;
}
/** Raw value copies used by the pure projection/sort/render functions. */
export interface ActiveWorker {
    id: string;
    type: unknown;
    status: WorkerStatus;
    startedAt: unknown;
    spawnedAt: unknown;
}
export interface WorkersSnapshot {
    project: string;
    sessionId: string;
    workers: ActiveWorker[];
}
export interface WorkersProjectionInput {
    ctx: unknown;
    records: readonly WorkerSourceRecord[];
    owns: (id: string, ctx: unknown) => boolean;
}
export interface WorkersManagerLike {
    listAgents(): readonly WorkerSourceRecord[];
    ownsAgent(id: string, ctx: unknown): boolean;
}
export interface WorkersWidgetDeps {
    manager: WorkersManagerLike;
    now?: () => number;
    log?: (message: string, meta?: Record<string, unknown>) => void;
}
/**
 * Pure read-only snapshot: validates project/session identity, copies raw
 * active record fields, and excludes anything not owned by this session.
 */
export declare function buildWorkersSnapshot(input: WorkersProjectionInput): WorkersSnapshot | undefined;
/** Allow only short, safe role names; otherwise fall back to a neutral label. */
export declare function sanitizeWorkerRole(raw: unknown): string;
/** Floor elapsed seconds; invalid start => `--:--`, negative => zero. */
export declare function formatWorkerDuration(startedAt: unknown, now: number): string;
/** Stable ordering: running first by startedAt, then queued by spawnedAt. */
export declare function sortActiveWorkers(workers: readonly ActiveWorker[]): ActiveWorker[];
/** Render up to five plain-text lines, or `undefined` when nothing is active. */
export declare function renderWorkersLines(workers: readonly ActiveWorker[], now: number): string[] | undefined;
export declare class WorkersWidget {
    private readonly deps;
    private closed;
    private generation;
    private binding;
    private readonly now;
    constructor(deps: WorkersWidgetDeps);
    /** Bind or refresh the host session; only qualifying RPC main sessions start a timer. */
    bind(ctx: unknown): void;
    /** Event notification: coalesced into the next periodic sample, never sent immediately. */
    update(): void;
    private schedule;
    private isStillValid;
    private releaseBinding;
    private sampleAndSend;
    private log;
    /** Idempotent release: invalidate generation, stop timers, withdraw once. */
    dispose(): void;
}
