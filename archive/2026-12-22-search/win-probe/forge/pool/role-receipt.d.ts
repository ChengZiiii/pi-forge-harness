import type { ModelRegistry } from "../../model-resolver.js";
import { type RoleEffectiveView } from "./role-effective.js";
import { type RoleEnvironment, type RoleScope, type RoleTarget } from "./role-target.js";
export type ReceiptOperation = "create" | "edit" | "enable" | "disable" | "eject" | "delete" | "reset";
export type ReceiptFileStatus = "saved" | "deleted" | "noop" | "conflict" | "failed" | "pending";
export type ReceiptReloadStatus = "succeeded" | "failed" | "not_run";
export type ReceiptTargetStatus = "active" | "shadowed" | "disabled" | "not_loaded" | "parse_error" | "deleted" | "conflict" | "failed" | "unverified";
export type ReceiptModelStatus = "available" | "unavailable" | "unverified" | "inherit";
export interface RoleSaveReceipt {
    operation: ReceiptOperation;
    roleName: string;
    scope: RoleScope;
    path?: string;
    file: {
        status: ReceiptFileStatus;
        version?: string;
        bytes?: number;
        message?: string;
    };
    reload: {
        status: ReceiptReloadStatus;
        error?: string;
    };
    effective: {
        source: "project" | "global" | "builtin" | "none" | "unknown";
        label: string;
        path?: string;
    };
    targetStatus: ReceiptTargetStatus;
    modelStatus: ReceiptModelStatus;
    limitations: string[];
    nextActions: string[];
    diagnostics: string[];
    createdAt: number;
    targetKey: string;
}
export declare function setLastRoleReceipt(receipt: RoleSaveReceipt | undefined): void;
export declare function getLastRoleReceipt(): RoleSaveReceipt | undefined;
export declare function reloadRoleRegistry(env: RoleEnvironment): Promise<{
    status: "succeeded" | "failed";
    error?: string;
}>;
export interface BuildReceiptInput {
    operation: ReceiptOperation;
    env: RoleEnvironment;
    target: RoleTarget;
    fileStatus: ReceiptFileStatus;
    fileVersion?: string;
    fileBytes?: number;
    fileMessage?: string;
    deleted?: boolean;
    modelRegistry?: ModelRegistry;
    reloadOverride?: {
        status: "succeeded" | "failed";
        error?: string;
    };
    conflict?: boolean;
}
/**
 * Run reload (unless already attempted) and verify actual effective state,
 * producing a receipt even when reload fails. Never writes or rolls back.
 */
export declare function buildRoleSaveReceipt(input: BuildReceiptInput): Promise<RoleSaveReceipt>;
/**
 * Retry only the reload. Never rewrites a file. Verifies that the target's
 * on-disk version still matches the receipt before reloading; a third-party
 * change is reported instead of silently adopting it.
 */
export declare function retryRoleReload(receipt: RoleSaveReceipt, env: RoleEnvironment, modelRegistry?: ModelRegistry): Promise<RoleSaveReceipt>;
export declare function formatRoleReceipt(receipt: RoleSaveReceipt): string;
export declare function receiptHasFailure(receipt: RoleSaveReceipt): boolean;
export declare function receiptIsVerifiedActive(receipt: RoleSaveReceipt): boolean;
export declare function describeViewStatus(view: RoleEffectiveView): string;
