import type { ModelEntry, ModelRegistry } from "../../model-resolver.js";
export interface ModelLike extends ModelEntry {
    reasoning?: boolean;
    thinkingLevelMap?: Record<string, string | null>;
}
export type ModelStatus = "inherit" | "available" | "unavailable" | "unverified" | "invalid";
export interface ModelCapability {
    status: ModelStatus;
    modelRef?: string;
    provider?: string;
    modelId?: string;
    model?: ModelLike;
    supportedThinking: string[];
    verified: boolean;
    canDispatch: boolean;
    blocking: boolean;
    reason?: string;
}
export type ThinkingStatus = "inherit" | "supported" | "unsupported" | "unverified" | "invalid";
export interface ThinkingCapability {
    status: ThinkingStatus;
    value?: string;
    supportedThinking: string[];
    verified: boolean;
    canDispatch: boolean;
    blocking: boolean;
    reason?: string;
}
export declare function hostSupportedThinkingLevels(model: unknown): string[];
export declare function evaluateModel(modelRef: string | undefined, registry?: ModelRegistry): ModelCapability;
export declare function evaluateThinking(modelRef: string | undefined, thinking: string | undefined, registry?: ModelRegistry, preEvaluatedModel?: ModelCapability): ThinkingCapability;
export interface ModelThinkingEvaluation {
    model: ModelCapability;
    thinking: ThinkingCapability;
    /** True when a known capability conflict blocks saving. */
    blocking: boolean;
    /** True when only an explicit unverified confirmation can save. */
    needsUnverifiedConfirm: boolean;
    diagnostics: RoleCapabilityDiagnostic[];
}
export interface RoleCapabilityDiagnostic {
    field?: string;
    code: string;
    message: string;
    severity: "error" | "warning" | "info";
    blocking: boolean;
}
export declare function evaluateModelAndThinking(modelRef: string | undefined, thinking: string | undefined, registry?: ModelRegistry): ModelThinkingEvaluation;
/**
 * Re-evaluate an existing thinking choice after the fixed model changes.
 * Invalid values are preserved (never silently clamped); the returned
 * diagnostics tell the UI why saving is blocked and what to fix.
 */
export declare function reviewThinkingAfterModelChange(modelRef: string | undefined, thinking: string | undefined, registry?: ModelRegistry): ModelThinkingEvaluation;
export interface ModelPickerEntry {
    ref: string;
    provider: string;
    id: string;
    model: ModelLike;
    /** Host-supported thinking levels, or undefined when the host lookup failed. */
    supportedThinking?: string[];
    capabilityError?: string;
    summary: string;
}
export interface ModelPickerGroup {
    provider: string;
    entries: ModelPickerEntry[];
}
export interface ModelPickerCatalog {
    ok: boolean;
    error?: string;
    groups: ModelPickerGroup[];
    entries: ModelPickerEntry[];
    total: number;
}
/**
 * Build the picker catalog strictly from the host's current available models.
 * getAll() is never consulted: a model present only in the full catalog can
 * never be offered or treated as usable. Duplicate full references collapse
 * to one entry and providers are grouped deterministically.
 */
export declare function buildModelPickerCatalog(registry?: ModelRegistry): ModelPickerCatalog;
export declare function describeModelChoice(model: ModelLike): string;
export declare function listModelChoices(registry?: ModelRegistry): ModelLike[];
