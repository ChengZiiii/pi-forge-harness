import { type WorkflowState } from "./index.js";
export declare function percentageOf(done: number, total: number): number;
export declare function fit(value: string, width: number): string;
export declare class Box {
    readonly width: number;
    constructor(width: number);
    header(left: string): string;
    line(content: string): string;
    footer(): string;
}
export declare function goalPresentation(state: WorkflowState, now?: number): {
    status: string;
    elapsed: number;
};
/** Read-only projection of Forge's authoritative workflow state; never schedules work. */
export declare function renderGoalDashboard(states: readonly WorkflowState[], now?: number, width?: number): string;
