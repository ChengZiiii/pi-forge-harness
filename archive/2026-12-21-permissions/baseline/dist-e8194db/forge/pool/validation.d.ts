import { type RoleDocument } from "./role-document.js";
export type RoleValidationPolicy = "legacy" | "create" | "blueprint" | "stub";
export interface RoleValidationOptions {
    policy?: RoleValidationPolicy;
    /** Required for create policy; existing filenames are not renamed. */
    roleName?: string;
    /**
     * Statically audited, globally registered extension tools authorized for
     * this role. Kept explicit so validation never executes extension modules
     * and never accepts arbitrary unknown tool names.
     */
    extensionTools?: readonly string[];
}
export interface ToolsValidationOptions {
    /** Statically audited, role-compatible extension tool names to accept explicitly. */
    extensionTools?: readonly string[];
}
export interface RoleFieldDiagnostic {
    code: string;
    field?: string;
    message: string;
    severity: "error" | "warning";
    suggestion?: string;
}
export declare function validateRoleName(name: string, options?: {
    mode?: "create" | "legacy";
}): RoleFieldDiagnostic[];
export interface ToolsValidationResult {
    state: "default" | "none" | "list" | "wildcard" | "invalid";
    tools?: string[];
    error?: string;
}
/** Single source of truth for persisted `tools` semantics (D6/A4). */
export declare function validateToolsValue(value: unknown, options?: ToolsValidationOptions): ToolsValidationResult;
export declare function isBooleanLike(value: unknown): boolean;
export declare function splitRoleModelRef(value: unknown): {
    provider: string;
    modelId: string;
    ref: string;
} | {
    error: string;
};
export declare function validateRoleFields(data: Record<string, unknown>, options?: RoleValidationOptions): RoleFieldDiagnostic[];
/**
 * Full structural + loader-compatible validation. Both the loss-aware YAML
 * parser and Pi's native `parseFrontmatter` must accept the candidate.
 */
export declare function validateRoleDocument(value: string | RoleDocument, options?: RoleValidationOptions): RoleFieldDiagnostic[];
/** Validate before touching the effective role file; throws on first errors. */
export declare function validateRoleContent(content: string, options?: RoleValidationOptions): void;
/**
 * Backward-compatible compare-before-replace helper. New UI paths go through
 * RoleStore (serialized, trust-aware, identity-verified); this keeps the
 * existing public export working for callers/tests that only have a path.
 */
export declare function replaceRoleFile(path: string, original: string, content: string, options?: RoleValidationOptions): Promise<void>;
