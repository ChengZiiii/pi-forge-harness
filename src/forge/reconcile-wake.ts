import { taskSettled } from "./workflows/swarm-scheduler.js";
import type { WorkflowOperations } from "./workflows/workflow-types.js";
import type { ForgeLedger } from "./ledger.js";

/** A live host input can withdraw automatic follow-up, never grant permission. */
export function recordWorkflowInput(workflows: Pick<WorkflowOperations, "snapshot" | "getState" | "replace">,
  session: string, input: { source: string; text: string; images?: readonly unknown[] }) {
  if (!session || !["interactive", "rpc"].includes(input.source)) return;
  const text = input.text.trim();
  if (!input.images?.length && (!text ||
      // Pi splits the raw, case-sensitive command at the first ASCII space only.
      ["/workflow", "/goal", "/plan", "/crew", "/swarm", "/dynamic", "/forge"].includes(input.text.split(" ", 1)[0]!) ||
      /^(?:(?:workflow |goal )?(?:status|progress)|(?:查看|查询)?(?:当前)?(?:工作流|任务)?(?:进度|状态)(?:如何|怎么样)?)[?？。]?$/i.test(text))) return;
  for (const entry of workflows.snapshot(session)) {
    // Reconciliation of the prior head can change the next head's generation.
    const state = workflows.getState(session, entry.object);
    if (state.session !== session || state.stopped || state.userIntervened ||
        (state.goal ? state.goal.completed : state.proposalKind !== "direct" || state.swarm?.state !== "active")) continue;
    const goal = state.goal && { ...state.goal, supervisionPaused: true };
    workflows.replace({ ...state, userIntervened: true, goal }, state.generation);
  }
}

/** One in-flight wake per run. Submission is not evidence of a started turn. */
export class WakeCoordinator {
  private claim?: string;
  private batch: string[] = [];
  /** Only the current submitter may revalidate its own just-claimed batch. */
  ownsClaim(id: string): boolean { return this.batch.includes(id); }
  private stopped = false;
  private paused = false;
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; }
  get isPaused(): boolean { return this.paused; }
  constructor(private readonly ledger: ForgeLedger, private readonly runId: string, private readonly generation: number, private readonly submit: (wakeId: string) => void | boolean, private readonly eligible: (receipt: string) => boolean) {}
  request(): void {
    if (this.stopped || this.paused || this.claim) return;
    // A claimed wake from an earlier controller is an unresolved submission.
    // Never start a second in-flight wake for the same run until it is verified.
    try { if (this.ledger.claimedWakes(this.runId).length > 0) return; } catch { return; }
    const id = this.ledger.pendingWakes(this.runId).find(this.eligible);
    if (!id || !this.ledger.claimWake(this.runId, this.generation, id)) return;
    this.claim = id;
    this.batch = [id];
    for (const other of this.ledger.pendingWakes(this.runId)) {
      if (this.eligible(other) && this.ledger.claimWake(this.runId, this.generation, other)) this.batch.push(other);
    }
    // A sibling claim can race a pause or a change of ownership. No submission
    // has happened yet, so release the entire batch on a failed final check.
    try {
      if (!this.batch.every(this.eligible) || this.paused || this.stopped) { this.release(); return; }
    } catch { this.release(); return; }
    // A thrown submit is not necessarily proof that delivery did not happen.
    // Keep the claim until the matching host message is observed; never resend.
    try {
      const submitted = this.submit(id);
      if (submitted === false) { this.release(); return; }
      for (const other of this.batch) {
        try { this.ledger.setWakeReason(this.runId, this.generation, other, "submitted; awaiting delivery observation"); } catch { /* best-effort diagnostics */ }
      }
    } catch (error) {
      const reason = `submission outcome unknown: ${error instanceof Error ? error.message : String(error)}; awaiting observation, not resent`;
      for (const other of this.batch) {
        try { this.ledger.setWakeReason(this.runId, this.generation, other, reason); } catch { /* best-effort diagnostics */ }
      }
    }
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

/** Trim only the one in-flight custom turn, retaining its tool round trips. */
export function gapContext<T extends { role: string }>(messages: T[], token: string): T[] | undefined {
  const start = messages.findIndex(message => {
    const item = message as T & { customType?: string; details?: { gapToken?: string } };
    return item.role === "custom" && item.customType === "forge-workflow-gap" && item.details?.gapToken === token;
  });
  if (start < 0 || messages.slice(start + 1).some(item => item.role === "user" || item.role === "custom")) return;
  return messages.slice(start);
}

/** Passive result only. A gap is neither a new dispatch nor authority for a model turn. */
export function ordinaryGap(state: import("./workflows/workflow-types.js").WorkflowState, id: string,
  ledger: Pick<ForgeLedger, "getAttempt" | "workflowAdmission" | "getDecision">,
  run: string, generation: number, session: string) {
  const auth = state.executionAuthorization;
  if (state.session !== session || state.userIntervened || state.goal || state.goalHistory?.length || state.paused || state.stopped || state.swarm?.state !== "active" ||
      !state.rootId || !state.ownerEpoch || state.proposalKind !== "direct" || !auth || auth.session !== session ||
      !state.consumed.includes(auth.decisionId)) return;
  const task = state.swarm.tasks.find(t => t.attempts.at(-1)?.callId === id);
  const last = task?.attempts.at(-1);
  if (!task || !last) return;
  const settled = !!state.arrangement && !state.swarm.ownedChildren.length && state.swarm.tasks.every(taskSettled);
  const review = !!state.arrangement && task.state === "reported" && last.status === "reported" && !last.checks?.length && !task.decision;
  if (task.intervention?.action === "cancel" && !settled) return;
  if (!settled && !review && task.decision !== "needs-decision") return;
  const reason = settled ? "arrangement settled; decide next tasks or close" : review ? "review worker report" : task.state === "failed" && last.status === "failed" ? "worker failed" :
    task.state === "reported" && last.status === "reported" && last.checkFailure ? "acceptance check failed" : undefined;
  if (!reason) return;
  const decision = ledger.getDecision(auth.decisionId);
  const key = JSON.stringify([state.object, task.id]);
  const admission = ledger.workflowAdmission(run, state.rootId, key);
  const row = ledger.getAttempt(id);
  if (!decision || decision.run_id !== run || decision.session_id !== session || decision.consumed !== 1 ||
      decision.action !== "run" || decision.source !== "trusted-ui" || !decision.execution_binding || decision.scope !== auth.scope ||
      !admission || admission.attempt_id !== id || admission.session_id !== session || admission.owner_epoch !== state.ownerEpoch ||
      admission.object_id !== state.object || admission.role_digest !== state.roleDigests?.[task.id] ||
      row.run_id !== run || row.current_generation !== generation || row.generation !== generation || row.task_id !== key ||
      row.attempt !== last.number || row.stopped !== 1 || row.state !== "reported" || Boolean(row.accepted) !== (settled && task.state === "accepted") || row.observation_state === "unknown") return;
  return { key: JSON.stringify([state.rootId, state.ownerEpoch, ...(settled ? ["settled", state.swarm.tasks.map(t => t.attempts.at(-1)?.callId)] : [task.id, id])]), object: state.object, task: task.id, reason };
}
