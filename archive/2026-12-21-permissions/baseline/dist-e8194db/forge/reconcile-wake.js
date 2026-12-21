/** One in-flight wake per run. Submission is not evidence of a started turn. */
export class WakeCoordinator {
    ledger;
    runId;
    generation;
    submit;
    eligible;
    claim;
    batch = [];
    stopped = false;
    paused = false;
    pause() { this.paused = true; }
    resume() { this.paused = false; }
    get isPaused() { return this.paused; }
    constructor(ledger, runId, generation, submit, eligible) {
        this.ledger = ledger;
        this.runId = runId;
        this.generation = generation;
        this.submit = submit;
        this.eligible = eligible;
    }
    request() {
        if (this.stopped || this.paused || this.claim)
            return;
        // A claimed wake from an earlier controller is an unresolved submission.
        // Never start a second in-flight wake for the same run until it is verified.
        try {
            if (this.ledger.claimedWakes(this.runId).length > 0)
                return;
        }
        catch { /* diagnostics below */ }
        const id = this.ledger.pendingWakes(this.runId).find(this.eligible);
        if (!id || !this.ledger.claimWake(this.runId, this.generation, id))
            return;
        this.claim = id;
        this.batch = [id];
        for (const other of this.ledger.pendingWakes(this.runId)) {
            if (this.eligible(other) && this.ledger.claimWake(this.runId, this.generation, other))
                this.batch.push(other);
        }
        // A thrown submit is not necessarily proof that delivery did not happen.
        // Keep the claim until the matching host message is observed; never resend.
        try {
            const submitted = this.submit(id);
            if (submitted === false) {
                this.release();
                return;
            }
            for (const other of this.batch) {
                try {
                    this.ledger.setWakeReason(this.runId, this.generation, other, "submitted; awaiting delivery observation");
                }
                catch { /* best-effort diagnostics */ }
            }
        }
        catch (error) {
            const reason = `submission outcome unknown: ${error instanceof Error ? error.message : String(error)}; awaiting observation, not resent`;
            for (const other of this.batch) {
                try {
                    this.ledger.setWakeReason(this.runId, this.generation, other, reason);
                }
                catch { /* best-effort diagnostics */ }
            }
        }
    }
    observed(wakeId) {
        if (!this.claim || this.claim !== wakeId)
            return;
        for (const id of this.batch)
            this.ledger.settleWake(this.runId, this.generation, id);
        this.batch = [];
        this.claim = undefined;
    }
    release() {
        for (const id of this.batch)
            this.ledger.releaseWake(this.runId, this.generation, id);
        this.batch = [];
        this.claim = undefined;
    }
    dispose() { this.stopped = true; }
}
