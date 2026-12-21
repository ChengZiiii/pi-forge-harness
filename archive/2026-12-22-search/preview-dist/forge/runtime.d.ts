/**
 * Forge runtime state machine.
 *
 * Owns readiness/fencing for the Forge capability set. The extension registers
 * tools/commands lazily but must not dispatch work, execute workflows, schedule
 * jobs, or touch SQLite until a session has acquired durable control and the
 * runtime has reached `ready`. Failures degrade instead of tearing down Pi.
 */
export type ForgeRuntimeState = "disabled" | "initializing" | "ready" | "degraded" | "stopping" | "stopped";
export interface ForgeRuntimeStatus {
    state: ForgeRuntimeState;
    enabled: boolean;
    epoch: number;
    sessionId?: string;
    project?: string;
    dataRoot?: string;
    runId?: string;
    owner?: string;
    generation?: number;
    ledgerOpen: boolean;
    reason?: string;
    updatedAt: number;
}
export declare class ForgeRuntime {
    private state;
    private epoch;
    private sessionId?;
    private project?;
    private dataRoot?;
    private runId?;
    private owner?;
    private generation?;
    private ledgerOpen;
    private reason?;
    private updatedAt;
    private readonly listeners;
    /** Whether the master switch allows Forge to initialize. */
    static enabled(env?: NodeJS.ProcessEnv): boolean;
    getState(): ForgeRuntimeState;
    getEpoch(): number;
    isReady(): boolean;
    isDegraded(): boolean;
    getReason(): string | undefined;
    status(): ForgeRuntimeStatus;
    onChange(listener: (status: ForgeRuntimeStatus) => void): () => void;
    private setState;
    /** Start an initialization epoch. Any earlier epoch becomes stale immediately. */
    begin(sessionId: string, project: string, dataRoot: string): number;
    /** Confirm an initialization step still belongs to the current epoch. */
    assertEpoch(epoch: number): void;
    bind(epoch: number, binding: {
        runId: string;
        owner: string;
        generation: number;
        ledgerOpen?: boolean;
    }): void;
    markReady(epoch: number): boolean;
    /** Mark the runtime unusable without throwing into Pi; fences all dispatch. */
    degrade(reason: string, epoch?: number): void;
    beginStopping(epoch?: number): void;
    markStopped(): void;
    /** A degraded/stopped runtime never silently resumes without a new begin(). */
    resetDisabled(): void;
    canDispatch(): {
        ok: boolean;
        reason?: string;
    };
    assertDispatchable(): void;
    isCurrent(epoch: number): boolean;
}
