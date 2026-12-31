/**
 * compaction-settings.ts — global-only context-compaction settings, validation,
 * persistence and bilingual settings panel.
 *
 * Persistence lives only in the user-level forgeharness.json (`compaction`
 * key). Project files and model output are never consulted; Pi's own
 * settings.json is never rewritten. Reads are fail-closed: corrupt, oversized
 * or hard-linked files yield no explicit overrides and are never repaired
 * on read. Writes preserve unrelated global keys, refuse corrupt/symlink bases,
 * and atomically replace the file.
 *
 * Every mutation validates a complete draft before writing. A cross-provider
 * summary target requires explicit target-bound consent from the settings
 * panel; declining or cancelling performs no write.
 */

import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { t } from "../i18n.js";
import {
  findAvailableExact,
  modelRefOf,
  readAvailableModels,
  type ModelEntry,
  type ModelRegistry,
} from "../model-resolver.js";
import { parseThinkingLevel, type ThinkingLevel } from "../types.js";
import {
  DEFAULT_COMPACTION_KEEP_RECENT_TOKENS,
  DEFAULT_COMPACTION_PERCENT,
  DEFAULT_COMPACTION_RESERVE_TOKENS,
  MAX_COMPACTION_TOKENS,
  MAX_COMPACTION_PERCENT,
  MIN_COMPACTION_PERCENT,
  computePercentReserve,
  isValidCompactionPercent,
  isValidCompactionStrategy,
  isValidCompactionTokenCount,
  isValidEndpointHash,
  parseSummaryModelRef,
  resolveCompactionPolicy,
  resolveSummaryModelTarget,
  shouldTriggerCompaction,
  type CompactionEndpointInfo,
  type CompactionWarning,
  type CrossProviderConsent,
  type EffectiveCompactionPolicy,
  type ForgeCompactionSettings,
  type HostCompactionSettings,
  type SessionModelInfo,
  type SummaryModelRef,
  type SummaryTargetResolution,
} from "./compaction-policy.js";

export * from "./compaction-policy.js";

export const COMPACTION_SETTINGS_KEY = "compaction";
const GLOBAL_FILE_NAME = "forgeharness.json";
const THINKING_NONE_ALIAS = "none";

// ---- Read side (fail-closed, global-only) ----

function globalSettingsPath(agentDir?: string): string {
  return join(agentDir ?? getAgentDir(), GLOBAL_FILE_NAME);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeThinkingInput(value: unknown): unknown {
  return value === THINKING_NONE_ALIAS ? "off" : value;
}

function sanitizeStoredConsent(
  raw: unknown,
  target: SummaryModelRef,
  endpointHash: string,
): CrossProviderConsent | undefined {
  if (!isPlainObject(raw)) return undefined;
  const provider = raw.provider;
  const modelRef = raw.modelRef;
  const consentHash = raw.endpointHash;
  if (
    typeof provider !== "string" ||
    typeof modelRef !== "string" ||
    typeof consentHash !== "string" ||
    !isValidEndpointHash(consentHash)
  ) {
    return undefined;
  }
  const parsed = parseSummaryModelRef(modelRef);
  if (!parsed || parsed.provider !== provider || parsed.ref !== target.ref) return undefined;
  if (provider !== target.provider) return undefined;
  if (consentHash !== endpointHash) return undefined;
  return { provider, modelRef, endpointHash: consentHash };
}

function sanitizeStoredSettings(raw: unknown): ForgeCompactionSettings {
  if (!isPlainObject(raw)) return {};
  const settings: ForgeCompactionSettings = {};
  if (isValidCompactionStrategy(raw.strategy)) settings.strategy = raw.strategy;
  if (isValidCompactionTokenCount(raw.reserveTokens)) settings.reserveTokens = raw.reserveTokens;
  if (isValidCompactionPercent(raw.percent)) settings.percent = raw.percent;
  if (isValidCompactionTokenCount(raw.keepRecentTokens)) settings.keepRecentTokens = raw.keepRecentTokens;
  if (typeof raw.reuseCache === "boolean") settings.reuseCache = raw.reuseCache;

  let target: SummaryModelRef | undefined;
  if (typeof raw.summaryModel === "string" && raw.summaryModel !== "inherit") {
    const parsed = parseSummaryModelRef(raw.summaryModel);
    if (parsed) {
      settings.summaryModel = parsed.ref;
      target = parsed;
    }
  }
  if (target) {
    if (isValidEndpointHash(raw.summaryEndpointHash)) {
      settings.summaryEndpointHash = raw.summaryEndpointHash;
    }
    if (raw.thinking !== undefined) {
      const parsedThinking = parseThinkingLevel(normalizeThinkingInput(raw.thinking));
      if (parsedThinking) settings.thinking = parsedThinking;
    }
    if (settings.summaryEndpointHash) {
      const consent = sanitizeStoredConsent(
        raw.crossProviderConsent,
        target,
        settings.summaryEndpointHash,
      );
      if (consent) settings.crossProviderConsent = consent;
    }
  }
  return settings;
}

/**
 * Read explicitly configured compaction preferences from the global file only.
 * Workers may pass a precomputed agentDir; omitted, getAgentDir() is used.
 */
export function readCompactionSettings(agentDir?: string): ForgeCompactionSettings {
  return sanitizeStoredSettings(readStoredCompaction(agentDir));
}

// Unlike the editor, policy resolution must see malformed overrides for safe fallback.
export function readRuntimeCompaction(agentDir?: string): ForgeCompactionSettings {
  const raw = readStoredCompaction(agentDir);
  const settings = sanitizeStoredSettings(raw);
  if (isPlainObject(raw)) {
    for (const key of ["strategy", "percent", "reserveTokens", "keepRecentTokens"] as const) {
      if (Object.hasOwn(raw, key)) Object.assign(settings, { [key]: raw[key] });
    }
  }
  return settings;
}

function readStoredCompaction(agentDir?: string): unknown {
  try {
    const file = globalSettingsPath(agentDir);
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1) return {};
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!isPlainObject(parsed)) return {};
    return parsed[COMPACTION_SETTINGS_KEY];
  } catch {
    return {};
  }
}

// ---- Independent summary endpoint binding ----

/** Credential-free, path-free origin for previews (never includes userinfo/query/path). */
export function credentialFreeOrigin(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin;
    return `${url.protocol}//${url.host}`;
  } catch {
    return "invalid-endpoint";
  }
}

/**
 * Stable endpoint hash: sha256(JSON.stringify([provider, modelId, api, baseUrl])).
 * `baseUrl` is the effective auth.baseUrl ?? model.baseUrl value.
 */
export function computeSummaryEndpointHash(input: {
  provider: string;
  id: string;
  api: string;
  baseUrl: string;
}): string {
  return createHash("sha256")
    .update(JSON.stringify([input.provider, input.id, input.api, input.baseUrl]))
    .digest("hex");
}

type EndpointAuthResolution = {
  ok?: boolean;
  baseUrl?: string;
  error?: string;
};

type RegistryWithEndpointAuth = ModelRegistry & {
  getApiKeyAndHeaders?: (model: unknown) => Promise<EndpointAuthResolution>;
};

export type ResolveSummaryEndpointResult =
  | { ok: true; endpoint: CompactionEndpointInfo }
  | { ok: false; reason: string };

/**
 * Resolve the exact available model and its effective endpoint through the
 * host registry's getApiKeyAndHeaders(model). Never returns credentials; the
 * preview origin is the only URL-derived display value.
 */
export async function resolveSummaryEndpoint(
  modelRef: string,
  registry: ModelRegistry | undefined,
): Promise<ResolveSummaryEndpointResult> {
  if (!registry) return { ok: false, reason: "Model registry is unavailable" };
  const exact = findAvailableExact(modelRef, registry);
  if (!exact.ok) return { ok: false, reason: exact.reason };
  const model = exact.model as ModelEntry & { api?: string; baseUrl?: string };
  if (typeof model.api !== "string" || model.api.length === 0) {
    return { ok: false, reason: `Model ${modelRef} does not expose an API type` };
  }
  const authRegistry = registry as RegistryWithEndpointAuth;
  if (typeof authRegistry.getApiKeyAndHeaders !== "function") {
    return { ok: false, reason: "Model registry does not expose getApiKeyAndHeaders()" };
  }
  let auth: EndpointAuthResolution;
  try {
    auth = await authRegistry.getApiKeyAndHeaders(exact.model);
  } catch (error) {
    return {
      ok: false,
      reason: `Endpoint auth resolution failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!auth || auth.ok !== true) {
    return {
      ok: false,
      reason: `Endpoint auth resolution failed: ${auth?.error ?? "unknown auth error"}`,
    };
  }
  const effectiveBaseUrl = auth.baseUrl ?? model.baseUrl;
  if (typeof effectiveBaseUrl !== "string" || effectiveBaseUrl.length === 0) {
    return { ok: false, reason: `Model ${modelRef} does not expose a base URL` };
  }
  const hash = computeSummaryEndpointHash({
    provider: model.provider,
    id: model.id,
    api: model.api,
    baseUrl: effectiveBaseUrl,
  });
  return {
    ok: true,
    endpoint: {
      modelRef: modelRefOf(model),
      provider: model.provider,
      modelId: model.id,
      api: model.api,
      origin: credentialFreeOrigin(effectiveBaseUrl),
      hash,
    },
  };
}

// ---- Validation ----

export type CompactionDiagnosticCode =
  | "invalid_settings_shape"
  | "invalid_strategy"
  | "invalid_reserve_tokens"
  | "invalid_percent"
  | "invalid_keep_recent_tokens"
  | "invalid_summary_model"
  | "summary_model_unavailable"
  | "summary_endpoint_unresolved"
  | "summary_endpoint_unavailable"
  | "summary_endpoint_mismatch"
  | "invalid_endpoint_hash"
  | "invalid_thinking"
  | "thinking_inactive"
  | "unsupported_thinking"
  | "invalid_reuse_cache"
  | "invalid_consent"
  | "cross_provider_consent_required"
  | "consent_inactive"
  | "consent_cleared"
  | "persistence_failed"
  | "persistence_mismatch"
  | "unknown_window"
  | "invalid_window"
  | "invalid_reserve"
  | "invalid_keep_recent"
  | "reserve_insufficient"
  | "reserve_exceeds_window"
  | "keep_recent_too_large"
  | "no_compactable_prefix"
  | "small_window";

export interface CompactionDiagnostic {
  code: CompactionDiagnosticCode;
  severity: "error" | "warning";
  message: string;
  field?: keyof ForgeCompactionSettings;
}

export interface CompactionValidationOptions {
  modelRegistry?: ModelRegistry;
  sessionModel?: SessionModelInfo | null;
  /** Convenience override when callers only know the session provider. */
  sessionProvider?: string;
  windowTokens?: number | null;
  host?: HostCompactionSettings | null;
  maxOutputTokens?: number;
  /** Async-resolved endpoint info from resolveSummaryEndpoint(). */
  endpoint?: CompactionEndpointInfo;
  /** Resolution failure from resolveSummaryEndpoint(); blocks independent targets. */
  endpointError?: string;
  /** Optional stale-session guard checked immediately before persistence. */
  isCurrent?: () => boolean;
}

export interface CompactionValidationResult {
  ok: boolean;
  settings: ForgeCompactionSettings;
  diagnostics: CompactionDiagnostic[];
  /** Present when cross-provider summarization needs explicit consent. */
  requiresConsent?: CrossProviderConsent;
  /** Effective policy preview when window/host context is supplied. */
  policy?: EffectiveCompactionPolicy;
  /** Resolved independent endpoint (for credential-free origin previews). */
  endpoint?: CompactionEndpointInfo;
}

function sessionProviderOf(options: CompactionValidationOptions): string | undefined {
  if (typeof options.sessionProvider === "string" && options.sessionProvider.length > 0) {
    return options.sessionProvider;
  }
  const model = options.sessionModel;
  if (typeof model?.provider === "string" && model.provider.length > 0) return model.provider;
  if (typeof model?.ref === "string") return parseSummaryModelRef(model.ref)?.provider;
  return undefined;
}

type CapabilityLookup =
  | { ok: true; model: ModelEntry; supportedThinking: string[] }
  | { ok: false; reason: string };

function lookupAvailableModel(
  reference: string,
  registry: ModelRegistry | undefined,
): CapabilityLookup {
  if (!registry) return { ok: false, reason: "Model registry is unavailable" };
  const exact = findAvailableExact(reference, registry);
  if (!exact.ok) return { ok: false, reason: exact.reason };
  let supportedThinking: string[];
  try {
    supportedThinking = [...(getSupportedThinkingLevels(exact.model as never) as readonly string[])];
  } catch (error) {
    return {
      ok: false,
      reason: `Host thinking capability lookup failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { ok: true, model: exact.model, supportedThinking };
}

/**
 * Validate and normalize a complete explicit compaction settings draft.
 * Syntactic/range/availability/consent errors block saving; window/config
 * warnings are surfaced without inventing a hard minimum or modifying values.
 */
export function validateCompactionSettings(
  raw: unknown,
  options: CompactionValidationOptions = {},
): CompactionValidationResult {
  const diagnostics: CompactionDiagnostic[] = [];
  const error = (
    code: CompactionDiagnosticCode,
    message: string,
    field?: keyof ForgeCompactionSettings,
  ) => {
    diagnostics.push({ code, severity: "error", message, ...(field ? { field } : {}) });
  };
  const warning = (
    code: CompactionDiagnosticCode,
    message: string,
    field?: keyof ForgeCompactionSettings,
  ) => {
    if (diagnostics.some((entry) => entry.code === code && entry.field === field)) return;
    diagnostics.push({ code, severity: "warning", message, ...(field ? { field } : {}) });
  };

  if (!isPlainObject(raw)) {
    error("invalid_settings_shape", "Compaction settings must be an object.");
    return { ok: false, settings: {}, diagnostics };
  }

  const settings: ForgeCompactionSettings = {};

  if (raw.strategy !== undefined) {
    if (isValidCompactionStrategy(raw.strategy)) settings.strategy = raw.strategy;
    else error("invalid_strategy", `Invalid trigger strategy ${String(raw.strategy)}; expected "reserve" or "percent".`, "strategy");
  }

  if (raw.reserveTokens !== undefined) {
    if (isValidCompactionTokenCount(raw.reserveTokens)) settings.reserveTokens = raw.reserveTokens;
    else {
      error(
        "invalid_reserve_tokens",
        `Invalid reserve tokens ${String(raw.reserveTokens)}; expected a non-negative safe integer.`,
        "reserveTokens",
      );
    }
  }

  if (raw.percent !== undefined) {
    if (isValidCompactionPercent(raw.percent)) settings.percent = raw.percent;
    else {
      error(
        "invalid_percent",
        `Invalid trigger percent ${String(raw.percent)}; expected an integer from ${MIN_COMPACTION_PERCENT} to ${MAX_COMPACTION_PERCENT}.`,
        "percent",
      );
    }
  }

  if (raw.keepRecentTokens !== undefined) {
    if (isValidCompactionTokenCount(raw.keepRecentTokens)) settings.keepRecentTokens = raw.keepRecentTokens;
    else {
      error(
        "invalid_keep_recent_tokens",
        `Invalid keep-recent tokens ${String(raw.keepRecentTokens)}; expected a non-negative safe integer.`,
        "keepRecentTokens",
      );
    }
  }

  if (raw.reuseCache !== undefined) {
    if (typeof raw.reuseCache === "boolean") settings.reuseCache = raw.reuseCache;
    else error("invalid_reuse_cache", "Reuse-context-cache must be true or false.", "reuseCache");
  }

  if (raw.summaryModel !== undefined) {
    if (raw.summaryModel === "inherit") {
      // Explicit follow mode: represented by absence of summaryModel.
    } else {
      const parsed = parseSummaryModelRef(raw.summaryModel);
      if (!parsed) {
        error(
          "invalid_summary_model",
          `Invalid compaction model ${String(raw.summaryModel)}; expected exact "provider/model" or "inherit".`,
          "summaryModel",
        );
      } else {
        settings.summaryModel = parsed.ref;
      }
    }
  }

  let capability: CapabilityLookup | undefined;
  if (settings.summaryModel) {
    if (options.modelRegistry) {
      capability = lookupAvailableModel(settings.summaryModel, options.modelRegistry);
      if (!capability.ok) {
        error(
          "summary_model_unavailable",
          `Compaction model ${settings.summaryModel} is not usable in this host: ${capability.reason}`,
          "summaryModel",
        );
      }
    }
  }

  let resolvedEndpoint: CompactionEndpointInfo | undefined;
  if (settings.summaryModel) {
    if (options.endpointError) {
      error(
        "summary_endpoint_unavailable",
        `Compaction endpoint for ${settings.summaryModel} could not be resolved: ${options.endpointError}`,
        "summaryModel",
      );
    } else if (!options.endpoint) {
      error(
        "summary_endpoint_unresolved",
        `An independent compaction model requires a resolved endpoint hash from the host registry/auth.`,
        "summaryEndpointHash",
      );
    } else {
      const endpoint = options.endpoint;
      const targetParsed = parseSummaryModelRef(settings.summaryModel);
      if (
        endpoint.modelRef !== settings.summaryModel ||
        endpoint.provider !== targetParsed?.provider ||
        endpoint.modelId !== targetParsed?.modelId
      ) {
        error(
          "summary_endpoint_mismatch",
          `Resolved endpoint ${endpoint.modelRef} does not match selected compaction model ${settings.summaryModel}.`,
          "summaryModel",
        );
      } else if (!isValidEndpointHash(endpoint.hash)) {
        error(
          "invalid_endpoint_hash",
          "Resolved compaction endpoint hash is not a SHA-256 hex digest.",
          "summaryEndpointHash",
        );
      } else {
        resolvedEndpoint = endpoint;
        settings.summaryEndpointHash = endpoint.hash;
      }
    }
  }

  if (raw.thinking !== undefined) {
    const normalized = normalizeThinkingInput(raw.thinking);
    const parsedThinking = parseThinkingLevel(normalized);
    if (!parsedThinking) {
      error(
        "invalid_thinking",
        `Invalid thinking level ${String(raw.thinking)}.`,
        "thinking",
      );
    } else if (!settings.summaryModel) {
      warning(
        "thinking_inactive",
        "Thinking level only applies to an independent compaction model; it is inactive while following the session model.",
        "thinking",
      );
    } else if (capability?.ok && !capability.supportedThinking.includes(parsedThinking)) {
      error(
        "unsupported_thinking",
        `Thinking level "${parsedThinking}" is not supported by ${settings.summaryModel} (supported: ${capability.supportedThinking.join(", ") || "none"}).`,
        "thinking",
      );
    } else {
      settings.thinking = parsedThinking;
    }
  }

  const target = settings.summaryModel ? parseSummaryModelRef(settings.summaryModel) : undefined;
  const sessionProvider = sessionProviderOf(options);
  const crossProvider =
    target !== undefined && sessionProvider !== undefined && sessionProvider !== target.provider;

  let rawConsent: CrossProviderConsent | undefined;
  if (raw.crossProviderConsent !== undefined) {
    const value = raw.crossProviderConsent;
    if (
      !isPlainObject(value) ||
      typeof value.provider !== "string" ||
      typeof value.modelRef !== "string" ||
      typeof value.endpointHash !== "string" ||
      !isValidEndpointHash(value.endpointHash) ||
      parseSummaryModelRef(value.modelRef)?.provider !== value.provider
    ) {
      error(
        "invalid_consent",
        "Invalid cross-provider consent; expected { provider, modelRef, endpointHash } bound to the target endpoint.",
        "crossProviderConsent",
      );
    } else {
      rawConsent = {
        provider: value.provider,
        modelRef: value.modelRef,
        endpointHash: value.endpointHash,
      };
    }
  }

  let requiresConsent: CrossProviderConsent | undefined;
  if (crossProvider && target && settings.summaryEndpointHash) {
    requiresConsent = {
      provider: target.provider,
      modelRef: target.ref,
      endpointHash: settings.summaryEndpointHash,
    };
    const matches =
      rawConsent !== undefined &&
      rawConsent.provider === requiresConsent.provider &&
      rawConsent.modelRef === requiresConsent.modelRef &&
      rawConsent.endpointHash === requiresConsent.endpointHash;
    if (matches) {
      settings.crossProviderConsent = rawConsent;
    } else {
      error(
        "cross_provider_consent_required",
        `Sending compaction history to provider "${target.provider}" for ${target.ref} (endpoint hash ${requiresConsent.endpointHash}) requires explicit consent bound to that target and endpoint.`,
        "crossProviderConsent",
      );
    }
  } else if (target) {
    const matches =
      rawConsent !== undefined &&
      rawConsent.provider === target.provider &&
      rawConsent.modelRef === target.ref &&
      settings.summaryEndpointHash !== undefined &&
      rawConsent.endpointHash === settings.summaryEndpointHash;
    if (matches) {
      settings.crossProviderConsent = rawConsent;
    } else if (rawConsent !== undefined) {
      warning(
        "consent_cleared",
        "Stored cross-provider consent did not match the selected target and endpoint and was cleared.",
        "crossProviderConsent",
      );
    }
  } else if (rawConsent !== undefined) {
    warning(
      "consent_inactive",
      "Cross-provider consent is inactive while following the session model and was cleared.",
      "crossProviderConsent",
    );
  }

  // Normalize inactive fields out of the draft.
  if (!settings.summaryModel) {
    delete settings.thinking;
    delete settings.summaryEndpointHash;
    delete settings.crossProviderConsent;
  }

  let policy: EffectiveCompactionPolicy | undefined;
  const hasPolicyContext = options.windowTokens !== undefined || options.sessionModel !== undefined;
  if (hasPolicyContext) {
    const windowTokens =
      options.windowTokens !== undefined ? options.windowTokens : options.sessionModel?.contextWindow;
    policy = resolveCompactionPolicy({
      windowTokens,
      host: options.host,
      settings,
      maxOutputTokens: options.maxOutputTokens ?? options.sessionModel?.maxTokens,
    });
    for (const policyWarning of policy.warnings) {
      if (diagnostics.some((entry) => entry.code === policyWarning.code)) continue;
      warning(policyWarning.code, policyWarning.message);
    }
  }

  return {
    ok: !diagnostics.some((entry) => entry.severity === "error"),
    settings,
    diagnostics,
    ...(requiresConsent ? { requiresConsent } : {}),
    ...(policy ? { policy } : {}),
    ...(resolvedEndpoint ? { endpoint: resolvedEndpoint } : {}),
  };
}

/**
 * Async validation that resolves the independent endpoint hash through the
 * host registry's getApiKeyAndHeaders() before applying synchronous checks.
 */
export async function validateCompactionSettingsAsync(
  raw: unknown,
  options: CompactionValidationOptions = {},
): Promise<CompactionValidationResult> {
  let endpoint = options.endpoint;
  let endpointError = options.endpointError;
  if (!endpoint && !endpointError && isPlainObject(raw)) {
    const selected = raw.summaryModel;
    if (typeof selected === "string" && selected !== "inherit") {
      const parsed = parseSummaryModelRef(selected);
      if (parsed) {
        if (!options.modelRegistry) {
          endpointError = "Model registry is unavailable";
        } else {
          const resolved = await resolveSummaryEndpoint(parsed.ref, options.modelRegistry);
          if (resolved.ok) endpoint = resolved.endpoint;
          else endpointError = resolved.reason;
        }
      }
    }
  }
  return validateCompactionSettings(raw, { ...options, endpoint, endpointError });
}

// ---- Persistence (atomic, global-only) ----

function cloneJsonObject(raw: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
}

function cleanSettings(settings: ForgeCompactionSettings): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const assign = <K extends keyof ForgeCompactionSettings>(key: K, value: ForgeCompactionSettings[K]) => {
    if (value !== undefined) out[key] = value;
  };
  assign("strategy", settings.strategy);
  assign("reserveTokens", settings.reserveTokens);
  assign("percent", settings.percent);
  assign("keepRecentTokens", settings.keepRecentTokens);
  assign("summaryModel", settings.summaryModel);
  assign("summaryEndpointHash", settings.summaryEndpointHash);
  assign("thinking", settings.thinking);
  assign("reuseCache", settings.reuseCache);
  assign("crossProviderConsent", settings.crossProviderConsent);
  return out;
}

function tempName(target: string): string {
  const suffix = `${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
  const base = target.split(/[\\/]/).pop() ?? "forgeharness.json";
  return join(dirname(target), `.${base}.${suffix}`);
}

function atomicReplace(target: string, bytes: Buffer): void {
  mkdirSync(dirname(target), { recursive: true });
  const temp = tempName(target);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, target);
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(temp); } catch { /* ignore */ }
  }
}

type WriteBase =
  | { ok: true; raw: Record<string, unknown>; exists: boolean; original?: string }
  | { ok: false };

function readWriteBase(): WriteBase {
  const file = globalSettingsPath();
  let info;
  try {
    info = lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { ok: true, raw: {}, exists: false };
    }
    return { ok: false };
  }
  if (!info.isFile() || info.nlink !== 1 || info.isSymbolicLink()) {
    return { ok: false };
  }
  try {
    const original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file));
    const parsed = JSON.parse(original.replace(/^\uFEFF/, ""));
    if (!isPlainObject(parsed)) return { ok: false };
    return { ok: true, raw: cloneJsonObject(parsed), exists: true, original };
  } catch {
    return { ok: false };
  }
}

function writeCompactionFile(settings: ForgeCompactionSettings, patch?: CompactionSettingsPatch, baseline?: ForgeCompactionSettings): boolean {
  const base = readWriteBase();
  if (!base.ok) return false;
  const next = base.raw;
  let cleaned = cleanSettings(settings);
  if (patch && baseline) {
    const raw = isPlainObject(next[COMPACTION_SETTINGS_KEY]) ? next[COMPACTION_SETTINGS_KEY] as Record<string, unknown> : {};
    const current = sanitizeStoredSettings(raw);
    for (const key of Object.keys(patch)) {
      if (isCompactionField(key) && !isDeepStrictEqual(current[key], baseline[key])) return false;
    }
    const merged = { ...raw };
    for (const key of Object.keys(patch)) {
      if (!isCompactionField(key)) continue;
      if (Object.hasOwn(cleaned, key)) merged[key] = cleaned[key]; else delete merged[key];
    }
    cleaned = merged;
  }
  if (!patch && isPlainObject(next[COMPACTION_SETTINGS_KEY])) {
    const raw = next[COMPACTION_SETTINGS_KEY] as Record<string, unknown>;
    for (const key of Object.keys(raw)) if (!isCompactionField(key)) cleaned[key] = raw[key];
  }
  const hadKey = Object.prototype.hasOwnProperty.call(next, COMPACTION_SETTINGS_KEY);
  if (Object.keys(cleaned).length === 0) {
    if (!hadKey) return true;
    delete next[COMPACTION_SETTINGS_KEY];
  } else {
    next[COMPACTION_SETTINGS_KEY] = cleaned;
  }
  try {
    const source = base.original ?? "";
    const newline = source.includes("\r\n") ? "\r\n" : "\n";
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    const text = JSON.stringify(next, null, 2).replaceAll("\n", newline);
    const bytes = Buffer.from(bom + text + (source.endsWith("\n") ? newline : ""), "utf8");
    const current = readWriteBase();
    if (!current.ok || current.original !== base.original) return false;
    atomicReplace(globalSettingsPath(), bytes);
    return true;
  } catch {
    return false;
  }
}

export interface SaveCompactionResult extends CompactionValidationResult {
  persisted: boolean;
}

/** Validate (including resolved endpoint) and atomically replace explicit global compaction settings. */
export async function saveCompactionSettings(
  settings: unknown,
  options: CompactionValidationOptions = {},
  patch?: CompactionSettingsPatch,
  baseline?: ForgeCompactionSettings,
): Promise<SaveCompactionResult> {
  const targetFields = ["summaryModel", "summaryEndpointHash", "thinking", "crossProviderConsent"];
  const targetEdited = !patch || targetFields.some(key => Object.hasOwn(patch, key));
  const validationInput = !targetEdited && isPlainObject(settings)
    ? Object.fromEntries(Object.entries(settings).filter(([key]) => !targetFields.includes(key)))
    : settings;
  const before = baseline ?? readCompactionSettings();
  const validation = await validateCompactionSettingsAsync(validationInput, options);
  if (!targetEdited && isPlainObject(settings)) Object.assign(validation.settings, sanitizeStoredSettings(settings));
  if (!validation.ok) return { ...validation, persisted: false };
  if (options.isCurrent && !options.isCurrent()) {
    return {
      ...validation,
      ok: false,
      persisted: false,
      diagnostics: [...validation.diagnostics, {
        code: "persistence_failed",
        severity: "error",
        message: "Settings session changed before persistence; nothing was saved.",
      }],
    };
  }
  const changed = patch ?? Object.fromEntries(COMPACTION_FIELDS.filter(key => !isDeepStrictEqual(before[key], validation.settings[key])).map(key => [key, validation.settings[key]]));
  if (!writeCompactionFile(validation.settings, changed, before)) {
    return {
      ...validation,
      ok: false,
      persisted: false,
      diagnostics: [
        ...validation.diagnostics,
        {
          code: "persistence_failed",
          severity: "error",
          message: "Failed to persist compaction settings; global settings were not safely writable.",
        },
      ],
    };
  }
  const readBack = readCompactionSettings();
  if (!Object.keys(changed).every(key => isCompactionField(key) && isDeepStrictEqual(validation.settings[key], readBack[key]))) {
    return {
      ...validation,
      ok: false,
      persisted: false,
      diagnostics: [
        ...validation.diagnostics,
        {
          code: "persistence_mismatch",
          severity: "error",
          message: "Compaction settings did not read back as written.",
        },
      ],
    };
  }
  return { ...validation, settings: readBack, persisted: true };
}

export type CompactionSettingsPatch = {
  [K in keyof ForgeCompactionSettings]?: ForgeCompactionSettings[K] | undefined;
};

const COMPACTION_FIELDS: readonly (keyof ForgeCompactionSettings)[] = [
  "strategy",
  "reserveTokens",
  "percent",
  "keepRecentTokens",
  "summaryModel",
  "summaryEndpointHash",
  "thinking",
  "reuseCache",
  "crossProviderConsent",
];

function isCompactionField(key: string): key is keyof ForgeCompactionSettings {
  return (COMPACTION_FIELDS as readonly string[]).includes(key);
}

/**
 * Merge a patch over currently persisted explicit values. `undefined` clears a
 * field (restores inheritance for that field). Async validation resolves the
 * endpoint hash before writing; validation errors perform no write.
 */
export async function updateCompactionSettings(
  patch: CompactionSettingsPatch,
  options: CompactionValidationOptions = {},
): Promise<SaveCompactionResult> {
  if (options.isCurrent && !options.isCurrent()) {
    const validation = validateCompactionSettings({}, options);
    return {
      ...validation,
      ok: false,
      persisted: false,
      diagnostics: [...validation.diagnostics, {
        code: "persistence_failed",
        severity: "error",
        message: "Settings session changed before persistence; nothing was saved.",
      }],
    };
  }
  const current = readCompactionSettings();
  const merged: Record<string, unknown> = { ...current };
  for (const key of Object.keys(patch)) {
    if (!isCompactionField(key)) continue;
    const value = (patch as Record<string, unknown>)[key];
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  const actualPatch = { ...patch };
  if (Object.hasOwn(patch, "summaryModel")) {
    actualPatch.summaryEndpointHash = undefined;
    if (!merged.summaryModel) { actualPatch.thinking = undefined; actualPatch.crossProviderConsent = undefined; }
  }
  return saveCompactionSettings(merged, options, actualPatch, current);
}

export type CompactionSettingField = keyof ForgeCompactionSettings;

/** Reset one explicit field or all Forge compaction overrides to inheritance. */
export function resetCompactionSettings(field?: CompactionSettingField): boolean {
  if (field === undefined) return writeCompactionFile({});
  if (!isCompactionField(field)) return false;
  const current: Record<string, unknown> = { ...readCompactionSettings() };
  delete current[field];
  if (field === "summaryModel") {
    delete current.summaryEndpointHash;
    delete current.thinking;
    delete current.crossProviderConsent;
  }
  if (field === "summaryEndpointHash") {
    delete current.summaryEndpointHash;
    delete current.crossProviderConsent;
  }
  return writeCompactionFile(current as ForgeCompactionSettings);
}

// ---- Bilingual panel ----

type MenuUi = Pick<ExtensionCommandContext["ui"], "select" | "input" | "confirm" | "notify">;

export interface CompactionMenuCtx {
  ui: MenuUi;
}

// Pi 1.10 does not expose the host handler registry to extensions. Cooperating
// providers can claim this event without sharing a transcript or credentials.
export function hasSummaryOwner(pi: ExtensionAPI) {
  const claim = { claimed: false };
  pi.events.emit("pi-forge:summary-owner", claim);
  return claim.claimed;
}

export interface CompactionMenuEnvironment {
  modelRegistry?: ModelRegistry;
  getSessionModel?: () => SessionModelInfo | undefined;
  hasSummaryOwner?: () => boolean;
  getHostSettings?: () => HostCompactionSettings | undefined;
  getWindowTokens?: () => number | undefined;
  /** Guards UI continuations and async persistence after session changes. */
  isCurrent?: () => boolean;
}

export type CompactionMenuItemId =
  | "strategy"
  | "reserve"
  | "percent"
  | "keepRecent"
  | "summaryModel"
  | "thinking"
  | "reuseCache"
  | "resetAll";

export interface CompactionMenuItem {
  id: CompactionMenuItemId;
  label: string;
}

function formatWindowTokens(value: number): string {
  if (value >= 1024 && value % 1024 === 0) return `${value / 1024} Ki`;
  return value.toLocaleString("en-US");
}

function formatTokens(value: number): string {
  return value.toLocaleString("en-US");
}

function policyPreviewText(policy: EffectiveCompactionPolicy): string {
  if (policy.criticalTokens === null || policy.windowTokens === undefined) {
    if (policy.windowTokens === undefined) {
      return t(
        "Window unknown — falling back to the host compaction policy",
        "窗口未知 — 回退宿主压缩策略",
      );
    }
    return t(
      `No safe threshold in window ${formatWindowTokens(policy.windowTokens)} — falling back to the host compaction policy`,
      `窗口 ${formatWindowTokens(policy.windowTokens)} 内没有安全临界点 — 回退宿主压缩策略`,
    );
  }
  const windowText = formatWindowTokens(policy.windowTokens);
  const reserve = formatTokens(policy.reserveTokens);
  const critical = formatTokens(policy.criticalTokens);
  const base =
    policy.strategy === "percent" && policy.percent !== undefined
      ? t(
          `Effective window ${windowText} · at ${policy.percent}% reserve ${reserve} · critical ${critical} Tokens`,
          `有效窗口 ${windowText} · ${policy.percent}% 时预留 ${reserve} · 临界 ${critical} Tokens`,
        )
      : t(
          `Effective window ${windowText} · reserve ${reserve} · critical ${critical} Tokens`,
          `有效窗口 ${windowText} · 预留 ${reserve} · 临界 ${critical} Tokens`,
        );
  if (policy.status === "fallback" && policy.fallbackReason) {
    return `${base}${t(` (host fallback: ${policy.fallbackReason})`, `（已回退宿主策略：${policy.fallbackReason}）`)}`;
  }
  return base;
}

function localizeWarning(warning: CompactionWarning): string {
  switch (warning.code) {
    case "unknown_window":
      return t(
        "session model window is unknown; host compaction policy is used",
        "会话模型窗口未知；已回退宿主压缩策略",
      );
    case "invalid_window":
      return t("model window is invalid; host compaction policy is used", "模型窗口无效；已回退宿主压缩策略");
    case "invalid_strategy":
      return t("trigger strategy is invalid; host reserve policy is used", "触发策略无效；已回退宿主预留策略");
    case "invalid_percent":
      return t("trigger percent is invalid; host reserve policy is used", "触发比例无效；已回退宿主预留策略");
    case "invalid_reserve":
      return t("reserve value is invalid; host reserve policy is used", "预留值无效；已回退宿主预留策略");
    case "invalid_keep_recent":
      return t("keep-recent value is invalid; host keep-recent is used", "近期保留值无效；已回退宿主近期保留值");
    case "reserve_insufficient":
      return t("reserve may be too small for summary request and response", "预留可能不足以容纳摘要请求与响应");
    case "reserve_exceeds_window":
      return t("reserve is not smaller than the model window", "预留不小于模型窗口");
    case "keep_recent_too_large":
      return t("keep-recent is not smaller than the model window", "近期保留量不小于模型窗口");
    case "no_compactable_prefix":
      return t("keep-recent leaves no compactable prefix", "近期保留量导致没有可压缩前缀");
    case "small_window":
      return t("window is small for reserve plus keep-recent", "窗口相对预留与近期保留量过小");
  }
}

function localizeDiagnostic(diagnostic: CompactionDiagnostic): string {
  const message = diagnostic.message;
  switch (diagnostic.code) {
    case "invalid_settings_shape":
      return t("Compaction settings must be an object.", "压缩设置必须是对象。");
    case "invalid_strategy":
      return t("Trigger strategy must be reserve or percent.", "触发策略只能是预留上下文或百分比。");
    case "invalid_reserve_tokens":
    case "invalid_reserve":
      return t("Reserve tokens must be a non-negative safe integer.", "预留 Token 必须是非负安全整数。");
    case "invalid_percent":
      return t("Trigger percent must be an integer from 1 to 99.", "触发比例必须是 1 到 99 的整数。");
    case "invalid_keep_recent_tokens":
    case "invalid_keep_recent":
      return t("Keep-recent tokens must be a non-negative safe integer.", "近期保留 Token 必须是非负安全整数。");
    case "invalid_summary_model":
      return t('Compaction model must be exact "provider/model" or inherit.', "压缩模型必须是精确的 provider/model 或跟随当前模型。");
    case "summary_model_unavailable":
      return t(`Compaction model is not available in this host: ${message}`, `压缩模型在当前宿主不可用：${message}`);
    case "summary_endpoint_unresolved":
      return t(
        "Independent compaction model requires a resolved endpoint hash from host registry auth.",
        "独立压缩模型必须通过宿主注册表鉴权解析并保存端点哈希。",
      );
    case "summary_endpoint_unavailable":
      return t(`Compaction endpoint could not be resolved: ${message}`, `无法解析压缩端点：${message}`);
    case "summary_endpoint_mismatch":
      return t("Resolved endpoint does not match the selected compaction model.", "解析出的端点与所选压缩模型不一致。");
    case "invalid_endpoint_hash":
      return t("Compaction endpoint hash is invalid.", "压缩端点哈希无效。");
    case "invalid_thinking":
      return t("Thinking level is invalid.", "思考档位无效。");
    case "thinking_inactive":
      return t("Thinking level is inactive while following the session model.", "跟随会话模型时思考档位不生效。");
    case "unsupported_thinking":
      return t("Thinking level is not supported by the selected compaction model.", "所选压缩模型不支持该思考档位。");
    case "invalid_reuse_cache":
      return t("Reuse cache must be on or off.", "复用缓存必须为开启或关闭。");
    case "invalid_consent":
      return t("Cross-provider consent must bind to the selected provider and model.", "跨供应商同意必须绑定所选供应商与模型。");
    case "cross_provider_consent_required":
      return t(
        "Sending compaction history to another provider requires explicit consent bound to that model.",
        "向其他供应商发送压缩历史需要明确同意并绑定目标模型。",
      );
    case "consent_inactive":
      return t("Cross-provider consent is inactive in follow mode.", "跟随模式下跨供应商同意不生效。");
    case "consent_cleared":
      return t("Stale cross-provider consent was cleared.", "过期跨供应商同意已清除。");
    case "persistence_failed":
      return t("Failed to persist compaction settings.", "压缩设置保存失败。");
    case "persistence_mismatch":
      return t("Compaction settings did not read back as written.", "压缩设置写入后校验不一致。");
    case "unknown_window":
    case "invalid_window":
    case "reserve_insufficient":
    case "reserve_exceeds_window":
    case "keep_recent_too_large":
    case "no_compactable_prefix":
    case "small_window":
      return localizeWarning({ code: diagnostic.code, message });
  }
}

/** Build the panel entries for the current explicit settings and policy. */
export function buildCompactionMenuItems(
  settings: ForgeCompactionSettings,
  policy: EffectiveCompactionPolicy,
  host?: HostCompactionSettings | null,
): CompactionMenuItem[] {
  const hostKeep = isValidCompactionTokenCount(host?.keepRecentTokens)
    ? host.keepRecentTokens
    : DEFAULT_COMPACTION_KEEP_RECENT_TOKENS;
  const selectedStrategy = policy.strategy;
  const items: CompactionMenuItem[] = [];

  items.push({
    id: "strategy",
    label: t(
      `Trigger strategy (current: ${selectedStrategy === "percent" ? "Percent" : "Reserve context"})`,
      `触发策略（当前：${selectedStrategy === "percent" ? "百分比" : "预留上下文"}）`,
    ),
  });

  if (selectedStrategy === "percent") {
    const percent = settings.percent ?? DEFAULT_COMPACTION_PERCENT;
    items.push({
      id: "percent",
      label: t(
        `Trigger percent (current: ${percent}%${settings.percent === undefined ? " · default" : ""})`,
        `触发比例（当前：${percent}%${settings.percent === undefined ? " · 初值" : ""}）`,
      ),
    });
  } else {
    const reserve = policy.reserveTokens;
    items.push({
      id: "reserve",
      label: t(
        `Reserve context (current: ${formatTokens(reserve)} Tokens${settings.reserveTokens === undefined ? " · inherited from host" : ""})`,
        `预留上下文（当前：${formatTokens(reserve)} Tokens${settings.reserveTokens === undefined ? " · 继承宿主" : ""}）`,
      ),
    });
  }

  const keepRecent = settings.keepRecentTokens ?? hostKeep;
  items.push({
    id: "keepRecent",
    label: t(
      `Keep recent context (current: ${formatTokens(keepRecent)} Tokens${settings.keepRecentTokens === undefined ? " · inherited from host" : ""})`,
      `保留近期上下文（当前：${formatTokens(keepRecent)} Tokens${settings.keepRecentTokens === undefined ? " · 继承宿主" : ""}）`,
    ),
  });

  const currentModel = settings.summaryModel;
  items.push({
    id: "summaryModel",
    label: currentModel
      ? t(`Compaction model (current: ${currentModel})`, `压缩模型（当前：${currentModel}）`)
      : t("Compaction model (current: Follow current model)", "压缩模型（当前：跟随当前模型）"),
  });

  if (currentModel) {
    const thinkingLabel =
      settings.thinking === undefined
        ? t("model default", "模型默认")
        : settings.thinking === "off"
          ? t("off (none)", "off（无）")
          : settings.thinking;
    items.push({
      id: "thinking",
      label: t(`Thinking level (current: ${thinkingLabel})`, `思考档位（当前：${thinkingLabel}）`),
    });
  } else {
    const cacheLabel =
      settings.reuseCache === false
        ? t("Off", "关闭")
        : settings.reuseCache === true ? t("Best effort", "尽量复用") : t("Pi default", "Pi 默认");
    items.push({
      id: "reuseCache",
      label: t(`Reuse context cache (current: ${cacheLabel})`, `复用上下文缓存（当前：${cacheLabel}）`),
    });
  }

  items.push({
    id: "resetAll",
    label: t("↺ Reset compaction to defaults (88%, Pi summaries)", "↺ 重置全部压缩设置（88%，Pi 摘要）"),
  });
  return items;
}

function parseNumericInput(value: string): { kind: "inherit" } | { kind: "value"; value: number } | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const lower = trimmed.toLowerCase();
  if (lower === "inherit" || lower === "default" || lower === "reset") return { kind: "inherit" };
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return null;
  return { kind: "value", value: parsed };
}

async function commitCompactionPatch(
  ctx: CompactionMenuCtx,
  env: CompactionMenuEnvironment,
  patch: CompactionSettingsPatch,
): Promise<boolean> {
  if (env.isCurrent && !env.isCurrent()) return false;
  const session = env.getSessionModel?.();
  const windowTokens = env.getWindowTokens?.() ?? session?.contextWindow;
  const options: CompactionValidationOptions = {
    modelRegistry: env.modelRegistry,
    sessionModel: session,
    host: env.getHostSettings?.(),
    ...(windowTokens !== undefined ? { windowTokens } : {}),
    maxOutputTokens: session?.maxTokens,
    isCurrent: env.isCurrent,
  };

  let result = await updateCompactionSettings(patch, options);
  if (env.isCurrent && !env.isCurrent()) return false;
  const consentError = result.diagnostics.find(
    (diagnostic) => diagnostic.code === "cross_provider_consent_required",
  );
  if (!result.ok && result.requiresConsent && consentError) {
    const target = result.requiresConsent;
    const origin = result.endpoint?.origin;
    const originEn = origin
      ? `Target endpoint origin: ${origin} (credentials and path are not shown).`
      : "Target endpoint origin is unavailable.";
    const originZh = origin
      ? `目标端点 origin：${origin}（不展示凭据与路径）。`
      : "目标端点 origin 不可用。";
    const approved = await ctx.ui.confirm(
      t(
        `Send compaction history to provider "${target.provider}"?`,
        `将压缩历史发送给供应商「${target.provider}」？`,
      ),
      t(
        `Model ${target.modelRef} will generate summaries. ${originEn} Only compaction history is sent to ${target.provider}; the chat model, thinking level and tools stay unchanged. If the target is unavailable before sending, compaction falls back to the session model.`,
        `将使用模型 ${target.modelRef} 生成摘要。${originZh} 仅压缩历史会发送给 ${target.provider}；聊天模型、思考档位和工具保持不变。发送前若目标不可用，将回退到会话模型。`,
      ),
    );
    if (env.isCurrent && !env.isCurrent()) return false;
    if (!approved) {
      ctx.ui.notify(
        t(
          "Not saved: cross-provider summarization was not approved.",
          "未保存：未同意跨供应商摘要。",
        ),
        "info",
      );
      return false;
    }
    result = await updateCompactionSettings({ ...patch, crossProviderConsent: target }, options);
    if (env.isCurrent && !env.isCurrent()) return false;
  }

  if (env.isCurrent && !env.isCurrent()) return false;
  if (!result.ok) {
    const firstError = result.diagnostics.find((diagnostic) => diagnostic.severity === "error");
    ctx.ui.notify(
      firstError
        ? localizeDiagnostic(firstError)
        : t("Invalid compaction settings; nothing saved.", "压缩设置无效；未保存。"),
      "warning",
    );
    return false;
  }
  if (!result.persisted) {
    ctx.ui.notify(
      t(
        "Failed to persist compaction settings; effective settings are unchanged.",
        "压缩设置持久化失败；生效设置未改变。",
      ),
      "warning",
    );
    return false;
  }
  const warnings = result.diagnostics.filter(
    (diagnostic) => diagnostic.severity === "warning" && diagnostic.code !== "thinking_inactive",
  );
  const saved = t(
    "Compaction settings saved to global forgeharness.json.",
    "压缩设置已保存到全局 forgeharness.json。",
  );
  const targetOrigin =
    result.endpoint && result.settings.summaryModel
      ? t(
          `Target endpoint origin: ${result.endpoint.origin}.`,
          `目标端点 origin：${result.endpoint.origin}。`,
        )
      : "";
  const summary = targetOrigin ? `${saved} ${targetOrigin}` : saved;
  if (warnings.length > 0) {
    ctx.ui.notify(`${summary} ${warnings.map(localizeDiagnostic).join(" ")}`, "warning");
  } else {
    ctx.ui.notify(summary, "info");
  }
  return true;
}

/**
 * /agents → Settings → Context compaction submenu.
 *
 * Auto-compaction enablement is shown from the host and is never turned back
 * on here. Cancelling any picker/input, declining cross-provider consent, or
 * choosing a no-op leaves the global file untouched.
 */
export async function showCompactionSettingsMenu(
  ctx: CompactionMenuCtx,
  env: CompactionMenuEnvironment = {},
): Promise<void> {
  while (true) {
    if (env.isCurrent && !env.isCurrent()) return;
    const runtime = readRuntimeCompaction();
    const settings = sanitizeStoredSettings(runtime);
    const claimed = env.hasSummaryOwner?.() ?? false;
    const session = env.getSessionModel?.();
    const host = env.getHostSettings?.() ?? {};
    const windowTokens = env.getWindowTokens?.() ?? session?.contextWindow;
    const policy = resolveCompactionPolicy({
      windowTokens,
      host,
      settings: runtime,
      maxOutputTokens: session?.maxTokens,
    });
    const items = buildCompactionMenuItems(settings, policy, host);
    const autoEnabled = host.enabled !== false;
    let endpointInfo: CompactionEndpointInfo | undefined;
    let endpointNotice: string | undefined;
    if (settings.summaryModel) {
      const resolved = await resolveSummaryEndpoint(settings.summaryModel, env.modelRegistry);
      if (resolved.ok) {
        endpointInfo = resolved.endpoint;
        if (
          !settings.summaryEndpointHash ||
          settings.summaryEndpointHash !== resolved.endpoint.hash
        ) {
          endpointNotice = t(
            "endpoint changed from the stored hash; re-saving requires approval",
            "端点已与已保存哈希不同；重新保存需要确认",
          );
        }
      } else {
        endpointNotice = resolved.reason;
      }
    }
    const titleLines = [
      t("Context compaction · global settings", "上下文压缩 · 全局设置"),
      autoEnabled
        ? t(
            "Auto compaction: enabled (host-controlled; manual compaction remains available)",
            "自动压缩：开启（由宿主控制；手动压缩始终可用）",
          )
        : t(
            "Auto compaction: disabled (host-controlled; manual compaction remains available)",
            "自动压缩：关闭（由宿主控制；手动压缩始终可用）",
          ),
      ...(claimed ? [t("Another extension claimed summaries. Pi controls the trigger; Forge preferences are inactive.",
        "其他扩展已接管摘要。触发由 Pi 控制，Forge 偏好暂停生效。"),
        policyPreviewText(resolveCompactionPolicy({ windowTokens, host, settings: { strategy: "reserve" } }))] : [policyPreviewText(policy)]),
    ];
    if (!claimed && !policy.fallbackReason) {
      titleLines.push(policy.source === "host"
        ? t("Trigger: Pi model reserve", "触发来源：Pi 模型预留量")
        : settings.strategy !== undefined || settings.percent !== undefined || settings.reserveTokens !== undefined
          ? t("Trigger: Forge preference", "触发来源：Forge 已保存偏好")
          : t("Trigger: Forge default", "触发来源：Forge 默认值"));
    }
    if (!claimed && settings.summaryModel) {
      titleLines.push(
        t(
          "Independent summary model: thinking applies to summaries only; session-model cache reuse is inactive.",
          "独立摘要模型：思考档位仅用于摘要；不复用会话模型缓存。",
        ),
      );
      if (endpointInfo) {
        titleLines.push(
          t(
            `Compaction target endpoint origin: ${endpointInfo.origin} (credentials and path hidden)`,
            `压缩目标端点 origin：${endpointInfo.origin}（不展示凭据与路径）`,
          ),
        );
      }
      if (endpointNotice) {
        titleLines.push(t(`Endpoint notice: ${endpointNotice}`, `端点提示：${endpointNotice}`));
      }
    } else if (!claimed) {
      titleLines.push(
        t(
          settings.reuseCache === undefined ? "Pi generates summaries. Select a cache preference to use Forge summaries." : "Forge summaries follow the session model.",
          settings.reuseCache === undefined ? "摘要由 Pi 生成。选择缓存偏好可使用 Forge 摘要。" : "Forge 摘要跟随会话模型。",
        ),
      );
    }
    if (policy.warnings.length > 0) {
      titleLines.push(
        t("Notice: ", "提示：") + policy.warnings.map(localizeWarning).join("; "),
      );
    }

    const labels = items.map((item) => item.label);
    const selected = await ctx.ui.select(titleLines.join("\n"), labels);
    if (!selected) return;
    const item = items.find((candidate) => candidate.label === selected);
    if (!item) {
      ctx.ui.notify(
        t("Invalid compaction option — please select again.", "无效的压缩选项 — 请重新选择。"),
        "warning",
      );
      continue;
    }

    if (item.id === "strategy") {
      const options = [
        {
          value: "reserve" as const,
          label: t(
            "Reserve context — inherit or override host reserve tokens",
            "预留上下文 — 继承或覆盖宿主预留 Token",
          ),
        },
        {
          value: "percent" as const,
          label: t(
            "Percent — trigger at a percentage of each session model window",
            "百分比 — 按每个会话模型窗口的百分比触发",
          ),
        },
      ];
      const choice = await ctx.ui.select(
        t("Trigger strategy (only these two are supported)", "触发策略（仅支持这两种）"),
        options.map((option) => option.label),
      );
      if (!choice) continue;
      const picked = options.find((option) => option.label === choice);
      if (!picked) {
        ctx.ui.notify(t("Invalid trigger strategy.", "无效的触发策略。"), "warning");
        continue;
      }
      if (picked.value === settings.strategy) {
        ctx.ui.notify(
          t(`Trigger strategy already ${picked.value}.`, `触发策略已经是 ${picked.value}。`),
          "info",
        );
        continue;
      }
      await commitCompactionPatch(ctx, env, { strategy: picked.value });
      continue;
    }

    if (item.id === "reserve") {
      const hostReserve = isValidCompactionTokenCount(host.reserveTokens)
        ? host.reserveTokens
        : DEFAULT_COMPACTION_RESERVE_TOKENS;
      const current = settings.reserveTokens ?? hostReserve;
      const typed = await ctx.ui.input(
        t(
          `Reserve context tokens (0–${MAX_COMPACTION_TOKENS}; "inherit" restores host)`,
          `预留上下文 Token（0–${MAX_COMPACTION_TOKENS}；输入 inherit 恢复继承宿主）`,
        ),
        String(current),
      );
      if (typed === undefined) continue;
      const parsed = parseNumericInput(typed);
      if (!parsed) {
        ctx.ui.notify(
          t("Reserve tokens must be a non-negative integer.", "预留 Token 必须是非负整数。"),
          "warning",
        );
        continue;
      }
      if (parsed.kind === "inherit") {
        if (settings.reserveTokens === undefined) {
          ctx.ui.notify(t("Reserve already inherits host.", "预留已经继承宿主。"), "info");
          continue;
        }
        await commitCompactionPatch(ctx, env, { reserveTokens: undefined });
      } else {
        await commitCompactionPatch(ctx, env, { reserveTokens: parsed.value });
      }
      continue;
    }

    if (item.id === "percent") {
      const current = settings.percent ?? DEFAULT_COMPACTION_PERCENT;
      const typed = await ctx.ui.input(
        t(
          `Trigger percent (${MIN_COMPACTION_PERCENT}–${MAX_COMPACTION_PERCENT}; "inherit" restores default ${DEFAULT_COMPACTION_PERCENT}%)`,
          `触发比例（${MIN_COMPACTION_PERCENT}–${MAX_COMPACTION_PERCENT}；输入 inherit 恢复初值 ${DEFAULT_COMPACTION_PERCENT}%）`,
        ),
        String(current),
      );
      if (typed === undefined) continue;
      const parsed = parseNumericInput(typed);
      if (!parsed) {
        ctx.ui.notify(
          t(
            `Trigger percent must be an integer from ${MIN_COMPACTION_PERCENT} to ${MAX_COMPACTION_PERCENT}.`,
            `触发比例必须是 ${MIN_COMPACTION_PERCENT} 到 ${MAX_COMPACTION_PERCENT} 的整数。`,
          ),
          "warning",
        );
        continue;
      }
      if (parsed.kind === "inherit") {
        if (settings.percent === undefined) {
          ctx.ui.notify(
            t(`Trigger percent already uses default ${DEFAULT_COMPACTION_PERCENT}%.`, `触发比例已经使用初值 ${DEFAULT_COMPACTION_PERCENT}%。`),
            "info",
          );
          continue;
        }
        await commitCompactionPatch(ctx, env, { percent: undefined });
      } else if (parsed.value < MIN_COMPACTION_PERCENT || parsed.value > MAX_COMPACTION_PERCENT) {
        ctx.ui.notify(
          t(
            `Trigger percent must be an integer from ${MIN_COMPACTION_PERCENT} to ${MAX_COMPACTION_PERCENT}.`,
            `触发比例必须是 ${MIN_COMPACTION_PERCENT} 到 ${MAX_COMPACTION_PERCENT} 的整数。`,
          ),
          "warning",
        );
        continue;
      } else {
        await commitCompactionPatch(ctx, env, { percent: parsed.value });
      }
      continue;
    }

    if (item.id === "keepRecent") {
      const hostKeep = isValidCompactionTokenCount(host.keepRecentTokens)
        ? host.keepRecentTokens
        : DEFAULT_COMPACTION_KEEP_RECENT_TOKENS;
      const current = settings.keepRecentTokens ?? hostKeep;
      const typed = await ctx.ui.input(
        t(
          `Keep recent context tokens (0–${MAX_COMPACTION_TOKENS}; "inherit" restores host)`,
          `保留近期上下文 Token（0–${MAX_COMPACTION_TOKENS}；输入 inherit 恢复继承宿主）`,
        ),
        String(current),
      );
      if (typed === undefined) continue;
      const parsed = parseNumericInput(typed);
      if (!parsed) {
        ctx.ui.notify(
          t("Keep-recent tokens must be a non-negative integer.", "近期保留 Token 必须是非负整数。"),
          "warning",
        );
        continue;
      }
      if (parsed.kind === "inherit") {
        if (settings.keepRecentTokens === undefined) {
          ctx.ui.notify(t("Keep-recent already inherits host.", "近期保留已经继承宿主。"), "info");
          continue;
        }
        await commitCompactionPatch(ctx, env, { keepRecentTokens: undefined });
      } else {
        await commitCompactionPatch(ctx, env, { keepRecentTokens: parsed.value });
      }
      continue;
    }

    if (item.id === "summaryModel") {
      const available = readAvailableModels(env.modelRegistry);
      const currentRef = settings.summaryModel ?? "inherit";
      const options: Array<{ value: string; label: string }> = [
        {
          value: "inherit",
          label: t(
            `Follow current session model${currentRef === "inherit" ? " ◀ current" : ""}`,
            `跟随当前会话模型${currentRef === "inherit" ? " ◀ 当前" : ""}`,
          ),
        },
      ];
      if (available.ok) {
        const seen = new Set<string>();
        const models = [...available.models].sort((a, b) =>
          `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`),
        );
        for (const model of models) {
          const ref = modelRefOf(model);
          if (seen.has(ref)) continue;
          seen.add(ref);
          const name = (model as ModelEntry & { name?: string }).name;
          options.push({
            value: ref,
            label: `${ref}${typeof name === "string" && name && name !== ref ? ` — ${name}` : ""}${currentRef === ref ? " ◀ current" : ""}`,
          });
        }
      } else {
        ctx.ui.notify(
          t(
            `Available compaction models could not be listed: ${available.reason}`,
            `无法列出可用压缩模型：${available.reason}`,
          ),
          "warning",
        );
      }
      const choice = await ctx.ui.select(
        t("Compaction model", "压缩模型"),
        options.map((option) => option.label),
      );
      if (!choice) continue;
      const picked = options.find((option) => option.label === choice);
      if (!picked) {
        ctx.ui.notify(t("Invalid compaction model option.", "无效的压缩模型选项。"), "warning");
        continue;
      }
      if (picked.value === currentRef) {
        ctx.ui.notify(t("Compaction model unchanged.", "压缩模型未改变。"), "info");
        continue;
      }
      if (picked.value === "inherit") {
        await commitCompactionPatch(ctx, env, {
          summaryModel: undefined,
          thinking: undefined,
          crossProviderConsent: undefined,
        });
      } else {
        await commitCompactionPatch(ctx, env, {
          summaryModel: picked.value,
          thinking: undefined,
          crossProviderConsent: undefined,
        });
      }
      continue;
    }

    if (item.id === "thinking") {
      const ref = settings.summaryModel;
      if (!ref) continue;
      const lookup = lookupAvailableModel(ref, env.modelRegistry);
      if (!lookup.ok) {
        ctx.ui.notify(
          t(
            `Thinking levels for ${ref} could not be verified: ${lookup.reason}`,
            `无法验证 ${ref} 的思考档位：${lookup.reason}`,
          ),
          "warning",
        );
        continue;
      }
      const options: Array<{ value: string | undefined; label: string }> = [
        {
          value: undefined,
          label: t(
            `Model default${settings.thinking === undefined ? " ◀ current" : ""}`,
            `模型默认${settings.thinking === undefined ? " ◀ 当前" : ""}`,
          ),
        },
        ...lookup.supportedThinking.map((level) => ({
          value: level as string | undefined,
          label: `${level === "off" ? t("off (none)", "off（无）") : level}${settings.thinking === level ? " ◀ current" : ""}`,
        })),
      ];
      const choice = await ctx.ui.select(
        t(`Thinking level for ${ref}`, `${ref} 的思考档位`),
        options.map((option) => option.label),
      );
      if (!choice) continue;
      const picked = options.find((option) => option.label === choice);
      if (!picked) {
        ctx.ui.notify(t("Invalid thinking level option.", "无效的思考档位选项。"), "warning");
        continue;
      }
      if (picked.value === settings.thinking) {
        ctx.ui.notify(t("Thinking level unchanged.", "思考档位未改变。"), "info");
        continue;
      }
      if (picked.value === undefined) {
        await commitCompactionPatch(ctx, env, { thinking: undefined });
      } else {
        const parsed = parseThinkingLevel(picked.value);
        if (!parsed) {
          ctx.ui.notify(t("Invalid thinking level option.", "无效的思考档位选项。"), "warning");
          continue;
        }
        await commitCompactionPatch(ctx, env, { thinking: parsed });
      }
      continue;
    }

    if (item.id === "reuseCache") {
      const current = settings.reuseCache;
      const options = [
        { value: undefined, label: t("Pi default — native summaries", "Pi 默认 — 原生摘要") },
        {
          value: true,
          label: t(
            `Best effort — reuse the sent prefix when available${current ? " ◀ current" : ""}`,
            `尽量复用 — 可用时复用已发送前缀${current ? " ◀ 当前" : ""}`,
          ),
        },
        {
          value: false,
          label: t(
            `Off — do not reuse the session prefix${current === false ? " ◀ current" : ""}`,
            `关闭 — 不复用会话前缀${current === false ? " ◀ 当前" : ""}`,
          ),
        },
      ];
      const choice = await ctx.ui.select(
        t("Reuse context cache for summaries", "摘要是否复用上下文缓存"),
        options.map((option) => option.label),
      );
      if (!choice) continue;
      const picked = options.find((option) => option.label === choice);
      if (!picked) {
        ctx.ui.notify(t("Invalid cache-reuse option.", "无效的缓存复用选项。"), "warning");
        continue;
      }
      if (picked.value === current) {
        ctx.ui.notify(t("Cache reuse unchanged.", "缓存复用设置未改变。"), "info");
        continue;
      }
      await commitCompactionPatch(ctx, env, { reuseCache: picked.value });
      continue;
    }

    if (item.id === "resetAll") {
      const approved = await ctx.ui.confirm(
        t("Reset compaction settings?", "重置压缩设置？"),
        t(
          "All Forge compaction overrides are removed; restore the 88% trigger and Pi summaries.",
          "将移除全部 Forge 压缩覆盖；恢复 88% 触发和 Pi 原生摘要。",
        ),
      );
      if (env.isCurrent && !env.isCurrent()) return;
      if (!approved) continue;
      if (resetCompactionSettings()) {
        ctx.ui.notify(
          t("Restored the 88% trigger and Pi summaries.", "已恢复 88% 触发和 Pi 原生摘要。"),
          "info",
        );
      } else {
        ctx.ui.notify(
          t("Failed to reset compaction settings; effective settings are unchanged.", "压缩设置重置失败；生效设置未改变。"),
          "warning",
        );
      }
      continue;
    }
  }
}
