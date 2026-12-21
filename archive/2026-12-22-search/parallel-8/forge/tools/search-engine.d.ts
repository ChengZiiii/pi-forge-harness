import { type ChildProcess, type SpawnOptions } from "node:child_process";
export interface RgRunResult {
    status: number | null;
    stdout: string;
    stderr: string;
    error?: Error;
    /** Set when the streaming consumer asked for an early stop: the rows it
     * kept are authoritative; status/stdout are intentionally empty. */
    earlyStop?: boolean;
}
export interface RgRunOptions {
    /** Per-spawn deadline (historical spawnSync timeout: 10000ms). */
    timeoutMs?: number;
    /** stdout+stderr retention cap (historical spawnSync maxBuffer). Only
     * applies when NOT streaming; a streaming consumer owns its own bounds. */
    maxBufferBytes?: number;
    /** Abort signal: the child is killed immediately; the wiring settles the
     * search itself from the same signal (never a fake success). */
    signal?: AbortSignal;
    /** wiring hook — the caller tracks children so abort/timeout kills every
     * in-flight engine process for THIS search (stop-the-blocker). */
    onChild?: (child: ChildProcess) => void;
    /** STREAMING consumer: called per raw stdout chunk (bytes, may split
     * UTF-8 sequences anywhere). `flow` pauses/resumes the child's stdout —
     * a consumer whose downstream is bounded (fixed in-flight window) pauses
     * instead of queueing unbounded bytes. Return true to stop early — the
     * child is killed (TERM → KILL escalation → bounded settle) and the result
     * carries earlyStop with empty stdout/status 0. When set, runRg does NOT
     * retain stdout (no E_RANGE from the historical retention cap). */
    onStdoutData?: (chunk: Buffer, flow: {
        pause(): void;
        resume(): void;
    }) => boolean | void;
    /** STREAMING consumer: called once after the child closed, BEFORE the run
     * settles — flush a trailing partial line here (it is never dropped). */
    onStdoutEnd?: () => void;
    /** Engine-lease release (review round 5): invoked EXACTLY ONCE per run —
     * synchronously when NO child was ever spawned (pre-spawn abort / spawn
     * throw), otherwise at the child's CLOSE (not at the bounded settle). A
     * slot must never be handed back while the child is unconfirmed: the
     * global engine gate counts REAL children (≤8 at every instant). The
     * caller settles bounded and may return long before this fires. */
    releaseOnClose?: () => void;
    /** Test seam. */
    spawnFn?: (command: string, args: readonly string[], options?: SpawnOptions) => ChildProcess;
}
export declare function runRg(binary: string, args: readonly string[], input: Buffer, options?: RgRunOptions): Promise<RgRunResult>;
export interface ByteLineSplitter {
    /** Feed one raw stdout chunk. Returns true when the consumer asked for an
     * early stop (complete this line, then stop feeding). */
    push(chunk: Buffer): boolean;
    /** Flush the trailing partial line (call once after the child closed).
     * Returns true when the consumer asked for an early stop. */
    flush(): boolean;
}
/**
 * Splits rg stdout into LINES at the byte level: multi-byte UTF-8 sequences
 * split across chunks are never mangled (whole lines are buffered as bytes
 * and decoded only when complete), and a trailing line without its newline
 * is delivered by flush().
 *
 * Streaming mode (review round 4): a legal dense line's `--json` event can
 * exceed any fixed buffer (1.4 MB line → ~73 MB event), so a line growing
 * past `inlineMaxBytes` is handed to `onOversizedChunk` incrementally — the
 * buffered prefix once, then each raw piece, then `(empty, true)` at the
 * newline — and is never accumulated on this side. The consumer owns the
 * bounded extraction (fixed window into the worker). Without a streaming
 * consumer the historical loud guard applies (a line past maxLineBytes
 * throws; it is never silently truncated).
 */
export declare function createByteLineSplitter(onLine: (line: string) => boolean | void, opts?: {
    maxLineBytes?: number;
    inlineMaxBytes?: number;
    onOversizedChunk?: (chunk: Buffer, last: boolean) => void;
}): ByteLineSplitter;
export interface ReadBoundedOpen {
    /** node:fs/promises open (test seam). */
    (path: string, flags: string): Promise<{
        stat(options: {
            bigint: true;
        }): Promise<{
            isFile(): boolean;
            size: bigint;
            ino: bigint;
            dev: bigint;
        }>;
        read(buffer: Buffer, offset: number, length: number, position: number): Promise<{
            bytesRead: number;
        }>;
        close(): Promise<void>;
    }>;
}
export interface ReadBoundedSeams {
    open: ReadBoundedOpen;
    realpath(path: string): Promise<string>;
}
/**
 * Read one search target by its ACTUAL size within the per-file cap (never a
 * fixed oversized buffer), preserving the read identity protocol: open →
 * before fstat (+realpath) → read → after fstat (+realpath) → identity must
 * match or the search fails loudly ("Search target changed"). An over-cap
 * file returns the cap+1 sentinel buffer exactly like the sync seam did, so
 * the existing oversized-skip disclosure downstream is unchanged.
 */
export declare function readBounded(seams: ReadBoundedSeams, path: string, maxBytes: number, expected?: {
    ino?: bigint;
    dev?: bigint;
}, check?: () => void): Promise<Buffer>;
