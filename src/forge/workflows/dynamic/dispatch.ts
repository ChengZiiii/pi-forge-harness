import { selectModeReady, type SwarmLedger } from "../swarm-scheduler.js";
import type { StageAdmission } from "../composite-types.js";
import { need, type Bindings, type Group } from "./data.js";
import { reserveAttempt, type Budget } from "./budget.js";

export function childLedger(runId: string, owner: string, group: Group, modules: Bindings["modules"], args: Record<string, unknown>, seats: number): SwarmLedger {
  need(Number.isSafeInteger(seats) && seats > 0, "seats");
  return { version: 1, runId, owner, objective: owner, revision: 0, seats, state: "active", ownedChildren: [],
    tasks: Object.entries(group.tasks).map(([id, task]) => {
      const paths = [...task.resources];
      if (task.moduleArg) {
        const key = args[task.moduleArg];
        need(typeof key === "string" && Object.hasOwn(modules, key), "module");
        paths.push(...modules[key]);
      }
      return { id, agent: task.role, description: task.description, acceptance: [...task.acceptance],
        dependencies: [...task.dependencies], attempts: [], state: "ready",
        claims: paths.length ? [...new Set(paths)].map(path => ({ path, mode: "write" as const })) : [{ path: ".", mode: "exclusive" }] };
    }) };
}
export function readyChildren(group: Group, swarm: SwarmLedger) {
  const wave = Object.fromEntries(Object.entries(group.tasks).map(([id, t]) => [id, t.wave ?? 1]));
  return selectModeReady({ mode: group.mode, wave, swarm }).filter(t => t.attempts.length < group.tasks[t.id].attempts);
}
export type ChildGrant = { root: string; child: string; epoch: number; role: string; digest: string; task: string; attempt: string };
// Use AgentManager.workflowRoleDigest at admission AND from the actual request gate.
export function verifyChild(grant: ChildGrant, swarm: SwarmLedger, epoch: number, roleDigest: (role: string) => string | undefined) {
  if (swarm.state !== "active" || swarm.runId !== grant.root || swarm.owner !== grant.child || epoch !== grant.epoch ||
      !grant.digest || swarm.tasks.find(t => t.id === grant.task)?.agent !== grant.role) return false;
  try { return roleDigest(grant.role) === grant.digest; } catch { return false; }
}
// Called inside the root transaction. Root admission owns capacity, claims and authorization;
// only the child owner selects leaves. Never submit work before the transaction commits.
export function admitChild(group: Group, swarm: SwarmLedger, grant: ChildGrant, epoch: number, budget: Budget,
  roleDigest: (role: string) => string | undefined, admit: StageAdmission) {
  const draft = structuredClone(swarm), next = structuredClone(budget);
  const refusal = reserveChild(group, draft, grant, epoch, next, roleDigest);
  if (refusal) return refusal;
  const result = admit(grant.root, grant.child, grant.task, grant.attempt, epoch);
  if (result.status === "blocked") return result.reason;
  need(result.attemptId === grant.attempt, "attempt");
  budget.charged = next.charged;
  swarm.tasks = draft.tasks;
  return undefined;
}
// The real root calls this inside ledger.admit, not before or after the transaction.
export function reserveChild(group: Group, swarm: SwarmLedger, grant: ChildGrant, epoch: number, budget: Budget,
  roleDigest: (role: string) => string | undefined) {
  const task = swarm.tasks.find(t => t.id === grant.task);
  if (!task || !readyChildren(group, swarm).some(t => t.id === task.id) || group.tasks[task.id].role !== grant.role || !verifyChild(grant, swarm, epoch, roleDigest)) return "owner or role changed";
  const draft = structuredClone(budget);
  if (!reserveAttempt(draft, grant.attempt)) return "budget or duplicate attempt";
  budget.charged = draft.charged;
  task.attempts.push({ number: task.attempts.length + 1, callId: grant.attempt, status: "reserved", agent: grant.role });
  task.state = "reserved";
  return undefined;
}
export function canHandoff(swarm: SwarmLedger) {
  return swarm.tasks.every(t => ["ready", "accepted", "failed"].includes(t.state) &&
    t.attempts.every(a => !["running", "unknown", "reserved"].includes(a.status)));
}
// Commit the draining checkpoint even when not ready. Only the root owner may
// install the returned successor and advance its epoch in that same transaction.
export function handoffChild(swarm: SwarmLedger, owner: string, epoch: number, successor: string) {
  need(swarm.owner === owner && successor && successor !== owner && Number.isSafeInteger(epoch + 1) && epoch > 0 &&
    (swarm.state === "active" || swarm.state === "reconciling"), "handoff");
  swarm.state = "reconciling";
  if (!canHandoff(swarm)) return undefined;
  swarm.state = "closed";
  const next = structuredClone(swarm);
  next.owner = successor;
  next.state = "active";
  next.revision++;
  return { swarm: next, epoch: epoch + 1 };
}
// Stale reports are retained by the event store but never promoted to accepted results.
export function settleChild(group: Group, swarm: SwarmLedger, grant: ChildGrant, epoch: number,
  receipt: { stopped: boolean; accepted: boolean; retryable: boolean }) {
  const t = swarm.tasks.find(x => x.id === grant.task), a = t?.attempts.at(-1);
  if (!t || !a || a.callId !== grant.attempt || a.agent !== grant.role || grant.root !== swarm.runId ||
      grant.child !== swarm.owner || grant.epoch !== epoch || !["active", "reconciling"].includes(swarm.state) ||
      !["reserved", "running", "unknown"].includes(t.state)) return "evidence";
  if (!receipt.stopped) { a.status = t.state = "unknown"; return "waiting"; }
  if (swarm.state === "reconciling") {
    a.status = t.state = "failed";
    return "evidence";
  }
  if (receipt.accepted && t.state !== "unknown") { a.status = "reported"; t.state = "accepted"; return "accepted"; }
  a.status = "failed";
  t.state = receipt.retryable && t.attempts.length < group.tasks[t.id].attempts ? "ready" : "failed";
  return t.state;
}

// A terminal worker is not necessarily an accepted one. Protect the slot until
// the authoritative attempt (not a promise status) establishes the stop.
export function workerStop(row: Readonly<Record<string, unknown>>, run: string, generation: number, task: string) {
  need(row.run_id === run && row.task_id === task && row.generation === generation && row.stopped === 1 &&
    row.observation_state !== "unknown" && row.observation_state !== "blocked", "verify worker stop");
  if (row.state === "not-started") return "ledger: not-started";
  need(typeof row.stop_evidence === "string" && row.stop_evidence.trim(), "missing worker stop evidence");
  return row.stop_evidence;
}
export function rejectChild(group: Group, swarm: SwarmLedger, grant: ChildGrant, epoch: number,
  budget: Budget, finalAttempts: number, retryable: boolean) {
  const funded = !budget.blocked && budget.charged.length + finalAttempts < budget.maxAttempts;
  return settleChild(group, swarm, grant, epoch, { stopped: true, accepted: false, retryable: funded && retryable });
}

// Per-controller only. Sessions never enter the checkpoint or cross owner epochs.
// manager.spawn(..., {workerLease: {pool, channel, lane, max}, ...}, batch).
// In finish.finally: pool.settle(id, typedAccepted); on drain: pool.close(channel);
// on pause/cancel/exit: pool.close(). In-flight abort remains manager.abort(id).
type LaneSession = { pool: string; continuation: import("../../../agent-runner.js").WorkerContinuation;
  active?: string; count: number; max: number; retiring?: boolean };
export class WorkerLeasePool {
  private entries = new Map<string, LaneSession>();

  acquire(pool: string, lane: number, template: string, id: string, max: number) {
    const key = JSON.stringify([pool, lane, template]);
    const entry: LaneSession = this.entries.get(key) ?? { pool, continuation: {}, count: 0, max };
    need(!entry.active && !entry.retiring && entry.max === max && entry.count < max, "worker lease");
    entry.active = id;
    this.entries.set(key, entry);
    return entry.continuation;
  }

  settle(id: string, accepted: boolean) {
    for (const [key, entry] of this.entries) if (entry.active === id) {
      entry.active = undefined;
      entry.count++;
      if (!accepted || entry.retiring || entry.count >= entry.max || !entry.continuation.next) {
        this.entries.delete(key);
        entry.continuation.close?.();
      }
      return;
    }
  }

  close(pool?: string) {
    for (const [key, entry] of this.entries) if (pool === undefined || pool === entry.pool) {
      if (entry.active) entry.retiring = true; // manager.abort owns in-flight stop/observation
      else {
        this.entries.delete(key);
        entry.continuation.close?.();
      }
    }
  }
}
