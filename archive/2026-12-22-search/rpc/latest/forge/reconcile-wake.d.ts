import type { ForgeLedger } from "./ledger.js";
/** One in-flight wake per run. Submission is not evidence of a started turn. */
export declare class WakeCoordinator {
    private readonly ledger;
    private readonly runId;
    private readonly generation;
    private readonly submit;
    private readonly eligible;
    private claim?;
    private batch;
    private stopped;
    private paused;
    pause(): void;
    resume(): void;
    get isPaused(): boolean;
    constructor(ledger: ForgeLedger, runId: string, generation: number, submit: (wakeId: string) => void | boolean, eligible: (receipt: string) => boolean);
    request(): void;
    observed(wakeId: string): void;
    private release;
    dispose(): void;
}
