import { type RoleEnvironment, type RoleTarget } from "./role-target.js";
import { type RoleValidationOptions } from "./validation.js";
export type RoleStoreErrorCode = "trust-changed" | "cwd-changed" | "agent-dir-changed" | "untrusted-project" | "unsafe-path" | "symlink" | "not-regular" | "not-found" | "exists" | "version-conflict" | "path-redirected" | "validation" | "io";
export declare class RoleStoreError extends Error {
    readonly code: RoleStoreErrorCode;
    readonly currentVersion?: string;
    readonly currentRaw?: string;
    readonly path?: string;
    constructor(code: RoleStoreErrorCode, message: string, details?: {
        currentVersion?: string;
        currentRaw?: string;
        path?: string;
        cause?: unknown;
    });
}
export interface RoleStoreResult {
    status: "written" | "deleted" | "noop";
    path: string;
    version?: string;
    bytes?: number;
}
/** In-process serialization keyed by canonical target path; cross-process races are detected by version rechecks. */
export declare function withRoleStoreLock<T>(key: string, task: () => Promise<T>): Promise<T>;
/** Test helper: wait for all current role locks to settle. */
export declare function waitForRoleStoreIdle(): Promise<void>;
export declare function resetRoleStoreLocksForTests(): void;
export declare function roleContentVersion(content: string): string;
export interface CreateRoleFileInput {
    env: RoleEnvironment;
    target: RoleTarget;
    content: string;
    validation?: RoleValidationOptions;
}
/** Exclusive create; never overwrites an existing file. Directories are created only here, after confirmation. */
export declare function createRoleFile(input: CreateRoleFileInput): Promise<RoleStoreResult>;
export interface UpdateRoleFileInput {
    env: RoleEnvironment;
    target: RoleTarget;
    expectedVersion: string;
    expectedRaw?: string;
    content: string;
    validation?: RoleValidationOptions;
}
/** Version-checked safe replacement with same-directory temp file and post-write verification. */
export declare function updateRoleFile(input: UpdateRoleFileInput): Promise<RoleStoreResult>;
export interface DeleteRoleFileInput {
    env: RoleEnvironment;
    target: RoleTarget;
    expectedVersion: string;
}
/** Version-checked deletion of exactly the selected copy. */
export declare function deleteRoleFile(input: DeleteRoleFileInput): Promise<RoleStoreResult>;
/** Read raw bytes + version through the safe target (no link following). */
export declare function readRoleFile(env: RoleEnvironment, target: RoleTarget): Promise<{
    raw: string;
    version: string;
    bytes: Uint8Array;
}>;
export declare function readLinkTargetForDiagnostics(path: string): Promise<string | undefined>;
