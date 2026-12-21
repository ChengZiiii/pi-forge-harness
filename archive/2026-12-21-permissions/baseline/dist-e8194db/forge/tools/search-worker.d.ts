import { Worker } from "node:worker_threads";
import type { SearchInput, SearchMatch } from "./search-types.js";
/** Per-run deadline for the worker branch (grep kind): a wedged worker is
 * terminated and the query fails explicitly (never a silent skip). */
export declare const JS_GREP_WORKER_DEADLINE_MS = 10000;
/** Fixed cap on tests per postMessage (review round 4): a directory's
 * entries×rules matrix crosses to the worker in bounded messages, never as
 * one million-object payload. */
export declare const MATCH_BATCH_MESSAGE_TESTS = 512;
export interface JsGrepRunOptions {
    /** grep-kind deadline (terminate a wedged worker and reject). */
    workerDeadlineMs?: number;
    signal?: AbortSignal;
    /** Receives skip disclosures — the caller surfaces them in the result. */
    onNotice?: (notice: string) => void;
}
export interface MatchTest {
    /** Pre-compiled regex SOURCE (host compiled it with its own converter). */
    src: string;
    flags: string;
    subject: string;
}
/**
 * One runner per search call: lazily starts the worker, runs its tasks
 * SERIALLY through it, and is terminated in the caller's finally (and on
 * abort) so no worker or pending task outlives the search. Serialization is
 * the collateral-isolation mechanism: a deadline can only ever hit the task
 * that owns the worker, and a deadline counts from that task's own start.
 * A deadline-wedged worker is RECYCLED (killed, respawned for the next
 * task); a terminated engine (abort, search end) never respawns.
 */
export declare class JsGrepEngine {
    private worker;
    private unavailable;
    private terminated;
    private seq;
    private readonly pending;
    private chain;
    /** Open oversized-line extraction streams (review round 4): ids are
     * engine-unique so concurrent greps never share worker-side state, and a
     * recycle/terminate drops every stream — feeding a dead stream fails
     * loudly instead of re-parsing mid-event on a fresh worker. */
    /** Live extraction streams: id → worker GENERATION it was opened on
     * (review round 5 rework). The task-start check is POSITIVE — a queued
     * feed runs only when its id is still registered AND the current worker
     * is the same generation the stream was opened on. */
    private readonly streams;
    /** EXPLICITLY cancelled ids (review round 5): their queued feeds skip
     * SILENTLY (dispose semantics) — and the marker SURVIVES a recycle until
     * the queued tasks are drained, so a fresh generation can never resurrect
     * them. Distinct from a LOST generation (no explicit cancel): those
     * queued feeds reject LOUDLY so a live stream can never finish as a
     * silent 0-row success. */
    private readonly cancelledStreams;
    private workerGen;
    private streamSeq;
    /** Test seam: return null to force the worker-unavailable branches. */
    private readonly workerFactory;
    constructor(workerFactory?: (() => Worker | null) | null);
    /** Open a bounded extraction stream; the returned id travels with every
     * rgfeed chunk. The id is bound to the CURRENT worker generation. */
    openRgStream(): number;
    private ensureWorker;
    /** Kill the worker and settle every pending task as failed, but let the
     * NEXT task respawn (deadline/transport recovery — one pathological file
     * must not blind the rest of the search). Idempotent. */
    private shutdown;
    private recycle;
    /** Kill the worker permanently: no task may dispatch (or respawn) after a
     * terminate — abort and search-end own this path. Idempotent. */
    terminate(): Promise<unknown>;
    /** All matcher deadlines reject: no dead engine may return a false negative. */
    private dispatch;
    /** Run one jsGrep request on the worker. Resolves with matches; engine failures
     * reject or give the caller an explicit failure notice, never a false miss. An
     * aborted signal resolves empty — the walker observes the same signal and
     * settles the search as aborted. Invalid regex keeps the historical
     * query error. */
    run(bytes: Buffer, input: SearchInput, options?: JsGrepRunOptions): Promise<SearchMatch[]>;
    private runGrep;
    /** Run pre-compiled regex tests (glob/include/ignore batches) on the
     * worker, split into FIXED-SIZE messages (review round 4: a directory's
     * entries×rules matrix may hold hundreds of thousands of tests — the
     * postMessage payload is bounded, never one giant message). THROWS when
     * the worker is unavailable/terminated or the task wedges past the worker
     * deadline — the caller treats that as filtering-unavailable (over-
     * inclusive, disclosed), never a host-regex fallback. */
    matchBatch(tests: MatchTest[]): Promise<boolean[]>;
    /** Feed one chunk of an oversized rg --json event into the worker's
     * incremental extractor (stream id from openRgStream). The FIRST call must
     * carry open=true (creates the worker-side state); the LAST call resolves
     * with the extracted row (null for non-match events). A stream whose
     * worker was recycled/terminated is DEAD: feeding it fails loudly — a
     * fresh worker must never re-parse a half-consumed event. */
    rgFeed(id: number, chunk: Buffer | null, last: boolean, open?: boolean): Promise<SearchMatch | null>;
    /** Release a stream's worker-side extractor context (dispose paths): the
     * buffered partial-event state in EXTRACTS must not survive a cancelled
     * stream. The id is invalidated SYNCHRONOUSLY (queued feeds skip at task
     * start); the context cleanup is posted in the BACKGROUND on the serial
     * chain — a wedged worker's cleanup settles at its own deadline and its
     * rejection is handled here, so it can never surface or poison the chain.
     * This method never blocks the caller. */
    rgStreamCancel(id: number): void;
    /** Parse ONE oversized rg --json line off-loop. Returns the result row
     * (null for non-match events). THROWS when the worker is unavailable or
     * the task wedges past the worker deadline. */
    parseRgLine(line: string): Promise<SearchMatch | null>;
}
