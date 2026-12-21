import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
export interface AcceptReviewWorkflows {
    getState(sessionId: string, object: string): {
        mode: string;
        generation: number;
        swarm?: {
            tasks: Array<{
                id: string;
                acceptance: string[];
                state: string;
                attempts: Array<{
                    report?: string;
                    checkFailure?: string;
                }>;
            }>;
        };
    };
}
export interface AcceptReviewOptions {
    workflows: AcceptReviewWorkflows;
    getReconciler: () => {
        accept(object: string, taskId: string, evidence: string[], options: {
            trustedDecision: true;
        }): void;
    } | undefined;
    queueGoalWake: (sessionId: string) => void;
    autoWakeEnabled: () => boolean;
}
export declare function createAcceptReviewer(options: AcceptReviewOptions): (object: string, taskId: string, ctx: ExtensionContext) => Promise<{
    accepted: true;
    object: string;
    task: string;
    mode: string;
}>;
