import { type TodoSnapshot } from "./index.js";
export declare const TODO_WIDGET_KEY = "pi-forge-todos";
export declare const TODO_WIDGET_PLACEMENT: "aboveEditor";
export interface TodoRuntimeView {
    state: string;
    epoch: number;
    sessionId?: string;
    ledgerOpen: boolean;
    reason?: string;
}
export interface TodoControllerDeps {
    status(): TodoRuntimeView;
    isReady(): boolean;
    isCurrent(epoch: number): boolean;
    getMode(sessionId: string): {
        mode: string;
        epoch?: number;
    };
    log?(message: string, meta?: Record<string, unknown>): void;
}
export interface TodoToolOutcome {
    isError: boolean;
    text: string;
    details: unknown;
}
export declare class TodoController {
    private readonly deps;
    private bound;
    private snapshot;
    private blockedReason;
    private conflictReason;
    private dirty;
    private generation;
    private widgetCtx;
    private widgetActive;
    private widgetIsFactory;
    private widgetSnapshot;
    private tuiRef;
    constructor(deps: TodoControllerDeps);
    setConflict(reason: string | undefined): void;
    getConflict(): string | undefined;
    getSnapshot(): TodoSnapshot | undefined;
    getBlockedReason(): string | undefined;
    /**
     * Pi creates a fresh extension context object per event, so widget ownership
     * is keyed by the live session/UI/mode rather than object reference.
     */
    private sameWidgetOwner;
    /** Bind to a session and restore the snapshot from its current branch. */
    bindSession(ctx: any, options?: {
        notifyDiagnostics?: boolean;
    }): void;
    /** Re-read the current branch after visible commits, branch moves or compaction. */
    reconcile(ctx: any): void;
    handleTurnEnd(event: any, ctx: any): void;
    handleAgentSettled(ctx: any): void;
    shutdown(ctx?: any): void;
    executeTool(rawParams: unknown, ctx: any, signal?: AbortSignal): TodoToolOutcome;
    /** Read-only `/todos`: never mutates the list, mode, widget or session. */
    handleCommand(ctx: any): Promise<void>;
    private readForDisplay;
    private recover;
    private applyRecovery;
    private checkToolAllowed;
    private refreshWidget;
    private withdrawWidget;
}
