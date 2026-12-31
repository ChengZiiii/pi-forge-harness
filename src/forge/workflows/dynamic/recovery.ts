import type { Budget } from "./budget.js";
import { rotateFill, type Overlay, type Site } from "./hole.js";
import { need, text } from "./data.js";
import { digest, instanceKey, type DynamicRoot, type DynamicStore } from "./store.js";

import type { Attempt, Journal } from "./checkpoint-types.js";
export type { Attempt, Journal } from "./checkpoint-types.js";
// Only a durable pre-send checkpoint is positive evidence. Missing host rows
// alone (including pruned history) never authorize replay.
export function preparedCheck(a: Attempt, change: unknown, generation: number, ref: string) {
  return a.id === a.dispatch && a.sent === false && a.resumed === false && !a.child && !a.receipt && !a.stop && !a.acceptance &&
    digest(change ?? null) === digest({ id: a.id, ref, instance: a.instance, generation });
}

export function claimCheckSend<T extends Journal>(store: DynamicStore<T>, root: string, expected: number, id: string,
  resumed: boolean, authorize: (draft: T, current: DynamicRoot<T>) => void) {
  return store.commit(root, expected, `send-check:${id}`, { id }, (s, c) => {
    authorize(s, c);
    const a = attempt(s, id);
    need(!a.resumed && a.dispatch === id, "check dispatch");
    markSending(a);
    if (resumed) { a.resumed = true; a.recoveryEvidence = `prepare-check:${id}`; }
  });
}

export function reserve<T extends Journal>(state: T, current: DynamicRoot<T>, node: string, path: (number | string)[], id: string, dispatch: string) {
  text(id, "attempt"); text(dispatch, "dispatch"); text(node, "node");
  const { revision, preview } = current.definition;
  const instance = instanceKey(current.root, revision, node, path);
  need(state.attempts.length < preview.program.limits.attempts, "attempt budget");
  need(!state.attempts.some(a => a.id === id || a.dispatch === dispatch || (a.instance === instance && (!a.stop || a.acceptance))), "duplicate attempt");
  if (!state.instances.includes(instance)) {
    const stepKey = (key: string) => {
      const [root, revision, node, parts] = JSON.parse(key) as [string, string, string, (string | number)[]];
      return instanceKey(root, revision, node, parts.length === 2 ? parts.slice(0, 1) : parts);
    };
    const steps = new Set(state.instances.map(stepKey));
    need(steps.has(stepKey(instance)) || steps.size < preview.program.limits.steps, "step budget");
    state.instances.push(instance);
  }
  state.attempts.push({ id, dispatch, instance, sent: false, resumed: false });
}
export function attempt(state: Journal, id: string) {
  const a = state.attempts.find(item => item.id === id);
  need(a, "attempt", "unknown attempt");
  return a;
}
export function markSending(a: Attempt) {
  need(!a.sent && !a.stop && !a.receipt, "dispatch");
  a.sent = true;
}
export function recordReceipt(a: Attempt, dispatch: string, child: string, id: string, result: unknown) {
  text(child, "child"); text(id, "receipt");
  need(a.sent && a.dispatch === dispatch && (!a.child || child === a.child) && !a.receipt && result !== undefined, "receipt");
  a.child = child;
  a.receipt = { id, result };
}
export function recordStop(a: Attempt, dispatch: string, evidence: string) {
  text(evidence, "stop");
  need(a.dispatch === dispatch && !a.stop, "stop");
  a.stop = evidence;
}
// Only a subsequent transaction may consume a durable receipt. The caller validates type and ownership.
export function accept<T extends Journal>(state: T, current: DynamicRoot<T>, id: string, evidence: string) {
  text(evidence, "acceptance");
  const prior = attempt(current.state, id), next = attempt(state, id);
  need(prior.receipt && prior.stop && !prior.acceptance && digest(prior) === digest(next), "acceptance");
  next.acceptance = evidence;
}
// A channel intent is pre-send only while its durable child has never been
// reserved. Submitted attempts are reconciled by the normal stop/receipt path.
export function verifyClaimRecovery(state: Journal & { engine: import("./engine.js").EngineState;
  children: Record<string, import("../swarm-scheduler.js").SwarmLedger> }) {
  if (!state.engine.channels) return;
  for (const instance of Object.values(state.engine.instances)) {
    const i = instance.intent;
    if (!i?.lease || instance.state !== "pending") continue;
    const child = state.children[i.key];
    need(i.ownerEpoch === state.engine.ownerEpoch && child?.owner === digest(i.requestId) &&
      state.engine.channels[i.lease.channel].claims.some(c => c.itemId === i.lease!.itemId && c.claimEpoch === i.ownerEpoch), "channel recovery");
    for (const task of child.tasks) for (const prior of task.attempts) {
      const a = attempt(state, prior.callId);
      need(a.stop && (a.acceptance || a.rejectedForRetry), "verify channel submission and stop");
    }
  }
}
export function recoveryPlan(state: Journal) {
  return state.attempts.map(a => ({ id: a.id, dispatch: a.dispatch, instance: a.instance, protected: !a.stop,
    action: a.acceptance ? "skip" : a.stop ? (a.receipt ? "validate receipt" : "reauthorize new attempt") :
      a.receipt ? "verify stop" : a.resumed ? "verify dispatch" : "verify submission and authorization" }));
}
/** Invoke only with a trusted local, synchronous proof provider. True means the caller owns ONE send. */
export function recoverSend<T extends Journal>(store: DynamicStore<T>, root: string, id: string,
  verify: (current: DynamicRoot<T>, prior: Attempt) => { authorized: boolean; unsubmitted: boolean; evidence: string }) {
  const current = store.read(root), prior = attempt(current.state, id);
  if (prior.stop || prior.receipt || prior.resumed) return false;
  const blocked = new Error("submission or authorization unverified");
  try {
    return store.commit(root, current.seq, `recover:${id}`, { id, dispatch: prior.dispatch }, (state, snapshot) => {
      const proof = verify(snapshot, attempt(snapshot.state, id));
      if (proof.authorized !== true || proof.unsubmitted !== true || !proof.evidence.trim()) throw blocked;
      const a = attempt(state, id);
      a.sent = true;
      a.resumed = true;
      a.recoveryEvidence = proof.evidence;
    });
  } catch (error) {
    if (error === blocked) return false;
    throw error;
  }
}

// On the sequence-checked draft, after settleBudget. Only a reconciled local
// inbox may renew; unknown external submissions stay protected. No new send.
export function recoverFill(o: Overlay, site: Site, expectedId: string, budget: Budget,
  proof: { authorized: boolean; localOnly: boolean; now: number; deadline?: number | null }) {
  const prior = o.pending.find(p => p.requestId === expectedId);
  if (!prior || proof.authorized !== true || proof.localOnly !== true || budget.blocked ||
      !budget.charged.includes(prior.reservation ?? prior.requestId)) return;
  const { now, deadline } = proof;
  if (budget.last !== now || !Number.isSafeInteger(now) || deadline === null ||
      (deadline !== undefined && !Number.isSafeInteger(deadline))) return;
  const expires = Math.min(now + (budget.limitMs - budget.elapsedMs), deadline ?? Infinity);
  if (!Number.isSafeInteger(expires) || expires <= now ||
      (prior.ownerEpoch === site.ownerEpoch && now < prior.expires)) return;
  return rotateFill(o, site, prior, expires);
}
