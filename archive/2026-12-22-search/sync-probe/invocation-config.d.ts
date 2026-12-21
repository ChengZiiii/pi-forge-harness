import { type AgentConfig, type IsolationMode, type JoinMode, type ThinkingLevel } from "./types.js";
import { type ModelEntry, type ModelRegistry } from "./model-resolver.js";
interface AgentInvocationParams {
    model?: string;
    thinking?: string;
    max_turns?: number;
    run_in_background?: boolean;
    inherit_context?: boolean;
    isolated?: boolean;
    isolation?: IsolationMode;
}
export declare function resolveAgentInvocationConfig(agentConfig: AgentConfig | undefined, params: AgentInvocationParams): {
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
};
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
export declare function resolveEffectiveModelSelection(input: EffectiveModelSelectionInput): EffectiveModelSelection | EffectiveModelSelectionError;
export declare function resolveJoinMode(defaultJoinMode: JoinMode, runInBackground: boolean): JoinMode | undefined;
export {};
