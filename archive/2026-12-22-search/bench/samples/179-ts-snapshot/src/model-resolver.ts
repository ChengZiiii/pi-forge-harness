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

export type AvailableRead<T extends ModelEntry> =
  | { ok: true; models: T[] }
  | { ok: false; reason: string };

export function modelRefOf(model: Pick<ModelEntry, "provider" | "id">): string {
  return `${model.provider}/${model.id}`;
}

/** Split a fixed reference at its first slash, preserving any later slashes. */
export function splitModelRef(input: string): { provider: string; modelId: string } | undefined {
  if (typeof input !== "string") return undefined;
  const trimmed = input.trim();
  if (trimmed === "" || /\s/.test(trimmed)) return undefined;
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  return { provider: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) };
}

/** Read the host's current available models. Never falls back to getAll(). */
export function readAvailableModels<T extends ModelEntry>(
  registry: ModelRegistry<T> | undefined,
): AvailableRead<T> {
  if (!registry) return { ok: false, reason: "Model registry is unavailable" };
  if (typeof registry.getAvailable !== "function") {
    return { ok: false, reason: "Model registry does not expose getAvailable()" };
  }
  try {
    const models = registry.getAvailable();
    if (!Array.isArray(models)) {
      return { ok: false, reason: "Model registry getAvailable() did not return a list" };
    }
    return { ok: true, models };
  } catch (error) {
    return {
      ok: false,
      reason: `Model catalog could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Find an exact (case-sensitive) provider/id entry in the fresh available set. */
export function findAvailableExact<T extends ModelEntry>(
  ref: string,
  registry: ModelRegistry<T> | undefined,
): { ok: true; model: T } | { ok: false; reason: string; unverified: boolean } {
  const parsed = splitModelRef(ref);
  if (!parsed) {
    return { ok: false, reason: `invalid model reference "${ref}": expected "provider/model"`, unverified: false };
  }
  const available = readAvailableModels(registry);
  if (!available.ok) {
    return { ok: false, reason: `Model ${parsed.provider}/${parsed.modelId} could not be verified: ${available.reason}`, unverified: true };
  }
  const matched = available.models.find(
    (model) => model.provider === parsed.provider && model.id === parsed.modelId,
  );
  if (!matched) {
    return {
      ok: false,
      reason: `Model ${parsed.provider}/${parsed.modelId} is unavailable (not in the host's current available models)`,
      unverified: false,
    };
  }
  return { ok: true, model: matched };
}

/** Manually invalidate the model cache (kept for API compatibility; there is no cache). */
export function invalidateModelCache(): void {
  // Intentional no-op: availability is read fresh on every lookup.
}

/** Build the "Model not found" error that lists every currently available model. */
function modelNotFound(input: string, all: ModelEntry[]): string {
  const modelList = all
    .map(m => `  ${m.provider}/${m.id}`)
    .sort()
    .join("\n");
  return `Model not found: "${input}".\n\nAvailable models:\n${modelList}`;
}

/**
 * Resolve a model identifier to a currently available model.
 *
 * Qualified "provider/modelId" input is resolved exactly by its first slash
 * with no fuzzy fallback. Non-qualified queries retain explicit search over
 * the available models (case-insensitive id/name/provider matching).
 */
export function resolveModel<T extends ModelEntry>(
  input: string,
  registry: ModelRegistry<T>,
): T | string {
  if (typeof input !== "string" || input.trim() === "") {
    const available = readAvailableModels(registry);
    return modelNotFound(typeof input === "string" ? input : "", available.ok ? available.models : []);
  }

  const available = readAvailableModels(registry);
  if (!available.ok) {
    return `Model not found: "${input}". ${available.reason}.`;
  }
  const models = available.models;
  const trimmed = input.trim();

  if (trimmed.includes("/")) {
    const exact = findAvailableExact(trimmed, registry);
    if (exact.ok) return exact.model;
    if (exact.unverified) return `${exact.reason}`;
    return modelNotFound(input, models);
  }

  const query = trimmed.toLowerCase();
  let bestMatch: ModelEntry | undefined;
  let bestScore = 0;

  for (const m of models) {
    const id = m.id.toLowerCase();
    const name = m.name.toLowerCase();
    const full = `${m.provider}/${m.id}`.toLowerCase();

    let score = 0;
    if (id === query || full === query) {
      score = 100;
    } else if (id.includes(query) || full.includes(query)) {
      score = 60 + (query.length / id.length) * 30;
    } else if (name.includes(query)) {
      score = 40 + (query.length / name.length) * 20;
    } else if (query.split(/[\s\-/]+/).every(part => id.includes(part) || name.includes(part) || m.provider.toLowerCase().includes(part))) {
      score = 20;
    }

    if (score > bestScore) {
      bestScore = score;
      bestMatch = m;
    }
  }

  if (bestMatch && bestScore >= 20) {
    const exact = models.find((m) => m.provider === bestMatch!.provider && m.id === bestMatch!.id);
    if (exact) return exact;
  }
  return modelNotFound(input, models);
}
