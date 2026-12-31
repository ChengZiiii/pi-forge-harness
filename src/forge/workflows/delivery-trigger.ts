import type { ForgeLedger } from "../ledger.js";
import type { Delivery } from "./dynamic/artifacts.js";
import type { DynamicStore } from "./dynamic/store.js";
import type { WorkflowState } from "./workflow-types.js";
import { resolveDeliveryFacts, writeWorkflowDelivery, type DeliveryResult } from "./markdown-delivery.js";

/** Adapter for the existing committed workflow facts. It never subscribes during read-only inspection. */
export function attachDeliveryTrigger(options: {
  ledger: ForgeLedger; project: string; session: string;
  snapshot: (object?: string) => WorkflowState[];
  dynamicStore: () => DynamicStore<Delivery>;
  writable: () => boolean;
  reportPath?: (state: WorkflowState) => string | undefined;
  required?: (state: WorkflowState) => boolean;
  onResult?: (state: WorkflowState, result: DeliveryResult) => void;
}) {
  const { ledger, project, snapshot, session } = options;
  let disposed = false;
  const pending = new Set<string>();
  const roots = new Map<string, string>();
  function deliver(state: WorkflowState, trigger: "completion" | "handoff") {
    if (state.session !== session) return { status: "skipped", reason: "another session" } as const;
    const dynamic = state.composite?.record.proposal.adapterId?.startsWith("dynamic.");
    const result = writeWorkflowDelivery({ project, state, index: ledger.workflowFileIndex(project), store: dynamic ? options.dynamicStore() : undefined, trigger,
      reportPath: options.reportPath?.(state), required: options.required?.(state), writable: options.writable() });
    options.onResult?.(state, result); return result;
  }
  // An unrelated commit must not backfill old runs or rewrite a report after a read-only refresh.
  const completed = new Map<string, string>();
  const observe = (state: WorkflowState, initial: boolean) => {
    const dynamic = state.composite?.record.proposal.adapterId?.startsWith("dynamic.");
    if (dynamic && state.rootId) roots.set(state.rootId, state.object);
    const facts = resolveDeliveryFacts(state, dynamic ? options.dynamicStore() : undefined);
    if (!facts.closed) { completed.delete(facts.chain); return; }
    const key = JSON.stringify([facts.root, facts.history.at(-1)?.seq, state.revision, state.goal?.completed, state.planCompletion?.digest]);
    if (completed.get(facts.chain) === key) return;
    if (initial) { completed.set(facts.chain, key); return; }
    const result = deliver(state, "completion");
    if (result.status !== "failed") completed.set(facts.chain, key);
  };
  try {
    for (const state of snapshot()) {
      try { observe(state, true); } catch { /* ignore non-delivery states */ }
    }
  } catch { /* a damaged projection cannot prevent session startup */ }
  // Subscribe to subsequent actual commits, not initial state refresh or a report view.
  const unsubscribe = ledger.onWorkflowCommit(change => {
    const object = change.object ?? (change.root && roots.get(change.root));
    if (!object || disposed || pending.has(object)) return;
    pending.add(object);
    queueMicrotask(() => {
      pending.delete(object);
      if (disposed) return;
      let states: WorkflowState[];
      try { states = snapshot(object); } catch { return; }
      for (const state of states) {
        try { observe(state, false); }
        catch (error) {
          if (state.swarm?.state === "closed" && !state.composite) options.onResult?.(state, {
            status: "failed", reason: String(error), recovery: "", required: !!options.required?.(state), delivered: false,
          });
        }
      }
    });
  });
  return { handoff(state: WorkflowState) { return deliver(state, "handoff"); },
    dispose() { disposed = true; unsubscribe(); } };
}
