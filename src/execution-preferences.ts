type PermissionMode = "standard" | "readOnly" | "yolo";

/** Undefined is inheritance; unlimited is an explicit removal of a limit. */
export type ConcurrencyLimit = number | "unlimited";
export const CONCURRENCY_KINDS = ["agent", "crew", "swarm", "dynamic"] as const;
export type ConcurrencyKind = typeof CONCURRENCY_KINDS[number];
export type PreferenceSource = "run" | "session" | "project" | "global" | "default";
export type PreferenceLayer<T> = { value?: T; legacy?: T; migrated?: boolean };
export interface ResolvedPreference<T> {
  value: T;
  source: PreferenceSource;
  legacy: boolean;
  explicit: Partial<Record<Exclude<PreferenceSource, "default">, T>>;
  inherited: Partial<Record<Exclude<PreferenceSource, "default">, { value: T; source: PreferenceSource }>>;
  migrated: Partial<Record<Exclude<PreferenceSource, "default">, boolean>>;
}

export function isConcurrencyLimit(value: unknown): value is ConcurrencyLimit {
  return value === "unlimited" || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}
export function isPreferenceMode(value: unknown): value is PermissionMode {
  return value === "standard" || value === "readOnly" || value === "yolo";
}

/** Pure resolution: caller supplies the built-in policy and only trusted layers. */
export function resolvePreference<T>(input: {
  defaultValue: T;
  layers: Partial<Record<Exclude<PreferenceSource, "default">, PreferenceLayer<T>>>;
  validate: (value: unknown) => value is T;
}): ResolvedPreference<T> {
  const order = ["run", "session", "project", "global"] as const;
  const explicit: ResolvedPreference<T>["explicit"] = {};
  const inherited: ResolvedPreference<T>["inherited"] = {};
  const migrated: ResolvedPreference<T>["migrated"] = {};
  let effective = { value: input.defaultValue, source: "default" as PreferenceSource, legacy: false };
  for (const source of [...order].reverse()) {
    const layer = input.layers[source];
    inherited[source] = { value: effective.value, source: effective.source };
    if (!layer) continue;
    if (layer.migrated !== undefined) migrated[source] = layer.migrated;
    if (input.validate(layer.value)) {
      explicit[source] = layer.value;
      effective = { value: layer.value, source, legacy: false };
    } else if (!layer.migrated && input.validate(layer.legacy)) {
      effective = { value: layer.legacy, source, legacy: true };
    }
  }
  return { ...effective, explicit, inherited, migrated };
}
