import type { ForgeLedger } from "./ledger.js";

/** One in-flight wake per run. Submission is not evidence of a started turn. */
export class WakeCoordinator {
  private claim?: string;
  private batch: string[] = [];
  private stopped = false;
  private paused = false;
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
  get isPaused(): boolean { return this.paused; }
  constructor(private readonly ledger: ForgeLedger, private readonly runId: string, private readonly generation: number, private readonly submit: (wakeId: string) => void | boolean, private readonly eligible: (receipt: string) => boolean) {}
  request(): void {
    if (this.stopped || this.paused || this.claim) return;
    const id = this.ledger.pendingWakes(this.runId).find(this.eligible);
    if (!id || !this.ledger.claimWake(this.runId, this.generation, id)) return;
    this.claim = id;
    this.batch = [id];
    for (const other of this.ledger.pendingWakes(this.runId)) {
      if (this.eligible(other) && this.ledger.claimWake(this.runId, this.generation, other)) this.batch.push(other);
    }
    // A thrown submit is not necessarily proof that delivery did not happen.
    // Keep the claim until the matching host message is observed; never resend.
    try { if (this.submit(id) === false) this.release(); } catch { /* delivery is unknown */ }
  }
  observed(wakeId: string): void {
    if (!this.claim || this.claim !== wakeId) return;
    for (const id of this.batch) this.ledger.settleWake(this.runId, this.generation, id);
    this.batch = [];
    this.claim = undefined;
  }
  private release(): void {
    for (const id of this.batch) this.ledger.releaseWake(this.runId, this.generation, id);
    this.batch = [];
    this.claim = undefined;
  }
  dispose(): void { this.stopped = true; }
}
