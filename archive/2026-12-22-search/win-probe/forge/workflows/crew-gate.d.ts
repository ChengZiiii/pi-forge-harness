export type CrewSubtask = {
    title: string;
    agent?: string;
};
export type CrewRound = {
    id: string;
    childID: string;
    agent: string;
    description: string;
    prompt: string;
};
/** Host execute.after completion receipt, not an admission inferred from input. */
export declare function crewAcceptedRound(id: string | undefined, args: Record<string, unknown>, raw: unknown): CrewRound | null;
export type CrewCloseEvidence = {
    rounds: CrewRound[];
    readable: boolean;
    inFlight: string[];
    settled: {
        childID: string;
        outcome: string | null;
    }[];
    context: unknown;
};
/** A completion is tied to a tool receipt in the ordered parent transcript.
 * Never credit an older result of a reused session or a terminal row alone. */
export declare function crossCheckCrewEvidence(report: CrewSubtaskReport[], declared: CrewSubtask[], evidence: CrewCloseEvidence): string[];
export type CrewSubtaskReport = {
    title: string;
    verdict: string;
    evidence: string;
    attempts?: string[];
    rounds?: string[];
};
export type CrewSession = {
    objective: string;
    startedAt: string;
    sessionID: string;
    subtasks: CrewSubtask[];
};
export declare function validateCrewReport(report: CrewSubtaskReport[], declared: CrewSubtask[]): {
    ok: boolean;
    gaps: string[];
};
