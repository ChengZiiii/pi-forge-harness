import type { AgentConfig } from "../../types.js";
export type RoleScope = "project" | "global" | "builtin";
export interface RoleEnvironment {
    cwd: string;
    agentDir: string;
    projectTrusted: boolean;
    projectAgentsDir: string;
    globalAgentsDir: string;
}
export interface RoleTarget {
    /** Stable identity key (path based for files, name based for built-ins). */
    key: string;
    roleName: string;
    scope: RoleScope;
    /** File path for file copies; undefined for built-ins. */
    path?: string;
    /** Canonical path resolved when readable; detects path redirection. */
    realPath?: string;
    /** Agents directory that owns this copy, or "builtin". */
    root: string;
    cwd: string;
    agentDir: string;
    projectTrusted: boolean;
    exists: boolean;
    /** SHA-256 of the raw file bytes (version baseline, not formatted text). */
    version?: string;
    size?: number;
    /** Whether a built-in definition exists under this role name. */
    hasBuiltin: boolean;
    /** Unsafe/unreadable/trust issue; copy must not be edited when set. */
    issue?: string;
    /** Embedded definition when scope === "builtin". */
    builtinConfig?: AgentConfig;
}
export interface RoleEnvironmentOverrides {
    cwd?: string;
    agentDir?: string;
    projectTrusted?: boolean;
}
export declare function normalizePathForCompare(value: string): string;
export declare function isPathWithin(root: string, candidate: string): boolean;
/**
 * Resolve the host context for every role operation. Project paths come from
 * the host `ctx.cwd`, global paths from `getAgentDir()`, and trust from the
 * host trust signal — never from process.cwd() or a global trust cache alone.
 */
export declare function resolveRoleEnvironment(ctx: unknown, overrides?: RoleEnvironmentOverrides): RoleEnvironment;
/** Built-in definitions are keyed by their canonical name; lookup is case-insensitive. */
export declare function findBuiltinRole(name: string): {
    name: string;
    config: AgentConfig;
} | undefined;
export declare function isBuiltinRoleName(name: string): boolean;
export declare function roleTargetKey(scope: RoleScope, pathOrName: string): string;
export declare function roleRootForScope(env: RoleEnvironment, scope: RoleScope): string;
/** Role name to file path. Callers validate names for create before calling. */
export declare function roleFilePath(env: RoleEnvironment, scope: "project" | "global", name: string): string;
/**
 * Build a target from an explicit path or name. Never follows a symlink for
 * identity: a link at the target path is reported as an issue and not a
 * readable role copy.
 */
export declare function resolveRoleTarget(env: RoleEnvironment, roleName: string, scope: RoleScope, options?: {
    path?: string;
}): RoleTarget;
/**
 * List every built-in and file copy (without merging by name), sorted by
 * scope then case-insensitive name/path. Untrusted projects are never read.
 */
export declare function listRoleTargets(env: RoleEnvironment): RoleTarget[];
export declare function roleFilePathRelativeToRoot(target: RoleTarget): string;
export declare function displayRoleScope(scope: RoleScope): string;
/** True when a file path uses separators or dots that would escape the scope root. */
export declare function looksLikeUnsafePathName(name: string): boolean;
export declare function targetsReferToSameFile(a: Pick<RoleTarget, "path">, b: Pick<RoleTarget, "path">): boolean;
export declare function isWindowsReservedName(name: string): boolean;
export declare function sepForDisplay(): string;
export declare function safeBuiltinSourceName(name: string): string;
