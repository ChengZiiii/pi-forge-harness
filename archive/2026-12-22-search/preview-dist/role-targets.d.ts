/**
 * role-targets.ts — minimal read-only role projection for the native `/agent`
 * slash command.
 *
 * Builds a snapshot from per-source role copies (project/global/builtin)
 * without mutating the global role registry or any files. Completion values
 * are scope-qualified opaque ids bound to a session nonce and content hash;
 * paths and prompt bodies are never included in values, labels, descriptions
 * or targets.
 */
import type { AgentSourceCopies, AgentSourceCopy } from "./custom-agents.js";
import { type RolePermission, type RoleSourceName } from "./forge/role-resolution.js";
import { type ModelEntry, type ModelRegistry } from "./model-resolver.js";
export type RoleTargetStatus = "effective" | "disabled" | "invalid" | "shadowed";
export interface RoleTarget {
    /** Copyable scoped value: `<source>:<encoded-name>@<revision>`. */
    id: string;
    /** Scoped id without the revision suffix. */
    scopedId: string;
    source: RoleSourceName;
    name: string;
    status: RoleTargetStatus;
    selectable: boolean;
    reason?: string;
    description?: string;
    displayName?: string;
    contentHash: string;
    revision: string;
    digest?: string;
    model?: string;
    modelMode?: string;
    provider?: string;
    modelId?: string;
    reasoning?: string;
    tools: string[];
    deniedTools: string[];
    skills: RolePermission;
    extensions: RolePermission;
    maxTurns?: number;
    isolation?: string;
    displayLabel: string;
}
export interface RoleTargetSnapshot {
    nonce: string;
    targets: RoleTarget[];
    byId: Map<string, RoleTarget>;
    copies: AgentSourceCopies;
}
export interface RoleCompletionItem {
    value: string;
    label: string;
    description?: string;
}
/**
 * Build the read-only target projection from current per-source copies.
 * `nonce` binds completion values to a session snapshot; stale session values
 * do not match a fresh snapshot built with a different nonce.
 */
export interface RoleTargetContext {
    parentModel?: ModelEntry;
    parentThinking?: string;
    hostModelOverride?: string;
    hostReasoning?: string;
    registry?: ModelRegistry;
}
export declare function buildRoleTargetSnapshot(copies: AgentSourceCopies, nonce?: string, context?: RoleTargetContext): RoleTargetSnapshot;
export declare function findRoleTarget(snapshot: RoleTargetSnapshot, id: string): RoleTarget | undefined;
/** Resolve the winning per-source copy behind a projected target (internal use). */
export declare function findRoleSourceCopy(snapshot: RoleTargetSnapshot, target: RoleTarget): AgentSourceCopy | undefined;
/**
 * Native argument completions: selectable rows only, grouped by source order,
 * source label first, exact name-prefix filtering, no fuzzy fallback.
 */
export declare function roleTargetsForCompletion(snapshot: RoleTargetSnapshot, prefix: string): RoleCompletionItem[];
/** Full selector rows (including disabled/invalid/shadowed with read-only reasons). */
export declare function roleTargetSelectorOptions(snapshot: RoleTargetSnapshot): Array<{
    id: string;
    label: string;
    target: RoleTarget;
}>;
export interface RolePreviewContext {
    task: string;
    sessionId: string;
    cwd: string;
    hostModel?: string;
    /** Global agent directory used for worker extension trust lookup (defaults to Pi's). */
    agentDir?: string;
}
/** Complete preview shown before explicit confirmation. No prompt body included. */
export declare function formatRoleTargetPreview(target: RoleTarget, context: RolePreviewContext): string;
