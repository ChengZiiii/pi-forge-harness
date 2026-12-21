/**
 * In-memory RoleDraft state and pure transitions.
 *
 * One draft follows one editing session from create/edit through field edits,
 * advanced Markdown repair, preview and conflict recovery. It never writes
 * temp files, never calls a model, and is not persisted across restarts.
 */
import { type RoleDocument } from "./role-document.js";
import { type ModelThinkingEvaluation, type RoleCapabilityDiagnostic } from "./model-capability.js";
import { type RolePermissionView } from "./role-effective.js";
import type { ModelRegistry } from "../../model-resolver.js";
import type { AgentConfig } from "../../types.js";
import { type RoleEnvironment, type RoleScope, type RoleTarget } from "./role-target.js";
import { type RoleFieldDiagnostic } from "./validation.js";
export type DraftOperation = "create" | "edit" | "enable" | "disable" | "eject" | "delete" | "reset";
export type DraftField = "name" | "description" | "displayName" | "model" | "thinking" | "tools" | "extensions" | "skills" | "promptMode" | "prompt" | "maxTurns";
export interface DraftTools {
    mode: "default" | "none" | "selected";
    names: string[];
}
export interface DraftPermission {
    mode: "inherit" | "disabled" | "selected";
    names: string[];
}
export interface DraftFields {
    name: string;
    description: string;
    displayName?: string;
    model?: string;
    thinking?: string;
    tools: DraftTools;
    extensions: DraftPermission;
    skills: DraftPermission;
    promptMode: "replace" | "append";
    prompt: string;
    maxTurns?: number;
}
export interface DraftBase {
    raw: string;
    version: string;
    document: RoleDocument;
    fields: DraftFields;
    operation: DraftOperation;
}
export interface DraftRawEdit {
    text: string;
    dirty: boolean;
    errors: string[];
    valid: boolean;
}
export interface DraftConflict {
    currentRaw: string;
    currentVersion?: string;
    detectedAt: number;
    reason: string;
}
export interface RoleDraft {
    id: string;
    operation: DraftOperation;
    env: RoleEnvironment;
    scope: RoleScope;
    target: RoleTarget;
    /** Embedded built-in config used as seed for Eject drafts. */
    seedConfig?: AgentConfig;
    base?: DraftBase;
    fields: DraftFields;
    dirtyFields: DraftField[];
    /** Advanced Markdown edit overlay; when present it is the authoritative draft text. */
    rawEdit?: DraftRawEdit;
    diagnostics: RoleFieldDiagnostic[];
    capability?: ModelThinkingEvaluation;
    permissions?: RolePermissionView;
    conflict?: DraftConflict;
    previewVersion: number;
    /** Set once a submit has been accepted by the UI to prevent double writes. */
    submitted?: boolean;
}
export interface DraftEvaluation {
    content?: string;
    errors: RoleFieldDiagnostic[];
    warnings: RoleFieldDiagnostic[];
    capabilityDiagnostics: RoleCapabilityDiagnostic[];
    modelEvaluation?: ModelThinkingEvaluation;
    permissions?: RolePermissionView;
    dirty: boolean;
    noop: boolean;
    dirtyFields: DraftField[];
    canSave: boolean;
    requiresUnverifiedConfirm: boolean;
}
/** Parse draft fields from a RoleDocument (unknown fields remain in raw bytes). */
export declare function fieldsFromDocument(roleName: string, doc: RoleDocument, config?: AgentConfig, extensionTools?: readonly string[]): DraftFields;
export declare function fieldsFromBuiltin(roleName: string, config: AgentConfig): DraftFields;
export declare function defaultDraftFields(name: string): DraftFields;
export declare function createNewRoleDraft(env: RoleEnvironment, scope: "project" | "global", name?: string): RoleDraft;
export declare function createEditRoleDraft(env: RoleEnvironment, target: RoleTarget, document: RoleDocument, options?: {
    config?: AgentConfig;
    operation?: DraftOperation;
}): RoleDraft;
/** Create an override draft seeded from an embedded built-in definition. */
export declare function createEjectDraft(env: RoleEnvironment, builtinTarget: RoleTarget): RoleDraft;
export declare function draftIsDirty(draft: RoleDraft): boolean;
export declare function draftFieldsToFrontmatter(fields: DraftFields): Record<string, unknown>;
/**
 * Serialize the current candidate based on the draft's state. Existing role
 * documents are modified structurally so untouched unknown fields/comments/
 * body bytes are preserved; raw edit overlays are authoritative when present.
 */
export declare function renderDraftCandidate(draft: RoleDraft): {
    content: string;
    changed: boolean;
};
export interface SetDraftFieldResult {
    draft: RoleDraft;
    accepted: boolean;
    diagnostics: RoleFieldDiagnostic[];
}
/**
 * Set one field. Invalid values are rejected without mutating the draft so
 * the editor can stay on the field while preserving every prior input.
 */
export declare function setDraftField(draft: RoleDraft, field: DraftField, rawValue: unknown, options?: {
    registry?: ModelRegistry;
}): SetDraftFieldResult;
/**
 * Apply an advanced Markdown edit. Valid text updates the same draft's
 * structured fields; invalid text is kept for repair and blocks saving /
 * structured overwrite until fixed or explicitly discarded.
 */
export declare function setDraftRawEdit(draft: RoleDraft, raw: string, options?: {
    registry?: ModelRegistry;
}): SetDraftFieldResult;
export declare function discardDraftRawEdit(draft: RoleDraft): RoleDraft;
export declare function evaluateDraft(draft: RoleDraft, modelRegistry?: ModelRegistry, envOverride?: RoleEnvironment): DraftEvaluation;
export declare function markDraftConflict(draft: RoleDraft, conflict: {
    currentRaw: string;
    currentVersion?: string;
    reason: string;
}): RoleDraft;
export declare function clearDraftConflict(draft: RoleDraft): RoleDraft;
/**
 * Rebase onto the latest disk content after an explicit manual merge. The
 * merged text becomes the new candidate/preview; baseline becomes disk.
 */
export declare function rebaseDraftForManualMerge(draft: RoleDraft, latest: {
    raw: string;
    version: string;
    document: RoleDocument;
}, mergedRaw: string, registry?: ModelRegistry): SetDraftFieldResult;
/** Rebase fields onto latest disk while preserving draft edits for diff/review. */
export declare function rebaseDraftOntoLatest(draft: RoleDraft, latest: {
    raw: string;
    version: string;
    document: RoleDocument;
}, registry?: ModelRegistry): RoleDraft;
/** Used for delete/reset confirmation workflows without creating an edit draft. */
export declare function canDeletePureDisabledStubForBuiltin(target: RoleTarget, doc: RoleDocument): boolean;
export declare function draftEnabledState(doc: RoleDocument): boolean;
