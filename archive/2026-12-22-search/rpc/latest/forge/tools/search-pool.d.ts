export interface ScanLimiter {
    /** Queue one job; resolves when the job settles successfully, REJECTS with
     * the job's error otherwise (a query error like an invalid regex must keep
     * its historical semantics: it terminates the search, not silently). */
    run(job: () => Promise<void>): Promise<void>;
    /** Resolve when every queued/running job of THIS call has settled. */
    drain(): Promise<void>;
    /** Stop admitting new jobs; queued jobs settle immediately WITHOUT running;
     * running jobs keep running (the walker stops queueing). Safe twice. */
    stop(): void;
    /** True once stop() was called (the walker checks between entries). */
    readonly stopped: boolean;
}
export declare function createScanLimiter(perCall?: number, processWide?: number): ScanLimiter;
/** Fixed per-call concurrency cap (probe-selected: P1 measured flat server
 * responsiveness at this shape; keep it small and fixed — never per-file). */
export declare const SEARCH_SCAN_CONCURRENCY = 4;
/** Fixed process-wide budget shared by ALL concurrent searches on this host
 * instance (a parallel search burst cannot multiply the per-call cap). */
export declare const SEARCH_PROCESS_SCAN_BUDGET = 32;
/** Fixed process-wide cap on CONCURRENT engine children (rg spawns). */
export declare const ENGINE_GLOBAL_LIMIT = 8;
export declare function acquireEngineSlot(signal?: AbortSignal): Promise<void>;
export declare function releaseEngineSlot(): void;
