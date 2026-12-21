import { evaluateDraft, type RoleDraft } from "../forge/pool/role-draft.js";
import { type RoleDocument } from "../forge/pool/role-document.js";
import { type ReceiptOperation, type RoleSaveReceipt } from "../forge/pool/role-receipt.js";
import { type RoleEffectiveView } from "../forge/pool/role-effective.js";
import { type RoleEnvironment, type RoleTarget } from "../forge/pool/role-target.js";
import type { RoleValidationOptions } from "../forge/pool/validation.js";
import type { ModelRegistry } from "../model-resolver.js";
import { showRolePreview, type PreviewModel, type PreviewResult } from "./role-preview.js";
export interface PreparedDraftPreview {
    evaluation: ReturnType<typeof evaluateDraft>;
    preview: PreviewModel;
    fingerprint: string;
}
export declare function draftFingerprint(draft: RoleDraft, content: string, evaluation: ReturnType<typeof evaluateDraft>, evaluationEnv?: RoleEnvironment): string;
export declare function prepareDraftPreview(draft: RoleDraft, modelRegistry?: ModelRegistry, activeView?: RoleEffectiveView, selectedView?: RoleEffectiveView, evaluationEnv?: RoleEnvironment): PreparedDraftPreview;
export declare function contextChanged(original: RoleEnvironment, current: RoleEnvironment): string | undefined;
export declare class RolePreviewStaleError extends Error {
    readonly code = "stale-preview";
    constructor(message: string);
}
export interface SubmitDraftOptions {
    modelRegistry?: ModelRegistry;
    /** Freshly resolved host context at confirmation time. */
    currentEnv?: RoleEnvironment;
    expectedFingerprint?: string;
    unverifiedConfirmed?: boolean;
}
export type SubmitDraftOutcome = {
    ok: true;
    receipt: RoleSaveReceipt;
    fileStatus: "saved" | "noop";
} | {
    ok: false;
    error: Error;
    conflict?: {
        currentRaw?: string;
        currentVersion?: string;
        code: string;
    };
};
export declare function resetSubmittedPlansForTests(): void;
/** Execute a confirmed draft through RoleStore, at most once per draft identity+fingerprint. */
export declare function submitDraftPlan(draft: RoleDraft, options?: SubmitDraftOptions): Promise<SubmitDraftOutcome>;
export interface ConfirmDraftResult {
    outcome?: SubmitDraftOutcome;
    previewResult?: PreviewResult;
}
/** Build preview and show it; on confirm revalidate and submit through the guard. */
export declare function previewAndSubmitDraft(input: {
    ctx: Parameters<typeof showRolePreview>[0];
    draft: RoleDraft;
    modelRegistry?: ModelRegistry;
    currentEnv: () => RoleEnvironment;
}): Promise<{
    draft: RoleDraft;
    outcome?: SubmitDraftOutcome;
}>;
export interface FileOperationPlan {
    kind: "file";
    operation: Extract<ReceiptOperation, "enable" | "disable" | "delete" | "reset">;
    action: "update" | "create-stub" | "delete" | "noop";
    env: RoleEnvironment;
    target: RoleTarget;
    content?: string;
    oldContent?: string;
    expectedVersion?: string;
    expectedRaw?: string;
    validation?: RoleValidationOptions;
    preview: PreviewModel;
    fingerprint: string;
}
export declare function prepareEnableDisablePlan(input: {
    env: RoleEnvironment;
    target: RoleTarget;
    enabled: boolean;
    modelRegistry?: ModelRegistry;
}): Promise<{
    plan?: FileOperationPlan;
    noop?: boolean;
    error?: string;
}>;
export declare function prepareDeleteResetPlan(input: {
    env: RoleEnvironment;
    target: RoleTarget;
    operation: "delete" | "reset";
    modelRegistry?: ModelRegistry;
}): Promise<{
    plan?: FileOperationPlan;
    error?: string;
}>;
/** Prepare a built-in disable stub targeting a specific writable scope. */
export declare function prepareBuiltinDisablePlan(input: {
    env: RoleEnvironment;
    roleName: string;
    scope: "project" | "global";
    modelRegistry?: ModelRegistry;
}): Promise<{
    plan?: FileOperationPlan;
    error?: string;
}>;
export declare function prepareDraftOrFilePreview(plan: FileOperationPlan): PreviewModel;
export declare function resetSubmittedFilePlansForTests(): void;
export declare function submitFilePlan(plan: FileOperationPlan, options?: {
    modelRegistry?: ModelRegistry;
    currentEnv?: RoleEnvironment;
}): Promise<SubmitDraftOutcome>;
export declare function previewAndSubmitFilePlan(input: {
    ctx: Parameters<typeof showRolePreview>[0];
    plan: FileOperationPlan;
    modelRegistry?: ModelRegistry;
    currentEnv: () => RoleEnvironment;
}): Promise<SubmitDraftOutcome | undefined>;
export type ConflictResolution = {
    action: "back";
    draft: RoleDraft;
} | {
    action: "reloaded";
    draft: RoleDraft;
} | {
    action: "merged";
    draft: RoleDraft;
} | {
    action: "discard";
    draft: RoleDraft;
} | {
    action: "open-existing";
    target: RoleTarget;
} | {
    action: "retry-preview";
    draft: RoleDraft;
};
export declare function showConflictRecovery(input: {
    ctx: Parameters<typeof showRolePreview>[0];
    draft: RoleDraft;
    error: Error;
    conflict?: {
        currentRaw?: string;
        currentVersion?: string;
        code: string;
    };
    modelRegistry?: ModelRegistry;
}): Promise<ConflictResolution>;
/** Retry only the reload of a receipt through the same safe kernel. */
export declare function retryReceipt(receipt: RoleSaveReceipt, env: RoleEnvironment, modelRegistry?: ModelRegistry): Promise<RoleSaveReceipt>;
export declare function parseCandidateForDisplay(draft: RoleDraft): string;
/** Advanced Markdown update helper shared by config page/test code. */
export declare function applyAdvancedMarkdown(draft: RoleDraft, raw: string, modelRegistry?: ModelRegistry): {
    draft: RoleDraft;
    accepted: boolean;
    diagnostics: unknown[];
};
export declare function parseDiskDocument(raw: string): RoleDocument;
