/**
 * /agent — native slash discovery, selection, preview, confirmation and
 * single background dispatch for trusted role copies.
 *
 * Discovery/selection/preview/cancel never mutate role files, write to role
 * configuration, dispatch agents, or call the model. Dispatch reuses the
 * ordinary Agent single-background path and AgentManager.spawn admission.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import { type AgentSourceCopies } from "../custom-agents.js";
import { resolveModel } from "../model-resolver.js";
import type { AgentActivity } from "../ui/agent-ui-types.js";
export interface AgentCommandDeps {
    pi: ExtensionAPI;
    manager: AgentManager;
    liveWidgets?: {
        ensureTimer: () => void;
        debouncedUpdate: () => void;
        setUICtx?: (ui: any) => void;
    };
    agentActivity?: Map<string, AgentActivity>;
    batchOrchestrator?: {
        addToBatch: (...args: any[]) => void;
    };
    scheduler?: unknown;
    loadCopies?: (cwd: string, options: {
        projectTrusted: boolean;
    }) => Promise<AgentSourceCopies>;
    loadCopiesSync?: (cwd: string, options: {
        projectTrusted: boolean;
    }) => AgentSourceCopies;
    reloadRoles?: (cwd: string, options: {
        projectTrusted: boolean;
    }) => Promise<void>;
    getSessionMode?: (sessionId: string) => "normal" | "plan" | "corrupt";
    resolveModelFn?: typeof resolveModel;
    newSubmissionKey?: () => string;
    getDefaultMaxTurnsFn?: () => number | undefined;
}
export interface AgentCompletionItem {
    value: string;
    label: string;
    description?: string;
}
export interface AgentCommandController {
    bindSession(ctx: unknown): void;
    invalidate(reason?: string): void;
    getArgumentCompletions(prefix: string): Promise<AgentCompletionItem[]>;
    handler(args: string, ctx: any): Promise<void>;
}
export declare function createAgentCommand(deps: AgentCommandDeps): AgentCommandController;
export declare function registerAgentCommand(pi: ExtensionAPI, deps: AgentCommandDeps): AgentCommandController;
