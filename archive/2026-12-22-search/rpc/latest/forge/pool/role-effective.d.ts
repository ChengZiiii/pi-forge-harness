import type { AgentConfig } from "../../types.js";
import type { ModelRegistry } from "../../model-resolver.js";
import { type ModelCapability, type RoleCapabilityDiagnostic, type ThinkingCapability } from "./model-capability.js";
import { type RoleDocument } from "./role-document.js";
import { type RoleEnvironment, type RoleTarget } from "./role-target.js";
/**
 * Statically audited extension tool names for this role (global registry +
 * role listing + source audit only; never imports or executes a module).
 * Failures fail closed: no extension tool names are accepted.
 */
export declare function extensionToolNamesForRole(roleName: string, env: RoleEnvironment): string[];
export interface RoleExternalExtensionEntry {
    name: string;
    trusted: boolean;
    allowed: boolean;
    effective: boolean;
    reason?: string;
}
/**
 * Saved external-extension selection versus effective execution scope.
 * Saved `true` means "inherit allowed external extensions" (no explicit
 * false); it never authorizes untrusted code by itself.
 */
export interface RoleExternalExtensionView {
    saved: true | string[] | false;
    savedMode: "inherit" | "disabled" | "selected";
    effective: string[];
    /** Trusted and role-compatible external extension names. */
    trusted: string[];
    entries: RoleExternalExtensionEntry[];
    blocked: {
        name: string;
        reason: string;
    }[];
    restrictionReasons: string[];
    /** Legacy explicit true/name declarations are evaluated but never trusted implicitly. */
    legacy: boolean;
}
export interface RolePermissionView {
    declaredTools: "default" | "none" | "list" | "wildcard" | "invalid";
    declaredToolsLabel: string;
    effectiveTools: string[];
    deniedTools: {
        name: string;
        reason: string;
    }[];
    extensions: true | string[] | false;
    externalExtensions: RoleExternalExtensionView;
    skills: true | string[] | false;
    computerUse: boolean;
    computerUseLabel: string;
    skillsStatus: "inherit" | "disabled" | "selected" | "unverified";
    discoveredSkills: string[];
    configuredSkillsNotFound: string[];
    skillsNote?: string;
    readOnlyPreset: boolean;
    readOnlyEnforced: boolean;
    notes: string[];
}
export interface RoleEffectiveView {
    target: RoleTarget;
    document?: RoleDocument;
    raw?: string;
    config?: AgentConfig;
    parseErrors: string[];
    enabled: boolean;
    /** Higher-priority copy that shadows this selected target, if any. */
    shadowed: boolean;
    shadowedBy?: RoleTarget;
    /** Whether this selected target is the current effective source. */
    active: boolean;
    effectiveSource?: RoleTarget;
    /** True when the effective source itself is disabled/invalid. */
    effectiveBlocked: boolean;
    modelCapability: ModelCapability;
    thinkingCapability: ThinkingCapability;
    permissions: RolePermissionView;
    capabilityDiagnostics: RoleCapabilityDiagnostic[];
    sourceDiagnostics: string[];
}
export declare function isReadOnlyRoleName(name: string): boolean;
export declare function dataForBuiltin(config: AgentConfig): Record<string, unknown>;
export declare function externalExtensionsSavedLabel(view: Pick<RoleExternalExtensionView, "saved" | "savedMode">): string;
export declare function externalExtensionsEffectiveLabel(view: Pick<RoleExternalExtensionView, "effective">): string;
/**
 * The static preflight effective list is never presented as "already active":
 * the loader re-verifies hash/audit/tool authorization at dispatch time.
 */
export declare function externalExtensionsEffectiveLine(view: Pick<RoleExternalExtensionView, "effective">): string;
export declare function externalExtensionsSummary(view: Pick<RoleExternalExtensionView, "saved" | "savedMode" | "effective">): string;
/**
 * Resolve the saved external-extension selection into its effective scope.
 * The trust module is the single authority for trusted sources; this function
 * only normalizes saved/effective state and never trusts names on its own.
 */
export declare function evaluateExternalExtensions(input: {
    roleName: string;
    saved: true | string[] | false;
    legacy?: boolean;
    readOnlyPreset?: boolean;
    env: RoleEnvironment;
    authorizedTools?: readonly string[];
}): RoleExternalExtensionView;
export declare function evaluatePermissions(input: {
    data: Record<string, unknown>;
    config?: AgentConfig;
    roleName: string;
    env: RoleEnvironment;
}): RolePermissionView;
/**
 * Build effective views for all target copies (plus the selected map).
 * Reads are trust-gated inside loadAgentSourceCopies; untrusted project files
 * never reach this projection.
 */
export declare function buildRoleEffectiveViews(env: RoleEnvironment, modelRegistry: ModelRegistry | undefined, explicitTargets?: RoleTarget[]): Promise<RoleEffectiveView[]>;
export declare function findEffectiveView(views: RoleEffectiveView[], key: string): RoleEffectiveView | undefined;
export declare function effectiveSourceLabel(view: RoleEffectiveView): string;
export declare function roleStatusLabel(view: RoleEffectiveView): string;
export declare function summarizeEffectiveForView(view: RoleEffectiveView): string[];
