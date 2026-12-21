/**
 * Worker desktop-tool eligibility. Pure and subtractive: role denial,
 * read-only/empty surfaces, strict file scope, explicit fixed tool lists and
 * explicit denials can only remove desktop tools; nothing here expands access.
 */
export declare const WORKER_DESKTOP_TOOL_NAMES: readonly ["computer", "computer_status"];
export interface WorkerDesktopPolicyInput {
    /** false means the role explicitly opted out (undefined defaults to enabled). */
    computerUse?: boolean;
    toolNames: readonly string[];
    toolsSpecified: boolean;
    disallowedTools?: readonly string[];
    isReadOnly: boolean;
    scopedFiles?: boolean;
}
export declare function selectWorkerDesktopTools(input: WorkerDesktopPolicyInput): string[];
