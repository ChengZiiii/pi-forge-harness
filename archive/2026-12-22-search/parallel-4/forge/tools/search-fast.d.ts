export interface FastInfo {
    isDirectory(): boolean;
    isFile(): boolean;
    isSymbolicLink(): boolean;
    size?: number;
    ino?: bigint;
    dev?: bigint;
}
export interface FastBaseSeams {
    stat(path: string): Promise<FastInfo>;
    realpath(path: string): Promise<string>;
    read(path: string, info: FastInfo): Promise<Buffer>;
}
export interface FastSearchOptions {
    base: FastBaseSeams;
    signal: AbortSignal;
    check: () => void;
    /** Explicit override; default comes from PI_FORGE_SEARCH_FAST !== "0". */
    enabled?: boolean;
}
export interface FastPathStats {
    statCalls: number;
    statBatches: number;
    realpathCalls: number;
    realpathBatches: number;
    readBatches: number;
    readFiles: number;
    readBytes: number;
}
export interface FastPathSnapshot {
    fastPath: "active" | "fallback";
    fastPathReason?: string;
    fastPathReader?: "windows-native" | "js" | "mixed";
    fastPathStats: FastPathStats;
}
export interface FastSearchSeams {
    stat(path: string): Promise<FastInfo>;
    realpath(path: string): Promise<string>;
    read(path: string, info: FastInfo): Promise<Buffer>;
    snapshot(): FastPathSnapshot;
    /** Resolves when every worker request issued by this seam has a response. */
    drain(): Promise<void>;
    /** Cancels outstanding work, removes listeners and returns the final snapshot. */
    dispose(): FastPathSnapshot;
}
/** Number of resident worker threads in the bounded pool. */
export declare const FAST_SEARCH_WORKERS = 4;
/** First/any coalesced batch at or above this size activates the fast path. */
export declare const FAST_ACTIVATION_BATCH = 16;
/** Cumulative metadata/read requests that activate even across tiny dirs. */
export declare const FAST_ACTIVATION_TOTAL = 64;
/** Idle workers are released after this grace period (prevents reload leaks). */
export declare const FAST_IDLE_RELEASE_MS = 2000;
/** Per-file cap, mirrored from search-js MAX_FILE_BYTES. */
export declare const FAST_MAX_FILE_BYTES: number;
/** Reversible environment switch; default enabled. */
export declare function fastSearchEnabled(override?: boolean): boolean;
export declare function createFastSearchSeams(options: FastSearchOptions): FastSearchSeams;
