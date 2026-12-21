import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import type { AgentRecord } from "../types.js";
import type { ForgeLedger } from "./ledger.js";
import { type registerWorkflows } from "./workflows/index.js";
import { type SwarmLedger, type SwarmTask } from "./workflows/swarm-scheduler.js";
/** Build the bounded worker execution brief from durable task state only. */
export declare function buildWorkerPrompt(swarm: {
    objective?: unknown;
    tasks?: SwarmTask[];
}, task: SwarmTask): string;
/** A read-only snapshot can propose both review and admission in the same pass. */
export declare function reconcileSwarm(snapshot: SwarmLedger): {
    review: SwarmTask[];
    dispatch: SwarmTask[];
};
/** Bridges the durable workflow graph to the original worker manager. */
export declare class WorkflowReconciler {
    private readonly pi;
    private readonly manager;
    private readonly workflows;
    private readonly ledger;
    private readonly runId;
    private readonly generation;
    private readonly session;
    private readonly ctx;
    private active;
    constructor(pi: ExtensionAPI, manager: AgentManager, workflows: ReturnType<typeof registerWorkflows>, ledger: ForgeLedger, runId: string, generation: number, session: string, ctx: ExtensionContext);
    private update;
    private attemptControlled;
    private progress;
    /** Record derived progress (acceptance, dependency unblock and wave advance) on a state snapshot. */
    private recordAcceptanceProgress;
    /** Passive history reconciliation; never spawns a worker. */
    reconcileReadOnly(): void;
    /** Admit already-authorized candidates only after runtime readiness and dispatch are enabled. */
    admitReady(): void;
    /** Reconcile committed receipts first. Delivery is separate from acceptance. */
    reconcile(options?: {
        allowDispatch?: boolean;
    }): void;
    private checkReported;
    private fail;
    private start;
    completed(_record: AgentRecord): void;
    private unchangedCheckFiles;
    /** Independent evidence, never a worker report, is required to unlock dependencies. */
    accept(object: string, taskId: string, evidence: string[], options?: {
        trustedDecision?: boolean;
    }): void;
}
