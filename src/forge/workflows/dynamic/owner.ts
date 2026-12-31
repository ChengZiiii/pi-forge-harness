import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowState } from "../workflow-types.js";
import type { Budget, DynamicRoot } from "./checkpoint-types.js";
import type { EngineState } from "./engine.js";
import type { Overlay } from "./hole.js";
import { digest, type DynamicStore } from "./store.js";
import { need } from "./data.js";
import type { ForgeLedger } from "../../ledger.js";
import { dynamicRoots, type DynamicHost } from "./entry.js";
import { pendingGoalEvent } from "./goal.js";
import { resolvePermission } from "../../permission-mode.js";

export type OwnerState = {
  engine: EngineState; budget: Budget; priorSteps?: number; overlay?: Overlay;
  pending: Record<string, unknown>; control: { ownerEpoch: number; paused: boolean; frozen: boolean };
  formatFailure?: string; formatFailureAttempt?: string; complete?: boolean; required?: string[]; permission?: string;
};

/** Project only current references. The interpreter remains the authority for settlement. */
export function ownerInbox(c: DynamicRoot<OwnerState>) {
  const { state: s, definition: { revision, preview, succession } } = c;
  const { budget, overlay } = s, rows = Object.values(s.engine.instances);
  const limits = preview.program.limits;
  const remaining = {
    steps: Math.max(0, limits.steps - (s.priorSteps ?? 0) - rows.filter(r => !r.reused).length),
    attempts: budget.maxAttempts - budget.charged.length,
    fills: (limits.fills ?? 0) - (overlay?.charges.length ?? 0),
    milliseconds: Math.max(0, budget.limitMs - budget.elapsedMs - (budget.activeSince === null ? 0 : Math.max(0, Date.now() - budget.last))),
  };
  const asks = rows.flatMap(({ state, intent }) => {
    if (state !== "pending" || intent?.step.op !== "ask") return [];
    const { ref } = intent.step;
    const question = preview.bindings.questions[ref];
    const userOnly = /^\s*\[user\]/i.test(question.prompt);
    return [{ kind: "ask", requestId: digest(intent.requestId), ref, answer: question.answer, userOnly,
      nextAction: userOnly ? `/dynamic answer ${c.root} ${digest(intent.requestId)} <user choice>` :
        "dynamic_respond answer (technical data only; leave unresolved user choices to the user)" }];
  });
  const holes = (overlay?.pending ?? []).filter(p => p.ownerEpoch === s.control.ownerEpoch && p.expires > Date.now())
    .map(({ requestId, staticSiteId, instancePath }) => ({ kind: "hole", requestId, staticSiteId, instancePath, nextAction: "dynamic_respond fill" }));
  const revisionRequest = s.formatFailure ? [{ kind: "revision", requestId: s.formatFailureAttempt ?? s.formatFailure,
    path: s.formatFailure, predecessor: c.root, nextAction: "dynamic_prepare with predecessor; only for handoff use dynamic_respond continue" }] : [];
  const pending = s.control.frozen || s.complete ? [] : [...asks, ...holes, ...revisionRequest];
  return { programRevision: revision, predecessor: succession?.predecessor, remaining, pending };
}

/** Check an exact retry against the original durable event, not the latest pending request. */
export function alreadyResponded(store: DynamicStore<OwnerState>, root: string, action: "answer" | "fill", id: string, value: string) {
  const prior = store.event(root, `${action}:${id}`);
  if (!prior) return false;
  need(prior.change?.id === id && prior.change?.digest === digest(value), "different response already committed");
  return true;
}

export function ownerEventId(root: string, revision: string, request: { kind: string; requestId: string }) {
  return `dynamic:${request.kind}:${digest([root, revision, request.requestId])}`;
}

/** No polling, no new turns for ordinary execution. Pi persists the inbox entry in the owning branch.
 * Supervised turns are exclusively dispatched by the existing Goal wake coordinator. */
function ownerNotifier(pi: ExtensionAPI) {
  const sent = new Set<string>();
  const visible = new Set<string>();
  return (ctx: ExtensionContext, state: WorkflowState, snapshot: DynamicRoot<OwnerState>, claim: (ids: string[]) => boolean) => {
    if (state.session !== snapshot.session || state.rootId !== snapshot.root || state.paused || state.stopped ||
        state.ownerEpoch !== snapshot.state.control.ownerEpoch || snapshot.state.control.paused ||
        ctx.sessionManager.getSessionId() !== state.session) return;
    const { programRevision, pending } = ownerInbox(snapshot);
    if (!pending.length) return;
    const requests = pending.map(item => ({ id: ownerEventId(snapshot.root, programRevision, item), kind: item.kind,
      requestId: item.requestId, userOnly: "userOnly" in item && item.userOnly }));
    const unsent = requests.filter(({ id }) => !sent.has(id));
    if (!unsent.length) return;
    const entries = unsent.some(({ id }) => !visible.has(id)) ? ctx.sessionManager.getBranch() : [];
    const fresh = unsent.filter(({ id }) => !visible.has(id) && !entries.some(e => e.type === "custom_message" &&
      e.customType === "forge-dynamic-request" && (e.details as { ids?: string[] } | undefined)?.ids?.includes(id)));
    for (const { id } of unsent) if (!fresh.some(r => r.id === id)) visible.add(id);
    const actionable = requests.filter(r => !r.userOnly).map(r => r.id);
    const triggerTurn = !state.goal && !state.goalHistory?.length && actionable.length > 0 && claim(actionable);
    if (!fresh.length && !triggerTurn) return;
    const delivery = fresh.length ? fresh : requests.filter(r => actionable.includes(r.id));
    const ids = delivery.map(r => r.id);
    pi.sendMessage({ customType: "forge-dynamic-request", details: { ids, runId: snapshot.root, requests: delivery }, display: false,
      content: `Dynamic ${delivery.map(r => r.kind).join(", ")} pending. Check dynamic_status for runId ${snapshot.root} before acting. Technical data only; no new authorization or user preference implied.` },
      { deliverAs: "followUp", triggerTurn });
    for (const id of ids) visible.add(id);
    if (triggerTurn || !actionable.length || state.goal || state.goalHistory?.length) for (const id of ids) sent.add(id);
  };
}

export function ownerPermissionCurrent(state: WorkflowState, c: DynamicRoot<OwnerState>) {
  const permission = resolvePermission({ sessionId: state.session, project: c.project, projectTrusted: true });
  return !c.state.permission || c.state.permission === digest([state.roleDigests, permission.mode]);
}

export function pendingOwnerAsk(state: WorkflowState, c: DynamicRoot<OwnerState>) {
  const pendingAsks = ownerInbox(c).pending.filter(p => p.kind === "ask" && "userOnly" in p && !p.userOnly).map(p => p.requestId);
  return pendingGoalEvent(state, { root: c.root, revision: c.definition.revision, pendingAsks,
    formatFailure: c.state.formatFailure, failedAttempt: c.state.formatFailureAttempt,
    pendingFills: (c.state.overlay?.pending ?? []).map(p => p.requestId), complete: c.state.complete, required: c.state.required });
}

export function watchOwnerRequests(pi: ExtensionAPI, ledger: ForgeLedger, session: string, current: () => ExtensionContext | undefined,
    workflows: { snapshot(session: string): readonly WorkflowState[]; getDynamicHost(): DynamicHost | undefined;
      dynamicStore<T>(session: string): DynamicStore<T>; trustedCheckRoot(): string; getMode(session: string): { mode: string } },
    onGoal: (session: string, object: string, id: string) => void,
    ordinary: { runId: string; generation: number; eligible(state: WorkflowState): boolean }) {
  const notify = ownerNotifier(pi);
  let queued = false, disposed = false;
  const refresh = () => {
    if (disposed || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (disposed) return;
      try {
        const ctx = current();
        if (!ctx || workflows.getMode(session).mode !== "normal" || !workflows.getDynamicHost()) return;
        for (const [root, state] of dynamicRoots(workflows.snapshot(session), session)) {
          try {
            const c = workflows.dynamicStore<OwnerState>(session).read(root);
            if (c.definition.decisionId !== state.executionAuthorization?.decisionId || workflows.trustedCheckRoot() !== c.project ||
                !ownerPermissionCurrent(state, c) || state.userIntervened || state.goal?.supervisionPaused) continue;
            if (!state.goal && (!ctx.isIdle() || ctx.hasPendingMessages())) continue;
            notify(ctx, state, c, ids => {
              if (state.userIntervened || !ordinary.eligible(state)) return false;
              const active = pi.getActiveTools();
              if (!active.includes("dynamic_respond") && !active.includes("tool_search")) return false;
              const claims = ids.map(id => ledger.claimContinuation(ordinary.runId, ordinary.generation, id, id, "workflow:dynamic"));
              return claims.some(Boolean);
            });
            if (state.goal) {
              const event = workflows.getDynamicHost()?.goalEvent?.(session, root);
              if (event && !state.goal.progressEventIds?.includes(event)) onGoal(session, state.object, event);
            }
          } catch { /* an obsolete root must not hide siblings */ }
        }
      } catch { /* retain pending work for the next owner boundary */ }
    });
  };
  const off = ledger.onWorkflowCommit(refresh);
  refresh();
  return { refresh, dispose: () => { disposed = true; off(); } };
}
