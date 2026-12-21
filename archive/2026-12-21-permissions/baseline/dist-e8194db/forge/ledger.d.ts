export type Claim = {
    path: string;
    mode: "read" | "write" | "exclusive";
};
export type RunScope = {
    runId: string;
    project: string;
    parentSession: string;
};
export type Reservation = {
    runId: string;
    taskId: string;
    attempt: number;
    dispatchId: string;
    generation: number;
    requestId?: string;
    requestDigest?: string;
};
/** Current durable schema version. Version 0 is an unversioned legacy ledger. Version 2 adds bidirectional message audit and continuation claims. */
export declare const LEDGER_SCHEMA_VERSION = 2;
/** Resolve existing ancestors so symlinks and Windows aliases share a lock namespace. */
export declare function canonicalClaimPath(input: string): string;
/** Stable per-session run identity shared by runtime and durable handoff. */
export declare function runIdFor(project: string, sessionId: string): string;
export type LedgerOptions = {
    migrationBackupPath?: string;
    migrationFault?: string;
    now?: () => number;
};
export type DecisionInput = {
    decisionId: string;
    workflowId: string;
    action: string;
    scope: string;
    digest: string;
    shownVersion: string;
    session: string;
    source: string;
    expiresAt?: number;
};
/** All participants must use the same database. No expiry implies no unsafe lock stealing. */
export declare class ForgeLedger {
    private db;
    private controls;
    private version;
    private diagnosticOnly;
    private migrationBackup?;
    private nowFn;
    constructor(filename: string, options?: LedgerOptions);
    private applySchema;
    private writeSchemaVersion;
    private repairWakes;
    /** Read-only schema diagnostics, including unsupported future versions. */
    schemaDiagnostics(): Readonly<{
        version: number;
        supportedVersion: number;
        readOnly: boolean;
        migrationBackup: string | null;
    }>;
    private writable;
    close(): void;
    private now;
    workflowBind(runId: string, generation: number, session: string, object: string, state: string): void;
    workflowReplace(runId: string, generation: number, session: string, object: string, expectedState: string, state: string): void;
    /** Atomically transfer a workflow object to the target session's stable run. */
    handoffWorkflow(runId: string, generation: number, session: string, object: string, expectedState: string, targetSession: string, state: string, evidence?: string, options?: {
        fault?: string;
    }): void;
    /** Stable workflow metadata for project/object and historical transfer lineage. */
    workflowIdentity(runId: string, session: string, object: string): Readonly<{
        workflow_id: string;
        state_version: number;
        created_at: number | null;
        updated_at: number | null;
    }> | undefined;
    workflowTransfers(workflowId: string): ReadonlyArray<Record<string, unknown>>;
    private hasTransferChain;
    workflowScope(runId: string, generation: number, session: string): RunScope;
    workflowSnapshot(runId: string, generation: number, session: string): string[];
    /** Bounded read-only snapshot for overview summaries: checks size before loading rows. */
    workflowSnapshotBounded(runId: string, generation: number, session: string, limits: {
        maxObjects: number;
        maxBytes: number;
    }): string[];
    private controller;
    acquireControl(runId: string, owner: string): number;
    releaseControl(runId: string, owner: string, generation: number): void;
    /** Only after independent verification that the previous controller cannot act. */
    recoverControl(runId: string, expectedOwner: string, expectedGeneration: number, newOwner: string, evidence: string): number;
    private settleConsumedWakes;
    queueWake(runId: string, generation: number, wakeId: string): boolean;
    claimWake(runId: string, generation: number, wakeId: string): boolean;
    settleWake(runId: string, generation: number, wakeId: string): boolean;
    /** Return a claim to pending when the controller cannot yet act. */
    releaseWake(runId: string, generation: number, wakeId: string): boolean;
    /** Persist the observed/diagnostic reason for a pending or claimed wake. */
    setWakeReason(runId: string, generation: number, wakeId: string, reason: string | null): boolean;
    /** Durable wake diagnostics, including ambiguous/claimed deliveries awaiting observation. */
    wakeDiagnostics(runId: string): ReadonlyArray<{
        wakeId: string;
        state: "pending" | "claimed" | "settled";
        generation: number | null;
        reason: string | null;
    }>;
    getWake(runId: string, wakeId: string): Readonly<{
        state: "pending" | "claimed" | "settled";
        generation: number | null;
    }> | undefined;
    pendingWakes(runId: string): string[];
    claimedWakes(runId: string): string[];
    defineTask(runId: string, generation: number, taskId: string, definition: string): void;
    getTask(runId: string, taskId: string): string | undefined;
    checkpoint(runId: string, generation: number, taskId: string, checkpointId: string, value: string): void;
    getCheckpoint(runId: string, taskId: string, checkpointId: string): string | undefined;
    private tx;
    private row;
    private current;
    createRun(scope: RunScope): void;
    /** Open a session's stable run without stealing an existing controller. */
    openRun(scope: RunScope): number;
    advanceGeneration(runId: string, expected: number): number;
    /** Persist a queued request intent before any attempt or file claim exists. */
    queueRequest(runId: string, generation: number, input: {
        requestId: string;
        digest: string;
        taskId: string;
        reason?: string;
    }): Readonly<{
        requestId: string;
        state: string;
        dispatchId: string | null;
        created: boolean;
    }>;
    getRequest(runId: string, requestId: string): Readonly<Record<string, unknown>> | undefined;
    private updateRequestState;
    /** Persist a terminal/wait state for a request intent under current control. */
    transitionRequest(runId: string, generation: number, requestId: string, state: string, reason?: string): Readonly<Record<string, unknown>>;
    reserve(identity: Reservation, claims: Claim[], scope?: {
        workspaceRoot?: string;
        unknownWrite?: boolean;
        autoTask?: boolean;
    }): void;
    bind(dispatchId: string, generation: number, childId: string): void;
    start(dispatchId: string, generation: number): void;
    /** Only call when execution is provably not dispatched. */
    notStarted(dispatchId: string, generation: number): void;
    recordResult(dispatchId: string, generation: number, childId: string, receiptId: string, result: string): boolean;
    pending(runId: string): Array<{
        receipt_id: string;
        dispatch_id: string;
        result: string;
    }>;
    /** Read a committed result regardless of delivery acknowledgement. */
    receiptForDispatch(runId: string, dispatchId: string): string | undefined;
    pendingReceipt(runId: string, receiptId: string): string | undefined;
    ack(receiptId: string, runId: string): boolean;
    /** Validate a current controller against an attempt, including a transferred historical attempt. */
    private authorizeAttempt;
    accept(dispatchId: string, generation: number, evidence: string[], controllerRunId?: string): void;
    /** Caller must have independently verified actual writes have stopped. */
    confirmStopped(dispatchId: string, evidence?: string, controllerRunId?: string, generation?: number): void;
    observeUnknown(dispatchId: string, now?: number): "unknown" | "blocked";
    /** Persist uncertainty without changing receipt state; elapsed time never unlocks a claim. */
    retainForObservation(dispatchId: string, reason: string, now?: number): void;
    /** Enumerate only this controlled run's unresolved durable observations. */
    pendingObservationIds(runId: string): string[];
    /** Bounded reconciliation poll, also available after reopening the ledger. */
    observation(dispatchId: string, now?: number): {
        state: "unknown" | "blocked";
        reason: string;
        claims: Claim[];
        recovery: string;
    };
    /** Persist an idempotent decision keyed by workflow, version, digest and trusted source. */
    recordDecision(runId: string, generation: number, input: DecisionInput): Readonly<{
        created: boolean;
        decisionId: string;
    }>;
    /** Consume a decision at most once, revalidating workflow/version/digest/session under current control. */
    consumeDecision(runId: string, generation: number, decisionId: string, expected: {
        workflowId: string;
        action: string;
        digest: string;
        shownVersion: string;
        session: string;
    }): boolean;
    getDecision(decisionId: string): Readonly<Record<string, unknown>> | undefined;
    setSessionMode(runId: string, generation: number, mode: "normal" | "plan", selectedObject?: string): Readonly<{
        mode: string;
        epoch: number;
    }>;
    getSessionMode(project: string, session: string): Readonly<{
        mode: string;
        epoch: number;
    }> | undefined;
    /** Full explicit-mode row; invalid/corrupt stored values are surfaced, never inferred from drafts. */
    getSessionModeRecord(project: string, session: string): Readonly<{
        mode: string;
        epoch: number;
        selectedObject?: string;
        corrupt: boolean;
    }> | undefined;
    /** Verify that the current controller may settle a historical attempt through a verified transfer chain. */
    canControlAttempt(dispatchId: string, controllerRunId: string, generation: number): boolean;
    /** Read a receipt for a historical attempt through a verified transfer chain. */
    receiptForHistoricalAttempt(dispatchId: string, controllerRunId: string, generation: number): string | undefined;
    getAttempt(dispatchId: string): Readonly<Record<string, unknown>>;
    /** Read-only run/control metadata for diagnostics. */
    runInfo(runId: string): Readonly<{
        run_id: string;
        project: string;
        parent_session: string;
        owner: string | null;
        generation: number;
    }> | undefined;
    /** Read-only attempt inventory for diagnostics and reconciliation (no control required). */
    attemptsForRun(runId: string): ReadonlyArray<Record<string, unknown>>;
    /** Read-only receipt inventory for diagnostics (consumed and pending). */
    receiptsForRun(runId: string): ReadonlyArray<{
        receipt_id: string;
        dispatch_id: string;
        consumed: number;
    }>;
    /** Read-only recovery audit entries for a run. */
    controlRecoveries(runId: string): ReadonlyArray<Record<string, unknown>>;
    createMessage(runId: string, generation: number, input: {
        messageId: string;
        parentSession: string;
        direction: "down" | "up";
        senderInstance: string;
        callKey: string;
        payloadHash: string;
        agentId: string;
        attempt: number;
        delivery?: string | null;
        inReplyTo?: string | null;
        reason?: string | null;
    }): Readonly<Record<string, any>> & {
        created: boolean;
    };
    transitionMessage(messageId: string, runId: string, generation: number, toPhase: string, fields?: {
        delivery?: string | null;
        successorAgentId?: string | null;
        reason?: string | null;
    }): Readonly<Record<string, any>> | undefined;
    /** On control re-open: prove-unsubmitted items cancel; host-touch uncertainty stays unknown. */
    reconcileMessages(runId: string, generation: number): Readonly<{
        cancelled: number;
        unknown: number;
    }>;
    getMessage(runId: string, messageId: string): Readonly<Record<string, any>> | undefined;
    getMessageByCall(runId: string, direction: string, senderInstance: string, callKey: string): Readonly<Record<string, any>> | undefined;
    messagesForRun(runId: string): ReadonlyArray<Record<string, any>>;
    claimContinuation(runId: string, generation: number, predecessorId: string, successorId: string, kind: string): boolean;
    releaseContinuationClaim(runId: string, generation: number, predecessorId: string, successorId: string): void;
    getContinuationClaim(runId: string, predecessorId: string): Readonly<Record<string, unknown>> | undefined;
    /** Read-only inventory for diagnostics; never mutates or begins a write transaction. */
    stats(): Readonly<Record<string, unknown>>;
    /** Identify fully settled historical runs eligible for optional pruning. Never deletes. */
    retentionDryRun(): Readonly<{
        autoDelete: false;
        candidates: Array<{
            runId: string;
            reason: string;
            attempts: number;
        }>;
        skipped: Array<{
            runId: string;
            reason: string;
        }>;
    }>;
    /** Consistent SQLite online backup (VACUUM INTO snapshot including WAL). Requires explicit stop confirmation. */
    backupTo(targetPath: string, options: {
        confirmStopped: boolean;
    }): Readonly<{
        path: string;
        integrity: string;
        stats: Readonly<Record<string, unknown>>;
    }>;
}
