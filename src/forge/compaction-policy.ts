/**
 * compaction-policy.ts — pure context-compaction trigger and summary-target policy.
 *
 * No I/O, no host mutation, no cross-session state: every call resolves one
 * session's own model window. Host Pi values are inherited field-by-field; a
 * Forge setting only overrides the field the user explicitly configured.
 *
 * Trigger contract probed against Pi 1.10.0:
 * - defaults: enabled true, reserveTokens 16384, keepRecentTokens 20000
 * - threshold: contextTokens > window - reserveTokens (strictly greater)
 * - per-model host overrides are already resolved by the caller for this model
 * - percentage strategy: reserve = ceil(window * (100 - percent) / 100)
 *   with integer percent 1..99 and no forced 16K floor
 */

import { parseThinkingLevel, type ThinkingLevel } from "../types.js";

export type CompactionTriggerStrategy = "reserve" | "percent";

export const COMPACTION_TRIGGER_STRATEGIES = ["reserve", "percent"] as const satisfies readonly CompactionTriggerStrategy[];
export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16384;
export const DEFAULT_COMPACTION_KEEP_RECENT_TOKENS = 20000;
export const DEFAULT_COMPACTION_PERCENT = 88;
export const MIN_COMPACTION_PERCENT = 1;
export const MAX_COMPACTION_PERCENT = 99;
/**
 * Warning-only heuristic: a reserve below this is unlikely to hold a summary
 * request plus response. It is never added to the computed threshold.
 */
export const MIN_RESERVE_WARNING_TOKENS = 1024;
export const MAX_COMPACTION_TOKENS = Number.MAX_SAFE_INTEGER;

export interface CrossProviderConsent {
  provider: string;
  modelRef: string;
  /** SHA-256 of [provider, modelId, api, auth.baseUrl ?? model.baseUrl]. */
  endpointHash: string;
}

/** Resolved independent summary endpoint; only credential-free origin is displayable. */
export interface CompactionEndpointInfo {
  modelRef: string;
  provider: string;
  modelId: string;
  api: string;
  origin: string;
  hash: string;
}

/** Persisted global-explicit compaction preferences. Undefined fields inherit. */
export interface ForgeCompactionSettings {
  strategy?: CompactionTriggerStrategy;
  /** Overrides host reserveTokens only while strategy is "reserve". */
  reserveTokens?: number;
  /** Integer 1..99; omitted means the initial default 88%. */
  percent?: number;
  keepRecentTokens?: number;
  /** Missing / "inherit" follows the session model; otherwise exact provider/modelId. */
  summaryModel?: string;
  /** Required with an independent summaryModel; derived from registry auth endpoint. */
  summaryEndpointHash?: string;
  /** Only active with an independent summaryModel; model default when omitted. */
  thinking?: ThinkingLevel;
  /** Only active while following the session model; best effort when omitted/true. */
  reuseCache?: boolean;
  /** Bound consent for sending history to an independent provider (bound to endpointHash). */
  crossProviderConsent?: CrossProviderConsent;
}

/** Host-resolved Pi compaction settings for one session model. */
export interface HostCompactionSettings {
  enabled?: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
}

export interface SessionModelInfo {
  provider?: string;
  id?: string;
  ref?: string;
  contextWindow?: number;
  maxTokens?: number;
}

export type CompactionWarningCode =
  | "unknown_window"
  | "invalid_window"
  | "invalid_strategy"
  | "invalid_percent"
  | "invalid_reserve"
  | "invalid_keep_recent"
  | "reserve_insufficient"
  | "reserve_exceeds_window"
  | "keep_recent_too_large"
  | "no_compactable_prefix"
  | "small_window";

export interface CompactionWarning {
  code: CompactionWarningCode;
  message: string;
}

export interface EffectiveCompactionPolicy {
  /** ready = Forge/host threshold usable; disabled = host auto compaction off; fallback = host policy restored. */
  status: "ready" | "disabled" | "fallback";
  /** Effective strategy actually used for the threshold. */
  strategy: CompactionTriggerStrategy;
  /** Whether the effective threshold comes from an explicit Forge preference or host inheritance. */
  source: "host" | "forge";
  enabled: boolean;
  windowTokens?: number;
  reserveTokens: number;
  keepRecentTokens: number;
  /** windowTokens - reserveTokens, or null when no safe threshold exists. */
  criticalTokens: number | null;
  /** Effective percent when strategy is "percent". */
  percent?: number;
  /** Whether a threshold-triggered compaction has a non-empty prefix to summarize. */
  hasCompactablePrefix: boolean;
  /** Pure gate for proactive threshold triggering; false on disabled/unknown/no-progress cases. */
  canAutoTrigger: boolean;
  warnings: CompactionWarning[];
  fallbackReason?: string;
}

export interface ResolveCompactionPolicyInput {
  windowTokens?: number | null;
  host?: HostCompactionSettings | null;
  settings?: ForgeCompactionSettings | null;
  maxOutputTokens?: number;
}

export interface SummaryTargetInput {
  settings?: ForgeCompactionSettings | null;
  sessionModel?: SessionModelInfo | null;
}

export interface SummaryModelRef {
  provider: string;
  modelId: string;
  ref: string;
}

export type SummaryTargetResolution =
  | {
      status: "follow";
      reuseCache: boolean;
      cacheReuseReason?: "disabled";
      thinking: null;
    }
  | {
      status: "independent";
      modelRef: string;
      provider: string;
      modelId: string;
      endpointHash?: string;
      thinking: ThinkingLevel | null;
      reuseCache: false;
      cacheReuseReason: "independent_model";
      crossProvider: boolean;
      consentRequired: boolean;
      consentSatisfied: boolean;
      blocked: boolean;
      blockReason?: "summary_endpoint_hash_missing" | "cross_provider_consent_required";
    }
  | {
      status: "invalid";
      reason: string;
    };

export function isValidCompactionStrategy(value: unknown): value is CompactionTriggerStrategy {
  return value === "reserve" || value === "percent";
}

export function isValidCompactionTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isValidCompactionPercent(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_COMPACTION_PERCENT &&
    value <= MAX_COMPACTION_PERCENT
  );
}

export function isValidCompactionWindow(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** SHA-256 hex digest shape used for summary endpoint binding. */
export function isValidEndpointHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

/** Strict "provider/model" parser: exact, no whitespace, first slash splits. */
export function parseSummaryModelRef(value: unknown): SummaryModelRef | undefined {
  if (typeof value !== "string" || value === "" || /\s/.test(value)) return undefined;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return undefined;
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1), ref: value };
}

/** Percentage reserve formula: ceil(W * (100 - p) / 100). No 16K floor. */
export function computePercentReserve(windowTokens: number, percent: number): number {
  return Math.ceil((windowTokens * (100 - percent)) / 100);
}

function pushWarning(warnings: CompactionWarning[], code: CompactionWarningCode, message: string): void {
  if (warnings.some((warning) => warning.code === code)) return;
  warnings.push({ code, message });
}

function sessionProviderOf(sessionModel: SessionModelInfo | null | undefined): string | undefined {
  if (!sessionModel) return undefined;
  if (typeof sessionModel.provider === "string" && sessionModel.provider.length > 0) {
    return sessionModel.provider;
  }
  if (typeof sessionModel.ref === "string") return parseSummaryModelRef(sessionModel.ref)?.provider;
  return undefined;
}

function readHostSettings(host: HostCompactionSettings | null | undefined): {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
} {
  return {
    enabled: typeof host?.enabled === "boolean" ? host.enabled : true,
    reserveTokens: isValidCompactionTokenCount(host?.reserveTokens)
      ? host.reserveTokens
      : DEFAULT_COMPACTION_RESERVE_TOKENS,
    keepRecentTokens: isValidCompactionTokenCount(host?.keepRecentTokens)
      ? host.keepRecentTokens
      : DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
  };
}

function appendPolicyWarnings(
  warnings: CompactionWarning[],
  policy: {
    enabled: boolean;
    windowKnown: boolean;
    windowTokens?: number;
    reserveTokens: number;
    keepRecentTokens: number;
    criticalTokens: number | null;
    maxOutputTokens?: number;
  },
): void {
  const { windowKnown, windowTokens, reserveTokens, keepRecentTokens, criticalTokens } = policy;

  if (reserveTokens <= 0 || reserveTokens < MIN_RESERVE_WARNING_TOKENS) {
    pushWarning(
      warnings,
      "reserve_insufficient",
      `Reserve ${reserveTokens} tokens is too small to hold a summary request and response safely.`,
    );
  } else if (
    isValidCompactionTokenCount(policy.maxOutputTokens) &&
    policy.maxOutputTokens > 0 &&
    reserveTokens < policy.maxOutputTokens
  ) {
    pushWarning(
      warnings,
      "reserve_insufficient",
      `Reserve ${reserveTokens} tokens is below the model output limit ${policy.maxOutputTokens}; generated output may overflow the window.`,
    );
  }

  if (!windowKnown || windowTokens === undefined) return;

  if (keepRecentTokens >= windowTokens) {
    pushWarning(
      warnings,
      "keep_recent_too_large",
      `Keep-recent ${keepRecentTokens} tokens is not smaller than the model window ${windowTokens}.`,
    );
  }
  if (criticalTokens !== null && keepRecentTokens >= criticalTokens) {
    pushWarning(
      warnings,
      "no_compactable_prefix",
      `Keep-recent ${keepRecentTokens} tokens leaves no compactable prefix below the critical point ${criticalTokens}.`,
    );
  }
  if (
    windowTokens <= reserveTokens + keepRecentTokens ||
    criticalTokens === null ||
    (criticalTokens !== null && criticalTokens <= keepRecentTokens)
  ) {
    pushWarning(
      warnings,
      "small_window",
      `Window ${windowTokens} tokens is small for reserve ${reserveTokens} plus keep-recent ${keepRecentTokens}.`,
    );
  }
}

/**
 * Resolve the effective compaction policy for one session model window.
 * Pure: callers pass their own model window and host-resolved settings.
 */
export function resolveCompactionPolicy(input: ResolveCompactionPolicyInput = {}): EffectiveCompactionPolicy {
  const host = readHostSettings(input.host);
  const settings = input.settings ?? {};
  const warnings: CompactionWarning[] = [];
  let fallbackReason: string | undefined;
  let useHostFallback = false;

  const windowValue = input.windowTokens;
  let windowTokens: number | undefined;
  if (isValidCompactionWindow(windowValue)) {
    windowTokens = windowValue;
  } else {
    useHostFallback = true;
    const windowWarning: CompactionWarningCode =
      windowValue === undefined || windowValue === null ? "unknown_window" : "invalid_window";
    fallbackReason = windowWarning;
    pushWarning(
      warnings,
      windowWarning,
      windowWarning === "unknown_window"
        ? "Session model context window is unknown; falling back to the host compaction policy."
        : `Session model context window ${String(windowValue)} is invalid; falling back to the host compaction policy.`,
    );
  }

  let strategy: CompactionTriggerStrategy = "reserve";
  if (settings.strategy !== undefined) {
    if (isValidCompactionStrategy(settings.strategy)) {
      strategy = settings.strategy;
    } else {
      useHostFallback = true;
      fallbackReason ??= "invalid_strategy";
      pushWarning(warnings, "invalid_strategy", `Invalid compaction strategy ${String(settings.strategy)}; using host reserve policy.`);
    }
  }

  let percent: number | undefined;
  let reserveTokens = host.reserveTokens;
  let keepRecentTokens = host.keepRecentTokens;

  if (settings.keepRecentTokens !== undefined) {
    if (isValidCompactionTokenCount(settings.keepRecentTokens)) {
      keepRecentTokens = settings.keepRecentTokens;
    } else {
      useHostFallback = true;
      fallbackReason ??= "invalid_keep_recent";
      pushWarning(
        warnings,
        "invalid_keep_recent",
        `Invalid keep-recent token value ${String(settings.keepRecentTokens)}; inheriting host keep-recent.`,
      );
    }
  }

  if (settings.reserveTokens !== undefined && !isValidCompactionTokenCount(settings.reserveTokens)) {
    useHostFallback = true;
    fallbackReason ??= "invalid_reserve";
    pushWarning(
      warnings,
      "invalid_reserve",
      `Invalid reserve token value ${String(settings.reserveTokens)}; using host reserve policy.`,
    );
  }

  const explicitReserve = isValidCompactionTokenCount(settings.reserveTokens) ? settings.reserveTokens : undefined;

  if (!useHostFallback) {
    if (strategy === "percent") {
      const requestedPercent = settings.percent === undefined ? DEFAULT_COMPACTION_PERCENT : settings.percent;
      if (!isValidCompactionPercent(requestedPercent)) {
        useHostFallback = true;
        fallbackReason ??= "invalid_percent";
        pushWarning(
          warnings,
          "invalid_percent",
          `Invalid trigger percent ${String(requestedPercent)}; expected an integer 1..99; using host reserve policy.`,
        );
      } else {
        percent = requestedPercent;
        reserveTokens = computePercentReserve(windowTokens as number, percent);
      }
    } else if (explicitReserve !== undefined) {
      reserveTokens = explicitReserve;
    }
  }

  if (useHostFallback) {
    strategy = "reserve";
    percent = undefined;
    reserveTokens = host.reserveTokens;
    keepRecentTokens = host.keepRecentTokens;
  } else if (windowTokens !== undefined && reserveTokens >= windowTokens) {
    pushWarning(
      warnings,
      "reserve_exceeds_window",
      `Reserve ${reserveTokens} tokens leaves no positive critical point in window ${windowTokens}; restoring host reserve policy.`,
    );
    useHostFallback = true;
    fallbackReason ??= "reserve_exceeds_window";
    strategy = "reserve";
    percent = undefined;
    reserveTokens = host.reserveTokens;
    keepRecentTokens = host.keepRecentTokens;
  }

  let criticalTokens: number | null = null;
  if (windowTokens !== undefined) {
    const critical = windowTokens - reserveTokens;
    if (critical > 0) {
      criticalTokens = critical;
    } else if (reserveTokens >= windowTokens) {
      pushWarning(
        warnings,
        "reserve_exceeds_window",
        `Reserve ${reserveTokens} tokens is not smaller than window ${windowTokens}; no safe threshold exists.`,
      );
      if (!useHostFallback) {
        useHostFallback = true;
        fallbackReason ??= "reserve_exceeds_window";
        strategy = "reserve";
        percent = undefined;
        reserveTokens = host.reserveTokens;
        keepRecentTokens = host.keepRecentTokens;
        const hostCritical = windowTokens - reserveTokens;
        criticalTokens = hostCritical > 0 ? hostCritical : null;
      }
    }
  }

  appendPolicyWarnings(warnings, {
    enabled: host.enabled,
    windowKnown: windowTokens !== undefined,
    windowTokens,
    reserveTokens,
    keepRecentTokens,
    criticalTokens,
    maxOutputTokens: input.maxOutputTokens,
  });

  const hasCompactablePrefix = criticalTokens !== null && keepRecentTokens < criticalTokens;
  const forgeActive =
    !useHostFallback &&
    (strategy === "percent" ||
      settings.strategy === "reserve" ||
      settings.reserveTokens !== undefined);
  const source: "host" | "forge" = forgeActive ? "forge" : "host";
  const status: EffectiveCompactionPolicy["status"] = !host.enabled
    ? "disabled"
    : useHostFallback || fallbackReason !== undefined
      ? "fallback"
      : "ready";

  return {
    status,
    strategy,
    source,
    enabled: host.enabled,
    ...(windowTokens !== undefined ? { windowTokens } : {}),
    reserveTokens,
    keepRecentTokens,
    criticalTokens,
    ...(percent !== undefined ? { percent } : {}),
    hasCompactablePrefix,
    canAutoTrigger: host.enabled && criticalTokens !== null && hasCompactablePrefix,
    warnings,
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
  };
}

/**
 * Strict threshold trigger gate. Overflow recovery, manual compaction and host
 * abort/retry ordering stay with Pi; disabled/unknown/no-prefix states never
 * re-enter a trigger loop.
 */
export function shouldTriggerCompaction(contextTokens: number, policy: EffectiveCompactionPolicy): boolean {
  if (!policy.canAutoTrigger || policy.criticalTokens === null) return false;
  if (typeof contextTokens !== "number" || !Number.isFinite(contextTokens)) return false;
  return contextTokens > policy.criticalTokens;
}

/**
 * Resolve who generates summaries. Follow mode keeps Pi's current session
 * model with best-effort cache reuse; independent mode disables cache reuse,
 * validates thinking syntax and requires target-bound cross-provider consent.
 */
export function resolveSummaryModelTarget(input: SummaryTargetInput = {}): SummaryTargetResolution {
  const settings = input.settings ?? {};
  const selected = settings.summaryModel;

  if (selected === undefined || selected === "inherit") {
    const reuseCache = settings.reuseCache !== false;
    return {
      status: "follow",
      reuseCache,
      ...(reuseCache ? {} : { cacheReuseReason: "disabled" as const }),
      thinking: null,
    };
  }

  const parsed = parseSummaryModelRef(selected);
  if (!parsed) {
    return { status: "invalid", reason: `Invalid summary model reference "${String(selected)}"; expected provider/model.` };
  }

  let thinking: ThinkingLevel | null = null;
  if (settings.thinking !== undefined) {
    const normalized = settings.thinking === ("none" as unknown) ? "off" : settings.thinking;
    const parsedThinking = parseThinkingLevel(normalized);
    if (!parsedThinking) {
      return { status: "invalid", reason: `Invalid thinking level "${String(settings.thinking)}".` };
    }
    thinking = parsedThinking;
  }

  const endpointHash = isValidEndpointHash(settings.summaryEndpointHash)
    ? settings.summaryEndpointHash
    : undefined;
  const sessionProvider = sessionProviderOf(input.sessionModel);
  const crossProvider = sessionProvider !== undefined && sessionProvider !== parsed.provider;
  const consentRequired = crossProvider;
  const consent = settings.crossProviderConsent;
  const consentMatches =
    consent !== undefined &&
    consent.provider === parsed.provider &&
    consent.modelRef === parsed.ref &&
    endpointHash !== undefined &&
    consent.endpointHash === endpointHash;
  const consentSatisfied = !consentRequired || consentMatches;
  const endpointMissing = endpointHash === undefined;
  const blocked = endpointMissing || !consentSatisfied;
  const blockReason = endpointMissing
    ? ("summary_endpoint_hash_missing" as const)
    : !consentSatisfied
      ? ("cross_provider_consent_required" as const)
      : undefined;

  return {
    status: "independent",
    modelRef: parsed.ref,
    provider: parsed.provider,
    modelId: parsed.modelId,
    ...(endpointHash !== undefined ? { endpointHash } : {}),
    thinking,
    reuseCache: false,
    cacheReuseReason: "independent_model",
    crossProvider,
    consentRequired,
    consentSatisfied,
    blocked,
    ...(blockReason !== undefined ? { blockReason } : {}),
  };
}
