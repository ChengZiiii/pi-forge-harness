import { type AgentConfig, type IsolationMode, type JoinMode, type ThinkingLevel } from "./types.js";
import { hostSupportedThinkingLevels } from "./forge/pool/model-capability.js";
import {
  findAvailableExact,
  modelRefOf,
  type ModelEntry,
  type ModelRegistry,
} from "./model-resolver.js";

interface AgentInvocationParams {
  model?: string;
  thinking?: string;
  max_turns?: number;
  run_in_background?: boolean;
  inherit_context?: boolean;
  isolated?: boolean;
  isolation?: IsolationMode;
}

function normalizeThinkingValue(value: unknown): { present: boolean; value?: string; invalid?: string } {
  if (value === undefined || value === null) return { present: false };
  if (typeof value !== "string") return { present: true, invalid: String(value) };
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "inherit") return { present: false };
  if (trimmed === "none") return { present: true, value: "off" };
  const allowed = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  if (allowed.includes(trimmed)) return { present: true, value: trimmed };
  return { present: true, invalid: trimmed };
}

function normalizeModelValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "inherit") return undefined;
  return trimmed;
}

export function resolveAgentInvocationConfig(
  agentConfig: AgentConfig | undefined,
  params: AgentInvocationParams,
): {
  modelInput?: string;
  modelFromParams: boolean;
  modelSource?: "pinned" | "task";
  thinking?: ThinkingLevel;
  thinkingSource?: "pinned" | "task";
  maxTurns?: number;
  inheritContext: boolean;
  runInBackground: boolean;
  isolated: boolean;
  isolation?: IsolationMode;
} {
  const roleName = agentConfig?.name ?? "role";
  const pinnedModel = normalizeModelValue(agentConfig?.model);
  const explicitModel = normalizeModelValue(params.model);
  if (pinnedModel && explicitModel && pinnedModel !== explicitModel) {
    throw new Error(
      `role "${roleName}" model is pinned to "${pinnedModel}"; cannot override with task model "${explicitModel}"`,
    );
  }
  const pinnedThinking = normalizeThinkingValue(agentConfig?.thinking);
  if (pinnedThinking.invalid) {
    throw new Error(`role "${roleName}" has invalid thinking level "${pinnedThinking.invalid}"`);
  }
  const explicitThinking = normalizeThinkingValue(params.thinking);
  if (pinnedThinking.present && explicitThinking.present && explicitThinking.invalid) {
    throw new Error(
      `role "${roleName}" thinking level is pinned to "${pinnedThinking.value}"; cannot override with task thinking "${explicitThinking.invalid}"`,
    );
  }
  if (pinnedThinking.present && explicitThinking.present && pinnedThinking.value !== explicitThinking.value) {
    throw new Error(
      `role "${roleName}" thinking level is pinned to "${pinnedThinking.value}"; cannot override with task thinking "${explicitThinking.value}"`,
    );
  }
  if (!pinnedThinking.present && explicitThinking.invalid) {
    throw new Error(`Invalid thinking level "${explicitThinking.invalid}"`);
  }

  const modelInput = pinnedModel ?? explicitModel;
  const modelSource = pinnedModel ? "pinned" : explicitModel ? "task" : undefined;
  // Param value is used only when the role does not pin thinking.
  const thinkingRaw = pinnedThinking.present
    ? pinnedThinking
    : explicitThinking;
  const thinkingSource = pinnedThinking.present ? "pinned" : explicitThinking.present ? "task" : undefined;
  return {
    modelInput,
    modelFromParams: !pinnedModel && Boolean(explicitModel),
    ...(modelSource ? { modelSource } : {}),
    thinking: thinkingRaw.value as ThinkingLevel | undefined,
    ...(thinkingSource ? { thinkingSource } : {}),
    // Param-first for max_turns. A caller's Agent(..., max_turns: N) must win
    // over the agent-profile default (CHE-28).
    maxTurns: params.max_turns ?? agentConfig?.maxTurns,
    inheritContext: agentConfig?.inheritContext ?? params.inherit_context ?? false,
    runInBackground: agentConfig?.runInBackground ?? params.run_in_background ?? false,
    isolated: agentConfig?.isolated ?? params.isolated ?? false,
    isolation: agentConfig?.isolation ?? params.isolation,
  };
}

export interface EffectiveModelSelectionInput {
  roleName?: string;
  agentModel?: string;
  agentThinking?: string;
  /** Explicit caller/task model string (already the tool/command parameter). */
  explicitModel?: string;
  /** Explicit caller/task thinking string. */
  explicitThinking?: string;
  /** Legacy resolved model object passed through SpawnOptions.model. */
  modelObject?: ModelEntry;
  /** Trusted merged setting subagentModel (host source); "inherit"/empty skips. */
  hostModelOverride?: string;
  parentModel?: ModelEntry;
  parentThinking?: string;
  registry?: ModelRegistry;
}

export interface EffectiveModelSelection {
  ok: true;
  model: ModelEntry;
  modelRef: string;
  provider: string;
  modelId: string;
  modelMode: "pinned" | "task" | "host" | "inherit";
  reasoning?: string;
  supportedThinking?: string[];
}

export interface EffectiveModelSelectionError {
  ok: false;
  code: "invalid_model" | "invalid_thinking" | "model_unavailable" | "thinking_unavailable" | "model_conflict" | "thinking_conflict";
  reason: string;
}

/**
 * Single effective model/reasoning resolution rule shared by previews,
 * snapshots, queue checks and actual execution:
 *   model: role pinned > task explicit > trusted setting pinned > parent inherit
 *   reasoning: role pinned > non-conflicting explicit > parent
 * Fixed references must exist in the host's fresh available set.
 */
export function resolveEffectiveModelSelection(
  input: EffectiveModelSelectionInput,
): EffectiveModelSelection | EffectiveModelSelectionError {
  const roleName = input.roleName ?? "role";
  const pinnedModel = normalizeModelValue(input.agentModel);
  const legacyRef = input.modelObject ? modelRefOf(input.modelObject) : undefined;
  const explicitModel = normalizeModelValue(input.explicitModel) ?? normalizeModelValue(legacyRef);

  if (pinnedModel && explicitModel && pinnedModel !== explicitModel) {
    return {
      ok: false,
      code: "model_conflict",
      reason: `role "${roleName}" model is pinned to "${pinnedModel}"; cannot override with task model "${explicitModel}"`,
    };
  }

  const pinnedThinking = normalizeThinkingValue(input.agentThinking);
  if (pinnedThinking.invalid) {
    return {
      ok: false,
      code: "invalid_thinking",
      reason: `role "${roleName}" has invalid thinking level "${pinnedThinking.invalid}"`,
    };
  }
  const explicitThinking = normalizeThinkingValue(input.explicitThinking);
  if (pinnedThinking.present && explicitThinking.present && explicitThinking.invalid) {
    return {
      ok: false,
      code: "thinking_conflict",
      reason: `role "${roleName}" thinking level is pinned to "${pinnedThinking.value}"; cannot override with task thinking "${explicitThinking.invalid}"`,
    };
  }
  if (pinnedThinking.present && explicitThinking.present && pinnedThinking.value !== explicitThinking.value) {
    return {
      ok: false,
      code: "thinking_conflict",
      reason: `role "${roleName}" thinking level is pinned to "${pinnedThinking.value}"; cannot override with task thinking "${explicitThinking.value}"`,
    };
  }
  if (!pinnedThinking.present && explicitThinking.invalid) {
    return {
      ok: false,
      code: "invalid_thinking",
      reason: `Invalid thinking level "${explicitThinking.invalid}"`,
    };
  }

  const hostOverride = normalizeModelValue(input.hostModelOverride);
  let modelMode: EffectiveModelSelection["modelMode"];
  let ref: string | undefined;
  if (pinnedModel) {
    modelMode = "pinned";
    ref = pinnedModel;
  } else if (explicitModel) {
    modelMode = "task";
    ref = explicitModel;
  } else if (hostOverride) {
    modelMode = "host";
    ref = hostOverride;
  } else {
    modelMode = "inherit";
    ref = input.parentModel ? modelRefOf(input.parentModel) : undefined;
  }

  if (!ref) {
    return {
      ok: false,
      code: "model_unavailable",
      reason: "No model available for agent execution",
    };
  }

  let model: ModelEntry;
  if (modelMode === "inherit" && !input.registry && input.parentModel) {
    model = input.parentModel;
  } else {
    const exact = findAvailableExact(ref, input.registry);
    if (!exact.ok) {
      return {
        ok: false,
        code: "model_unavailable",
        reason: exact.reason,
      };
    }
    model = exact.model;
  }

  const modelRef = modelRefOf(model);
  const split = ref.indexOf("/");
  const provider = split > 0 ? ref.slice(0, split) : model.provider;
  const modelId = split > 0 ? ref.slice(split + 1) : model.id;

  const parentThinking = normalizeThinkingValue(input.parentThinking);
  const parentReasoning = parentThinking.present && !parentThinking.invalid ? parentThinking.value : undefined;
  const reasoning = pinnedThinking.value ?? explicitThinking.value ?? parentReasoning;

  let supportedThinking: string[] | undefined;
  if (reasoning !== undefined) {
    try {
      supportedThinking = hostSupportedThinkingLevels(model);
    } catch (error) {
      return {
        ok: false,
        code: "thinking_unavailable",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (!supportedThinking.includes(reasoning)) {
      return {
        ok: false,
        code: "thinking_unavailable",
        reason: `Thinking level ${reasoning} is unavailable for ${modelRef} (supported: ${supportedThinking.join(", ") || "none"})`,
      };
    }
  }

  return {
    ok: true,
    model,
    modelRef,
    provider,
    modelId,
    modelMode,
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(supportedThinking !== undefined ? { supportedThinking } : {}),
  };
}

export function resolveJoinMode(defaultJoinMode: JoinMode, runInBackground: boolean): JoinMode | undefined {
  return runInBackground ? defaultJoinMode : undefined;
}
