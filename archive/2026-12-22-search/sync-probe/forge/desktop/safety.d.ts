export declare function canonKeyCombo(keys: string): string[];
export declare function blockedKeyReason(keys: string): string | null;
export declare function blockedTypeReason(text: string): string | null;
export type StickyTarget = {
    app: string;
    pid?: number;
    windowId?: number;
} | null;
/** True when requested names a different app than the current sticky target. */
export declare function inputTargetMismatch(sticky: StickyTarget, requestedApp: string | undefined): string | null;
export type DriverVerdictFields = {
    ok?: boolean;
    verified?: boolean | null;
    effect?: string | null;
    escalation?: {
        recommended?: string;
    } | null;
};
export type Verdict = {
    decision: "done" | "verify_fresh_state" | "escalate";
    hint: string;
    recommended?: string;
};
export declare function mapVerdict(f: DriverVerdictFields): Verdict;
