export type SwarmClaim = {
    path: string;
    mode: "read" | "write" | "exclusive";
};
export type ContainsCheck = {
    kind: "contains";
    file: string;
    text: string;
};
export type ReworkDecision = "retryable" | "needs-decision" | "unknown";
export type ReworkAuthorization = {
    budget: number;
    used: number;
    decisionId: string;
    authorizedAt: number;
};
export type SwarmTask = {
    id: string;
    description: string;
    dependencies: string[];
    claims: SwarmClaim[];
    acceptance: string[];
    checks?: ContainsCheck[];
    agent?: string;
    isolation?: string;
    waitReason?: string;
    state: "ready" | "reserved" | "running" | "reported" | "accepted" | "failed" | "unknown";
    attempts: SwarmAttempt[];
    decision?: ReworkDecision;
    rework?: ReworkAuthorization;
};
export type SwarmAttempt = {
    number: number;
    callId: string;
    childId?: string;
    reusePending?: boolean;
    agent?: string;
    messageID?: string;
    round?: {
        callMessageID: string;
        receiptMessageID?: string;
    };
    status: "reserved" | "running" | "unknown" | "reported" | "failed" | "not-started";
    report?: string;
    evidence?: string[];
    checks?: ContainsCheck[];
    checkFailure?: string;
    baseline?: Record<string, string | null>;
    noModification?: {
        reason: string;
        evidence: string[];
        checks: string[];
        trusted: true;
    };
};
export type SwarmLedger = {
    version: 1;
    runId: string;
    owner: string;
    objective: string;
    revision: number;
    seats: number;
    state: "active" | "stopped" | "reconciling" | "closed";
    tasks: SwarmTask[];
    ownedChildren: string[];
};
export declare function normalizeSwarmPath(path: string): string;
export declare function swarmClaimsConflict(a: SwarmClaim, b: SwarmClaim): boolean;
export declare function swarmOccupiesSeat(task: SwarmTask): boolean;
export declare function selectSwarmReady(ledger: SwarmLedger): SwarmTask[];
