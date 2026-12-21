/** Semantic approval content: excludes timestamps, status, ticks and audit logs. */
export declare function canonicalPlanContent(plan: string): unknown;
/** Substantive execution scope (division of labor, claims, roles, wave and checks). */
export declare function canonicalExecutionScope(state: {
    mode: string;
    swarm?: {
        objective: string;
        seats: number;
        tasks: Array<{
            id: string;
            description: string;
            dependencies: string[];
            claims: Array<{
                path: string;
                mode: string;
            }>;
            acceptance: string[];
            checks?: unknown;
            agent?: string;
            isolation?: string;
        }>;
    } | undefined;
    wave?: Record<string, number> | undefined;
}): unknown;
export declare function approvalDigest(state: {
    plan?: string;
    mode: string;
    swarm?: Parameters<typeof canonicalExecutionScope>[0]["swarm"];
    wave?: Record<string, number>;
}): string;
export declare function planVersion(digest: string): string;
export type PlanModeState = {
    mode: "normal" | "plan" | "corrupt";
    epoch: number;
    selectedObject?: string;
};
/** Final tool-call policy. Visibility is UX only; this is rechecked before execution. */
export declare function evaluatePlanTool(mode: PlanModeState, event: {
    toolName: string;
    input?: any;
}): string | undefined;
