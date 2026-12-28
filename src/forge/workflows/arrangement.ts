import { taskSettled } from "./swarm-scheduler.js";
import { arrangementDigest } from "../plan-policy.js";
import { validateWorkflowProposal, type WorkflowProposal } from "./launch-control.js";
import type { WorkflowState } from "./workflow-types.js";

export type ArrangementUpdate = {
  control?: import("./swarm-scheduler.js").TaskControl;
  generation: number;
  reason: string;
  tasks: WorkflowProposal["tasks"];
  tentative?: string[];
  remove?: string[];
};

/** Apply only unissued changes; the caller commits the full snapshot with generation CAS. */
export function reviseArrangement(before: WorkflowState, input: ArrangementUpdate, roleDigest: (agent: string) => string | undefined) {
  const next = structuredClone(before);
  const scope = next.arrangement, ledger = next.swarm;
  if (input.control) {
    const { task, callId, action } = input.control;
    const target = ledger?.tasks.find(t => t.id === task);
    const queued = target?.state === "ready" && !target.attempts.length;
    if (!ledger || ledger.state !== "active" || next.proposalKind !== "direct" || next.stopped || input.generation !== next.generation ||
        !target || !input.reason?.trim() || !Array.isArray(input.tasks) || input.tasks.length || input.remove || input.tentative ||
        !["cancel", "correct", "finish"].includes(action) || (queued ? action !== "cancel" || callId !== undefined :
          !callId || target.attempts.at(-1)?.callId !== callId || !["reserved", "running", "unknown"].includes(target.state)) ||
        (target.intervention && (target.intervention.action === "cancel" || action !== "cancel"))) throw Error("Select the current task and attempt for intervention");
    target.intervention = { task, callId, action, reason: input.reason, generation: input.generation, delivery: queued ? "withdrawn" : "unconfirmed", stopped: queued };
    if (queued) { target.state = "failed"; target.decision = "needs-decision"; }
    target.waitReason = `${action}: ${input.reason}`;
    ledger.revision++;
    return next;
  }
  if (!scope || !ledger || ledger.state !== "active" || next.mode !== scope.original.mode || next.proposalKind !== "direct" ||
      next.paused || next.stopped || input.generation !== next.generation || !input.reason?.trim() || !Array.isArray(input.tasks))
    throw Error("Current adaptive execution, generation and adjustment reason required");
  const crew = next.mode === "crew";
  if (crew && (ledger.ownedChildren.length || !ledger.tasks.every(taskSettled))) throw Error("Settle the current wave first");
  if (input.remove !== undefined && (!Array.isArray(input.remove) || new Set(input.remove).size !== input.remove.length)) throw Error("Invalid removal list");
  const remove = new Set(input.remove ?? []);
  const replaced = new Set(input.tasks.map(t => t.id));
  const retained = ledger.tasks.filter(t => !remove.has(t.id) && !replaced.has(t.id));
  const withdrawn = ledger.tasks.filter(t => !retained.includes(t));
  if ([...remove].some(id => !withdrawn.some(t => t.id === id) || replaced.has(id)) || withdrawn.some(t => t.state !== "ready" || t.attempts.length || t.decision))
    throw Error("Only unissued tasks may be revised or withdrawn");
  const wave = crew ? Math.max(...Object.values(next.wave!)) + 1 : undefined;
  if (crew && input.tasks.some(t => t.wave !== undefined && t.wave !== wave)) throw Error("Submit only the next Crew wave");
  const proposal = validateWorkflowProposal({ ...scope.original, tentative: input.tentative,
    // A mapped suggestion in a later Crew wave is not an issued task.
    plans: crew ? undefined : scope.original.plans,
    tasks: [...retained.map(t => ({ ...t, wave: next.wave?.[t.id] })), ...input.tasks.map(t => ({ ...t, wave }))] });
  const added = proposal.tasks.slice(retained.length);
  for (const task of added) {
    // Keep criterion/check pairs, including later refinements. Reordering and
    // additional checks are fine; removing an original ID cannot reset its floor.
    for (const prior of [scope.original.tasks, ledger.tasks, scope.withdrawnFloors ?? []]) {
      const frozen = prior.find(t => t.id === task.id);
      if (!frozen) continue;
      const remaining = new Set(task.acceptance.keys());
      frozen.acceptance.forEach((criterion, i) => {
        const check = frozen.checks?.[i];
        const match = [...remaining].find(j => task.acceptance[j] === criterion && (!check ||
          (task.checks?.[j]?.file === check.file && task.checks[j]?.text === check.text)));
        if (match === undefined) throw Error(`Cannot weaken frozen acceptance or checks: ${task.id}`);
        remaining.delete(match);
      });
    }
    const digest = roleDigest(task.agent);
    const allowed = scope.original.tasks.filter(t => t.agent === task.agent && t.isolation === task.isolation && digest && scope.roles[t.id] === digest);
    if (!digest || !allowed.length || task.claims.some(c => !allowed.some(t => t.claims.some(a => a.mode === c.mode && a.path === c.path))))
      throw Error(`Role, isolation or resource outside original scope: ${task.id}`);
    next.roleDigests![task.id] = digest;
    if (wave) next.wave![task.id] = wave;
  }
  // Issued graph carries live floors; retain only absent IDs across snapshots.
  const floors = (scope.withdrawnFloors ?? []).filter(t => !replaced.has(t.id));
  for (const { id, acceptance, checks } of withdrawn) if (remove.has(id)) {
    floors.push({ id, acceptance, checks });
    delete next.roleDigests![id];
  }
  if (floors.length) scope.withdrawnFloors = floors;
  else delete scope.withdrawnFloors;
  ledger.tasks = [...retained, ...added.map(t => ({ ...t, state: "ready" as const, attempts: [] }))];
  // A changed ID is new work, not a reassignment of an approved Plan entry.
  // Keep its original mapping actionable and visible even before a receipt arrives.
  if (next.mappedPlans) {
    const gaps = new Set(next.settlementGaps);
    for (const plan of next.mappedPlans) for (const link of plan.links) {
      const gap = `${plan.objectId}/${link.entry}: pending ${link.task}`;
      if (!ledger.tasks.some(t => t.id === link.task)) gaps.add(gap);
    }
    if (gaps.size) next.settlementGaps = [...gaps];
  }
  ledger.revision++;
  next.workRecord = { ...next.workRecord, reason: input.reason, tentative: input.tentative ?? next.workRecord?.tentative };
  scope.history.push({ generation: input.generation, reason: input.reason, added: added.map(t => t.id), removed: withdrawn.map(t => t.id) });
  scope.graphDigest = arrangementDigest(next);
  return next;
}
