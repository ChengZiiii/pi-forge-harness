/**
 * Model resolution.
 *
 * A qualified reference ("provider/modelId", split at the first slash) is a
 * fixed selection: it must match the host's *fresh* available set exactly and
 * case-sensitively. Fuzzy search is only retained for explicit non-qualified
 * queries (for example the Agent tool's "haiku"), and its result is a concrete
 * model whose full reference is revalidated by every later boundary.
 *
 * There is deliberately no module-level cache: the host may revoke or change
 * available models during a session, and dispatch must see the current set.
 */
export interface ModelEntry {
    id: string;
    name: string;
    provider: string;
}
export interface ModelRegistry<T extends ModelEntry = ModelEntry> {
    find(provider: string, modelId: string): T | undefined;
    getAll(): T[];
    getAvailable?(): T[];
}
export type AvailableRead<T extends ModelEntry> = {
    ok: true;
    models: T[];
} | {
    ok: false;
    reason: string;
};
export declare function modelRefOf(model: Pick<ModelEntry, "provider" | "id">): string;
/** Split a fixed reference at its first slash, preserving any later slashes. */
export declare function splitModelRef(input: string): {
    provider: string;
    modelId: string;
} | undefined;
/** Read the host's current available models. Never falls back to getAll(). */
export declare function readAvailableModels<T extends ModelEntry>(registry: ModelRegistry<T> | undefined): AvailableRead<T>;
/** Find an exact (case-sensitive) provider/id entry in the fresh available set. */
export declare function findAvailableExact<T extends ModelEntry>(ref: string, registry: ModelRegistry<T> | undefined): {
    ok: true;
    model: T;
} | {
    ok: false;
    reason: string;
    unverified: boolean;
};
/** Manually invalidate the model cache (kept for API compatibility; there is no cache). */
export declare function invalidateModelCache(): void;
/**
 * Resolve a model identifier to a currently available model.
 *
 * Qualified "provider/modelId" input is resolved exactly by its first slash
 * with no fuzzy fallback. Non-qualified queries retain explicit search over
 * the available models (case-insensitive id/name/provider matching).
 */
export declare function resolveModel<T extends ModelEntry>(input: string, registry: ModelRegistry<T>): T | string;
