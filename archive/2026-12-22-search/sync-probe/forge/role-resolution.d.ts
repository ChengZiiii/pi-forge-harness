/**
 * role-resolution.ts — pure trusted role resolution and effective capability snapshots.
 *
 * Precedence is strict and fail-closed: trusted project > global > builtin.
 * Ambiguous same-precedence names (including case-only collisions) are rejected
 * rather than chosen by iteration order. Disabled, missing, and invalid roles
 * block resolution with explicit error messages.
 *
 * Parent, host, and task restrictions are subtractive only: allowlists are
 * intersected, denylists are unioned, and extension/skill permissions are
 * intersected. Extension injection and memory can never add a tool that the
 * role, parent, or host did not already allow, and read-only memory never
 * introduces write/edit tools.
 *
 * This module intentionally has no runtime imports from the rest of `src/` so
 * it can be imported directly by isolated Node tests (`node --test`). The
 * type-only import from `../types.js` is erased by TypeScript and Node's type
 * stripping. Constants mirror `agent-types.ts` / `readonly-helpers.ts`.
 */
import type { AgentConfig, IsolationMode, MemoryScope } from "../types.js";
/**
 * The single authoritative built-in tool catalog (unify-tools-and-permission-modes
 * 2.1): the seven tools Pi 1.10.0 actually ships and registers on every session
 * (`createAllToolDefinitions` in dist/core/tools: read, bash, edit, write, grep,
 * find, ls — probe-verified by executing find/ls offline). `find`/`ls` were
 * restored by 2.1; audit B8 had dropped them when the host did not yet provide
 * them. `powershell` stays out: Windows-only host variant, not part of the
 * cross-platform Forge tool surface.
 *
 * This constant lives HERE — the only zero-runtime-import module in `src/` — so
 * both the isolated `node --test` resolution engine and `agent-types.ts` (which
 * re-exports it as `BUILTIN_TOOL_NAMES`) consume one definition. No other file
 * may inline a copy of this list.
 */
export declare const BUILTIN_TOOL_NAMES: readonly string[];
/** Tools that may remain under a read-only/planning floor (includes search aliases). */
export declare const READ_ONLY_TOOL_NAMES: readonly string[];
/** Canonical thinking levels (matches `THINKING_LEVELS`); "none" normalizes to "off". */
export declare const REASONING_LEVELS: readonly string[];
export type RoleSourceName = "project" | "global" | "builtin";
export type RolePermission = true | string[] | false;
export type RolePermissionInput = true | readonly string[] | false;
export type RoleModelMode = "pinned" | "task" | "host" | "inherit";
export type RoleResolutionErrorCode = "invalid_sources" | "invalid_role" | "role_missing" | "role_disabled" | "ambiguous_role" | "invalid_model" | "model_unavailable" | "invalid_restriction";
/** Explicit, typed resolution failure. Messages are stable and user-facing. */
export declare class RoleResolutionError extends Error {
    code: RoleResolutionErrorCode;
    roleName?: string;
    source?: RoleSourceName;
    constructor(code: RoleResolutionErrorCode, message: string, details?: {
        roleName?: string;
        source?: RoleSourceName;
    });
}
export interface RoleSourceEntry {
    /** Name for the entry. For arrays, defaults to `config.name`. */
    name?: string;
    config: AgentConfig;
    /** Optional origin label for diagnostics. */
    path?: string;
}
export type RoleSourceCollection = readonly AgentConfig[] | readonly RoleSourceEntry[] | ReadonlyMap<string, AgentConfig> | Record<string, AgentConfig> | AgentConfig;
export type RoleSourceLoader = () => RoleSourceCollection;
export type RoleSourceInput = RoleSourceCollection | RoleSourceLoader;
export interface RoleSourceSet {
    builtin?: RoleSourceInput;
    global?: RoleSourceInput;
    project?: RoleSourceInput;
    /**
     * Project roles are only applied when this is not `false`. Callers that read
     * from an unverified project directory MUST pass the real trust result
     * (`false` when unknown) or omit `project` entirely.
     */
    projectTrusted?: boolean;
}
export type AsyncRoleSourceLoader = () => RoleSourceCollection | Promise<RoleSourceCollection>;
export type AsyncRoleSourceInput = RoleSourceCollection | AsyncRoleSourceLoader;
export interface AsyncRoleSourceSet {
    builtin?: AsyncRoleSourceInput;
    global?: AsyncRoleSourceInput;
    project?: AsyncRoleSourceInput;
    projectTrusted?: boolean;
}
export interface ParentRestrictions {
    /** Parent allowlist floor: effective tools are intersected. */
    allowedTools?: readonly string[];
    /** Parent denylist: always removed. */
    deniedTools?: readonly string[];
    /** Parent's effective extension permission; only shrinks the role's permission. */
    extensions?: RolePermissionInput;
    /** Parent's effective skills permission; only shrinks the role's permission. */
    skills?: RolePermissionInput;
    /** Parent's current model; materialized when the role inherits its model. */
    model?: string;
    /** Parent's current reasoning level (used only when the role does not pin one). */
    reasoning?: string;
    /** Parent budget ceiling; only lowers the role budget. */
    maxTurns?: number;
    /** Planning/read-only floor: only read-only tools may remain. */
    readOnly?: boolean;
    planMode?: boolean;
}
export interface HostRestrictions {
    /** Host capability allowlist; effective tools are intersected with it. */
    allowedTools?: readonly string[];
    /** Host-level denylist. */
    deniedTools?: readonly string[];
    /** Tools that extensions would inject. Never allowed to expand role/parent tools. */
    extensionTools?: readonly string[];
    /** Master extension switch. `false` disables extensions and extension injection. */
    extensionsEnabled?: boolean;
    /** Host extension permission (intersected with role/parent/task). */
    extensions?: RolePermissionInput;
    extensionsAllowed?: readonly string[];
    extensionsDenied?: readonly string[];
    availableExtensions?: readonly string[];
    skillsEnabled?: boolean;
    skills?: RolePermissionInput;
    skillsAllowed?: readonly string[];
    skillsDenied?: readonly string[];
    availableSkills?: readonly string[];
    /** Global host model override (same semantics as `subagentModel` setting). */
    modelOverride?: string;
    reasoning?: string;
    /** Available `"provider/model"` strings or predicate; unsupported pins are rejected. */
    availableModels?: readonly string[] | ((model: string) => boolean);
    maxTurns?: number;
    readOnly?: boolean;
    planMode?: boolean;
}
export interface TaskRestrictions {
    /** Workflow task scope allowlist; intersection only. */
    allowedTools?: readonly string[];
    /** Workflow task scope denylist. */
    deniedTools?: readonly string[];
    extensions?: RolePermissionInput;
    skills?: RolePermissionInput;
    /** Task model is rejected when it conflicts with a pinned role model. */
    model?: string;
    reasoning?: string;
    maxTurns?: number;
    readOnly?: boolean;
    planMode?: boolean;
}
export interface RoleResolveInput {
    /** Role name; undefined selects the default role (`general-purpose`). */
    role?: string;
    /** Default role name when `role` is undefined. Defaults to `"general-purpose"`. */
    defaultRole?: string;
    sources?: RoleSourceSet;
    project?: RoleSourceInput;
    global?: RoleSourceInput;
    builtin?: RoleSourceInput;
    projectTrusted?: boolean;
    parent?: ParentRestrictions;
    host?: HostRestrictions;
    task?: TaskRestrictions;
}
export interface AsyncRoleResolveInput extends Omit<RoleResolveInput, "sources" | "project" | "global" | "builtin"> {
    sources?: AsyncRoleSourceSet;
    project?: AsyncRoleSourceInput;
    global?: AsyncRoleSourceInput;
    builtin?: AsyncRoleSourceInput;
}
export interface RoleSnapshot {
    /** Canonical role ID as declared by the winning source. */
    roleName: string;
    source: RoleSourceName;
    enabled: boolean;
    /** Actual resolved "provider/model" (inherited value materialized when available). */
    model?: string;
    modelMode: RoleModelMode;
    provider?: string;
    modelId?: string;
    /** "off", a thinking level, or undefined for inherit. */
    reasoning?: string;
    /** Effective allowed tool names, sorted and deduplicated. */
    tools: string[];
    /** Explicit deny set (role + parent + host + task), sorted and deduplicated. */
    deniedTools: string[];
    skills: RolePermission;
    extensions: RolePermission;
    prompt?: string;
    promptMode?: "replace" | "append";
    /** Role version when configured, otherwise the prompt content hash. */
    promptVersion?: string;
    promptHash?: string;
    /** Stable digest of the normalized role definition (not the effective snapshot). */
    configDigest?: string;
    maxTurns?: number;
    isolation?: IsolationMode;
    memory?: MemoryScope;
    /** Worker desktop tools enabled by this role (default true, subtractive). */
    computerUse?: boolean;
    description?: string;
    displayName?: string;
    version?: string;
    deniedSkills?: string[];
    deniedExtensions?: string[];
    /** Lower-precedence sources that also define this role name. */
    shadowedSources?: RoleSourceName[];
    /** Stable SHA-256 digest of the effective snapshot fields. */
    digest: string;
}
export interface RoleRevalidationResult {
    ok: boolean;
    reason?: string;
    snapshot?: RoleSnapshot;
    changed?: string[];
}
/**
 * Stable SHA-256 digest of the effective snapshot fields.
 *
 * `digest` itself, `promptVersion`, `configDigest`, `description`, and
 * `shadowedSources` are excluded so informational/lower-precedence metadata does
 * not cause false drift during revalidation.
 */
export declare function digestRoleSnapshot(snapshot: Omit<RoleSnapshot, "digest"> | RoleSnapshot): string;
/**
 * Resolve a role name against injected trusted sources and build its effective
 * capability snapshot. Pure and deterministic; performs no I/O or model calls.
 */
export declare function resolveRole(input: RoleResolveInput): RoleSnapshot;
/** Convenience alias for {@link resolveRole}; returns the snapshot with digest. */
export declare function snapshotRole(input: RoleResolveInput): RoleSnapshot;
/** Async variant supporting loader callbacks that return Promises. */
export declare function resolveRoleAsync(input: AsyncRoleResolveInput): Promise<RoleSnapshot>;
/** Async convenience alias for {@link resolveRoleAsync}. */
export declare function snapshotRoleAsync(input: AsyncRoleResolveInput): Promise<RoleSnapshot>;
/**
 * Re-check a queued role snapshot against the current resolution (or a fresh
 * resolution input). Detects disabled roles, changes in provider/model, tools,
 * permissions, reasoning, prompt, and other effective fields. On any drift the
 * caller must block/rebind instead of silently applying the new configuration.
 */
export declare function revalidateRoleSnapshot(queued: RoleSnapshot, currentResolution: RoleSnapshot | RoleResolveInput): RoleRevalidationResult;
