import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { type WorkflowState, type registerWorkflows } from "./index.js";
type Workflows = ReturnType<typeof registerWorkflows> & {
    replace(state: WorkflowState, expectedGeneration: number): unknown;
    handoff(session: string, object: string, targetSession: string): WorkflowState;
};
/**
 * Human-readable workflow panel for /plan|crew|swarm show (stage 7.4, U03).
 * Every line is derived from the persisted WorkflowState so the panel and the
 * database cannot disagree; it is a projection, never a second state store.
 * Distinct labels for reported vs stopped vs accepted — no shared green check.
 */
export declare function renderWorkflowPanel(state: WorkflowState, now?: number): string;
/** Command wiring requires a transactional replace implementation from the host. */
export declare function registerWorkflowCommands(pi: ExtensionAPI, workflows: Workflows, goalChanged?: (session: string) => void, executionChanged?: (session: string) => void, backgroundTaskIds?: () => string[], manualAccept?: (object: string, taskId: string, ctx: ExtensionCommandContext) => Promise<unknown>): void;
export {};
