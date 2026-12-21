export type TerminalKind = "succeeded" | "failed" | "interrupted";
export type CorrelationResult = {
    readonly status: "matched";
    readonly executionKey: string;
    readonly seq: number;
} | {
    readonly status: "reduced";
    readonly reason: string;
} | {
    readonly status: "timeout";
};
export type TerminalNotice = {
    sessionID: string;
    kind: TerminalKind;
    executionKey: string | null;
    seq: number;
    reliable: boolean;
};
export type DeletedNotice = {
    sessionID: string;
    seq: number;
};
export declare class ExecutionCorrelator {
    private sessions;
    private waiters;
    private terminals;
    private deletions;
    private disconnected;
    private state;
    registerPending(sessionID: string, messageID: string): void;
    private lookup;
    correlate(sessionID: string, messageID: string, timeoutMs?: number): Promise<CorrelationResult>;
    observe(event: unknown): void;
    private settle;
    onTerminal(cb: (notice: TerminalNotice) => void): void;
    onDeleted(cb: (notice: DeletedNotice) => void): void;
    diagnostic(id: string): {
        reduced: boolean;
        reason: string | null;
    };
    abortAll(reason: string): void;
}
