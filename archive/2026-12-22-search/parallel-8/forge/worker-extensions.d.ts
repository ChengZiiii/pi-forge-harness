/**
 * worker-extensions.ts — explicit, globally trusted external extensions for
 * Forge Workers (unify-worker-harness-runtime 2.4/2.5).
 *
 * Trust is intentionally narrow and hand-registered by the user in the raw
 * global `forgeharness.json`:
 *
 *   {
 *     "workerExtensions": [
 *       { "name": "my-tool", "path": "/abs/my-tool.js", "sha256": "...", "roles": ["coder"] }
 *     ]
 *   }
 *
 * The project `.pi/forgeharness.json` is never consulted for authorization.
 * A role's old `extensions: true` or old list never grants execution by
 * itself: the global registration must name the role and the source digest
 * must still match the bytes actually read. Missing registration means no
 * loading (and no dispatch failure).
 *
 * The audited minimal contract is a single dependency-free `.js`/`.mjs`
 * module exporting a default factory which only calls `pi.registerTool(...)`.
 * The source is screened before its top-level code is evaluated, then the
 * factory runs once against a capture-only Pi API; only validated, frozen
 * tool definitions are handed back as a wrapper factory. This is a narrow
 * audited-extension admission rule, not an operating-system sandbox: the
 * extension still runs in-process and is trusted code once admitted.
 */
import { type InlineExtension, type ToolDefinition } from "@earendil-works/pi-coding-agent";
export type WorkerExtensionPermission = true | readonly string[] | false;
export type WorkerExtensionErrorCode = "invalid_input" | "invalid_registration" | "forge_alias" | "duplicate_source" | "unreadable" | "hash_mismatch" | "audit_failed" | "load_failed" | "unauthorized_registration" | "registration_conflict" | "unauthorized_tool" | "no_tools";
export type WorkerExtensionReasonCode = WorkerExtensionErrorCode | "effective" | "extensions_disabled" | "not_selected" | "unregistered" | "role_not_listed" | "restricted_role" | "registry_unavailable";
export type WorkerExtensionPreviewStatus = "effective" | "disabled" | "not-selected" | "unregistered" | "role-not-listed" | "restricted" | "blocked";
export interface WorkerExtensionErrorDetails {
    extensionName?: string;
    path?: string;
}
/** Typed, fail-closed error. Callers refuse Worker dispatch and show `message`. */
export declare class WorkerExtensionError extends Error {
    readonly code: WorkerExtensionErrorCode;
    readonly extensionName?: string;
    readonly path?: string;
    constructor(code: WorkerExtensionErrorCode, message: string, details?: WorkerExtensionErrorDetails);
}
export interface WorkerExtensionRestrictionInput {
    readOnly?: boolean;
    scopedFiles?: boolean;
    isolated?: boolean;
    restricted?: boolean;
}
export interface PreviewWorkerExtensionsInput extends WorkerExtensionRestrictionInput {
    roleName: string;
    /**
     * Effective extension permission after role ∩ parent ∩ host ∩ task.
     * `true` still only selects extensions explicitly registered for this role
     * in the global file; `false` disables external extensions.
     */
    extensions: WorkerExtensionPermission;
    /**
     * Final effective tool allowlist for this Worker attempt. Omitted is empty
     * (fail closed): extension tools cannot be authorized without it.
     */
    authorizedTools?: readonly string[];
    /** Defaults to Pi's global agent directory (`getAgentDir()`). */
    agentDir?: string;
}
export interface LoadWorkerExtensionsInput extends PreviewWorkerExtensionsInput {
    isCurrent?: () => boolean;
    signal?: AbortSignal;
    authorizedTools: readonly string[];
}
export interface WorkerExtensionPreviewEntry {
    name: string;
    registered: boolean;
    roles: string[];
    /** Whether the role permission selected this name (before role registration check). */
    selected: boolean;
    status: WorkerExtensionPreviewStatus;
    reasonCode: WorkerExtensionReasonCode;
    reason: string;
    path?: string;
    sha256?: string;
    /** Statically audited tool names when the source passed screening. */
    toolNames?: string[];
}
export interface WorkerExtensionSkip {
    name: string;
    reasonCode: WorkerExtensionReasonCode;
    reason: string;
}
export interface WorkerExtensionPreview {
    roleName: string;
    permission: true | string[] | false;
    registryPath: string;
    restricted: boolean;
    restrictions: string[];
    registryError?: string;
    entries: WorkerExtensionPreviewEntry[];
    effective: string[];
    skipped: WorkerExtensionSkip[];
    blocked: boolean;
}
export interface LoadedWorkerExtension {
    name: string;
    path: string;
    sha256: string;
    roles: string[];
    toolNames: string[];
}
export interface WorkerExtensionsLoadResult {
    roleName: string;
    permission: true | string[] | false;
    registryPath: string;
    restricted: boolean;
    restrictions: string[];
    registryError?: string;
    loaded: LoadedWorkerExtension[];
    skipped: WorkerExtensionSkip[];
    /** Inline factories for DefaultResourceLoader({ noExtensions: true }). */
    factories: InlineExtension[];
    definitions: Map<string, ToolDefinition<any, any, any>>;
    /** Registered tool names; callers may activate only these authorized names. */
    toolNames: string[];
}
export declare function listWorkerExtensionToolCatalog(input: {
    roleName: string;
    agentDir?: string;
}): {
    toolNames: string[];
    registryError?: string;
};
/**
 * Synchronous, side-effect-free preview. It reads and statically screens the
 * registered source bytes but never imports or executes extension code.
 * Tool authorization is checked against `authorizedTools` with the same
 * rules used by `loadWorkerExtensions`.
 */
export declare function previewWorkerExtensions(input: PreviewWorkerExtensionsInput): WorkerExtensionPreview;
/**
 * Load every extension selected for this Worker role after global explicit
 * registration, role permission intersection, role restriction screening,
 * raw-byte hash verification, static source audit, and explicit tool
 * authorization. Only after all selected candidates pass preflight is any
 * extension module top-level code evaluated.
 *
 * Skipped (not selected / not registered / role not listed / restricted)
 * extensions are returned in `skipped` and never fail dispatch. A selected
 * and role-registered candidate that fails safety checks throws a
 * `WorkerExtensionError` so the runner refuses to dispatch the Worker.
 */
export declare function loadWorkerExtensions(input: LoadWorkerExtensionsInput): Promise<WorkerExtensionsLoadResult>;
