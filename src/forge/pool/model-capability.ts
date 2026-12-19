/**
 * Host-faithful model and thinking capability evaluation.
 *
 * Uses Pi 1.10.0's exported getSupportedThinkingLevels (from pi-ai) rather
 * than reimplementing a guess from thinkingLevelMap. Fixed model references
 * are resolved exactly by the first '/'; fuzzy matching is never accepted as
 * proof that a fixed configuration is valid.
 */
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { THINKING_LEVELS, parseThinkingLevel } from "../../types.js";
import { splitRoleModelRef } from "./validation.js";
import type { ModelEntry, ModelRegistry } from "../../model-resolver.js";

export interface ModelLike extends ModelEntry {
  reasoning?: boolean;
  thinkingLevelMap?: Record<string, string | null>;
}

export type ModelStatus =
  | "inherit"
  | "available"
  | "unavailable"
  | "unverified"
  | "invalid";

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

export type ThinkingStatus =
  | "inherit"
  | "supported"
  | "unsupported"
  | "unverified"
  | "invalid";

export interface ThinkingCapability {
  status: ThinkingStatus;
  value?: string;
  supportedThinking: string[];
  verified: boolean;
  canDispatch: boolean;
  blocking: boolean;
  reason?: string;
}

export function hostSupportedThinkingLevels(model: unknown): string[] {
  try {
    return [...(getSupportedThinkingLevels(model as never) as readonly string[])];
  } catch (error) {
    throw new Error(`Host thinking capability lookup failed: ${(error as Error).message}`);
  }
}

function safeAvailable<T extends ModelEntry>(registry: ModelRegistry<T>): T[] {
  return registry.getAvailable?.() ?? registry.getAll();
}

function safeAll<T extends ModelEntry>(registry: ModelRegistry<T>): T[] {
  return registry.getAll();
}

export function evaluateModel(
  modelRef: string | undefined,
  registry?: ModelRegistry,
): ModelCapability {
  if (modelRef === undefined || modelRef.trim() === "") {
    return {
      status: "inherit",
      supportedThinking: [],
      verified: true,
      canDispatch: true,
      blocking: false,
      reason: "Inherits the parent session model at dispatch.",
    };
  }

  const parsed = splitRoleModelRef(modelRef);
  if ("error" in parsed) {
    return {
      status: "invalid",
      modelRef,
      supportedThinking: [],
      verified: false,
      canDispatch: false,
      blocking: true,
      reason: parsed.error,
    };
  }

  const base = {
    modelRef: parsed.ref,
    provider: parsed.provider,
    modelId: parsed.modelId,
    supportedThinking: [] as string[],
  };

  if (!registry) {
    return {
      ...base,
      status: "unverified",
      verified: false,
      canDispatch: false,
      blocking: false,
      reason: "Model registry is unavailable; fixed model cannot be verified in this host context.",
    };
  }

  let available: ModelEntry[];
  let all: ModelEntry[];
  try {
    available = safeAvailable(registry);
    all = safeAll(registry);
  } catch (error) {
    return {
      ...base,
      status: "unverified",
      verified: false,
      canDispatch: false,
      blocking: false,
      reason: `Model catalog could not be read: ${(error as Error).message}`,
    };
  }

  const matchesRef = (entry: ModelEntry) =>
    entry.provider === parsed.provider && entry.id === parsed.modelId;
  const availableMatch = available.find(matchesRef) as ModelLike | undefined;
  if (availableMatch) {
    let supportedThinking: string[];
    try {
      supportedThinking = hostSupportedThinkingLevels(availableMatch);
    } catch (error) {
      return {
        ...base,
        model: availableMatch,
        status: "unverified",
        verified: false,
        canDispatch: false,
        blocking: false,
        reason: (error as Error).message,
      };
    }
    return {
      ...base,
      model: availableMatch,
      status: "available",
      supportedThinking,
      verified: true,
      canDispatch: true,
      blocking: false,
    };
  }

  const known = all.find(matchesRef) as ModelLike | undefined;
  if (known) {
    return {
      ...base,
      model: known,
      status: "unavailable",
      verified: true,
      canDispatch: false,
      blocking: true,
      reason: `Model ${parsed.ref} is registered but not available (configure credentials or choose an available model).`,
    };
  }

  if (available.length === 0 && all.length === 0) {
    return {
      ...base,
      status: "unavailable",
      verified: true,
      canDispatch: false,
      blocking: true,
      reason: "The model catalog is empty; the fixed model does not exist in this host.",
    };
  }

  return {
    ...base,
    status: "unavailable",
    verified: true,
    canDispatch: false,
    blocking: true,
    reason: `Model ${parsed.ref} is not registered in the model catalog (exact match required; no fuzzy substitution).`,
  };
}

export function evaluateThinking(
  modelRef: string | undefined,
  thinking: string | undefined,
  registry?: ModelRegistry,
  preEvaluatedModel?: ModelCapability,
): ThinkingCapability {
  if (thinking === undefined || thinking === "" || thinking === "inherit") {
    return {
      status: "inherit",
      supportedThinking: preEvaluatedModel?.supportedThinking ?? [],
      verified: true,
      canDispatch: true,
      blocking: false,
      reason: "Inherits reasoning level from dispatch context.",
    };
  }

  if (!parseThinkingLevel(thinking)) {
    return {
      status: "invalid",
      value: thinking,
      supportedThinking: [],
      verified: false,
      canDispatch: false,
      blocking: true,
      reason: `Invalid thinking level "${thinking}". Allowed: ${THINKING_LEVELS.join(", ")}.`,
    };
  }

  const model = preEvaluatedModel ?? evaluateModel(modelRef, registry);
  if (model.status === "inherit") {
    return {
      status: "unverified",
      value: thinking,
      supportedThinking: [],
      verified: false,
      canDispatch: false,
      blocking: false,
      reason: `Thinking "${thinking}" is set without a fixed model; support depends on the inherited model at dispatch.`,
    };
  }
  if (model.status === "available") {
    if (model.supportedThinking.includes(thinking)) {
      return {
        status: "supported",
        value: thinking,
        supportedThinking: model.supportedThinking,
        verified: true,
        canDispatch: true,
        blocking: false,
      };
    }
    return {
      status: "unsupported",
      value: thinking,
      supportedThinking: model.supportedThinking,
      verified: true,
      canDispatch: false,
      blocking: true,
      reason: `Thinking level "${thinking}" is not supported by ${model.modelRef}; supported: ${model.supportedThinking.join(", ") || "none"}.`,
    };
  }
  if (model.status === "unverified") {
    return {
      status: "unverified",
      value: thinking,
      supportedThinking: [],
      verified: false,
      canDispatch: false,
      blocking: false,
      reason: `Thinking "${thinking}" cannot be verified because the model is unverified.`,
    };
  }
  return {
    status: "unverified",
    value: thinking,
    supportedThinking: [],
    verified: false,
    canDispatch: false,
    blocking: false,
    reason: `Thinking "${thinking}" cannot be verified because the fixed model is invalid or unavailable.`,
  };
}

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

export function evaluateModelAndThinking(
  modelRef: string | undefined,
  thinking: string | undefined,
  registry?: ModelRegistry,
): ModelThinkingEvaluation {
  const model = evaluateModel(modelRef, registry);
  const thinkingResult = evaluateThinking(modelRef, thinking, registry, model);
  const diagnostics: RoleCapabilityDiagnostic[] = [];

  if (model.status === "invalid") {
    diagnostics.push({
      field: "model",
      code: "model-invalid",
      message: model.reason ?? "Invalid model reference.",
      severity: "error",
      blocking: true,
    });
  } else if (model.status === "unavailable") {
    diagnostics.push({
      field: "model",
      code: "model-unavailable",
      message: model.reason ?? "Fixed model is unavailable.",
      severity: "error",
      blocking: true,
    });
  } else if (model.status === "unverified") {
    diagnostics.push({
      field: "model",
      code: "model-unverified",
      message: model.reason ?? "Fixed model could not be verified.",
      severity: "warning",
      blocking: false,
    });
  }

  if (thinkingResult.status === "invalid") {
    diagnostics.push({
      field: "thinking",
      code: "thinking-invalid",
      message: thinkingResult.reason ?? "Invalid thinking level.",
      severity: "error",
      blocking: true,
    });
  } else if (thinkingResult.status === "unsupported") {
    diagnostics.push({
      field: "thinking",
      code: "thinking-unsupported",
      message: thinkingResult.reason ?? "Thinking level is not supported by the selected model.",
      severity: "error",
      blocking: true,
    });
  } else if (thinkingResult.status === "unverified") {
    diagnostics.push({
      field: "thinking",
      code: "thinking-unverified",
      message: thinkingResult.reason ?? "Thinking level could not be verified in this host context.",
      severity: "warning",
      blocking: false,
    });
  }

  const blocking = diagnostics.some((d) => d.blocking);
  const needsUnverifiedConfirm = diagnostics.some(
    (d) => d.severity === "warning" && (d.code === "model-unverified" || d.code === "thinking-unverified"),
  );
  return { model, thinking: thinkingResult, blocking, needsUnverifiedConfirm, diagnostics };
}

/**
 * Re-evaluate an existing thinking choice after the fixed model changes.
 * Invalid values are preserved (never silently clamped); the returned
 * diagnostics tell the UI why saving is blocked and what to fix.
 */
export function reviewThinkingAfterModelChange(
  modelRef: string | undefined,
  thinking: string | undefined,
  registry?: ModelRegistry,
): ModelThinkingEvaluation {
  return evaluateModelAndThinking(modelRef, thinking, registry);
}

export function describeModelChoice(model: ModelLike): string {
  const reasoning = model.reasoning === false ? "no reasoning" : model.reasoning === true ? "reasoning" : "reasoning unknown";
  return `${model.provider}/${model.id} (${reasoning})`;
}

export function listModelChoices(registry?: ModelRegistry): ModelLike[] {
  if (!registry) return [];
  try {
    return [...safeAvailable(registry)] as ModelLike[];
  } catch {
    return [];
  }
}
