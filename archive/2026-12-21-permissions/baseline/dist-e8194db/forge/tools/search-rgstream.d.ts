import type { SearchMatch } from "./search-types.js";
/** Fixed in-flight rgfeed window (review round 4): chunks beyond the window
 * wait in a bounded backlog and the stdout flow is PAUSED — the event bytes
 * are never all queued as messages. */
export declare const RG_FEED_WINDOW = 8;
/** Hard bound on the backlog (a wedged worker that never acks fails the
 * stream instead of buffering without limit). */
export declare const RG_FEED_BACKLOG_LIMIT = 256;
export interface RgJsonStreamSeams {
    /** Small lines parse inline (historical mapping). */
    parseInline(line: string): SearchMatch | null;
    /** Engine-unique stream id (concurrent greps never share state). */
    openStream(): number;
    /** Feed one chunk of an oversized event. The first call carries
     * open=true, the last last=true and resolves with the row. */
    extract(id: number, chunk: Buffer | null, last: boolean, open: boolean): Promise<SearchMatch | null>;
    /** Release the worker-side stream context (dispose/disconnect paths).
     * Fire-and-forget: the host session is already dead when this runs; the
     * implementation never blocks and carries its own rejection handling. */
    cancel?(id: number): void | Promise<void>;
}
export interface RgJsonStream {
    /** Feed one raw stdout chunk. `flow` pauses/resumes the child's stdout
     * when the worker feed window is saturated (real backpressure — the 73 MB
     * of a giant event is never queued as messages). */
    push(chunk: Buffer, flow?: {
        pause(): void;
        resume(): void;
    }): void;
    /** Flush the trailing partial line (runRg calls this on close, before the
     * run settles). */
    endStream(): void;
    /** Await every in-flight extraction and return the collected rows.
     * Rejects when the worker died mid-stream (loud, never partial-as-success). */
    finish(): Promise<SearchMatch[]>;
    /** Drain without surfacing errors (engine-switch paths). */
    dispose(): Promise<void>;
}
export declare function createRgJsonStream(seams: RgJsonStreamSeams): RgJsonStream;
