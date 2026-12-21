import { ExecutionCorrelator, type DeletedNotice, type TerminalNotice } from "./event-correlator.js";
/** The subset of ComputerSession the manager may touch (structural seam). */
export type OwnerLike = {
    invalidateTarget(): void;
    lifecycleActive?: boolean;
    restarted: boolean;
    restartReason: "crash" | "session-ended";
};
/** The transport owner the manager drives through the same FIFO slot. */
export type BackendLike = {
    call(tool: string, args: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
    /** Non-blocking liveness for the close path (false ⇒ no end_session wait). */
    isAlive(): boolean;
    kill(): void;
};
export type OwnerRecord = {
    readonly sessionID: string;
    /** Plugin-owned driver label (never a raw prompt / model-supplied value). */
    readonly label: string;
    readonly handle: OwnerLike;
    /** Execution key owning the admitted backend lifecycle; set by admission only. */
    activeExecution: string | null;
    latestAdmittedSeq?: number;
};
export type AdmitOptions = {
    /** Host/tool cancellation (v1 ctx.abort or v2 ctx.signal, 或 {aborted}). */
    signal?: {
        readonly aborted: boolean;
    };
    /** Queue admission bound; default 30_000 ms (spec: computer-use). */
    queueTimeoutMs?: number;
};
/** Explicit operation lease: the token a queued work fn receives; nested
 * session calls carrying THE SAME object skip re-queueing. No shared
 * counter — a second concurrent operation can never reuse the first's slot. */
export type OperationLease = {
    readonly id: number;
};
export type ManagerDeps = {
    now?: () => number;
    log?: (line: string) => void;
};
export declare class LifecycleManager {
    readonly correlator: ExecutionCorrelator;
    legacyEvents: boolean;
    private deletedOwners;
    private owners;
    private items;
    private pumping;
    private tombstones;
    private pendingCleanup;
    private retiredOwners;
    private state;
    private closePromise;
    private leaseSeq;
    private readonly now;
    private readonly log;
    private cleanupFindings;
    private reportCleanup;
    private readonly backend;
    constructor(backend: BackendLike | null, deps?: ManagerDeps);
    /** Per-host-session owner record; missing/empty id ⇒ null (fail closed). */
    ensureOwner(sessionID: string | undefined, handle: OwnerLike): OwnerRecord | null;
    owner(sessionID: string | undefined): OwnerRecord | null;
    /** Register the execution ticket BEFORE the permission wait (D3). */
    registerExecution(sessionID: string | undefined, messageID: string | undefined): void;
    isTombstoned(executionKey: string): boolean;
    /**
     * Admit a COMPLETE tool operation (resolve → action → capture_after) into
     * the global FIFO slot. Permission waits happen OUTSIDE, before calling
     * this. Correlation gates admission (no join ⇒ fail closed, no dispatch);
     * inside the slot the tombstone/owner state is rechecked, an older active
     * execution is retired first, and the work receives an explicit lease.
     */
    admit<T>(sessionID: string | undefined, messageID: string | undefined, work: (lease: OperationLease) => Promise<T>, opts?: AdmitOptions): Promise<T>;
    /** One directly-serialized MCP request (standalone `call` path). */
    enqueueDirect<T>(run: () => Promise<T>, cleanup?: boolean): Promise<T>;
    /** The lease currently held inside the slot (nested calls match by it). */
    currentLease(): OperationLease | null;
    private inSlotLease;
    handleTerminal(notice: TerminalNotice): void;
    handleDeleted(notice: DeletedNotice): void;
    /** Duplicate cleanup coalesces per owner/execution (FIFO, no starvation). */
    private enqueueOwnerCleanup;
    /** Idempotent: every caller awaits the same close outcome. One 10s bound. */
    close(deadlineMs?: number): Promise<void>;
    private doClose;
    /** Support surface: correlator + lifecycle state for diagnostics. */
    diagnostic(sessionID: string | undefined): {
        state: "OPEN" | "CLOSING" | "CLOSED";
        reduced: boolean;
        reason: string | null;
        cleanupFindings: string[];
    };
    private runInsideSlot;
    private expectJoin;
    private dropItem;
    private pump;
}
