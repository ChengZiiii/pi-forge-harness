import { expect, it, vi } from "vitest";
import { gapContext, ordinaryGap, WakeCoordinator } from "../src/forge/reconcile-wake.js";
import type { ForgeLedger } from "../src/forge/ledger.js";
import type { WorkflowState } from "../src/forge/workflows/workflow-types.js";

it("scopes the gap turn to its own result and check without changing later chat", () => {
  const history = { role: "user", content: "private history" };
  const marker = { role: "custom", customType: "forge-workflow-gap", details: { gapToken: "live" } };
  const check = [{ role: "assistant" }, { role: "toolResult" }];
  const messages = [history, marker, ...check];
  expect(gapContext(messages, "live")).toEqual([marker, ...check]);
  expect(gapContext(messages, "other")).toBeUndefined();
  expect(gapContext([...messages, history], "live")).toBeUndefined();
  expect(gapContext([...messages, { role: "custom" }], "live")).toBeUndefined();
  expect(messages[0]).toBe(history);
});

it("releases all claims when authorization disappears during batch acquisition", () => {
  const claimed = new Set<string>();
  const submit = vi.fn();
  const ledger = {
    claimedWakes: () => [...claimed], pendingWakes: () => ["a", "b"].filter(id => !claimed.has(id)),
    claimWake: (_: string, __: number, id: string) => Boolean(claimed.add(id)),
    releaseWake: (_: string, __: number, id: string) => claimed.delete(id),
  } as unknown as ForgeLedger;
  new WakeCoordinator(ledger, "run", 1, submit, () => claimed.size < 2).request();
  expect(submit).not.toHaveBeenCalled();
  expect(claimed.size).toBe(0);
});

it.each(["crew", "swarm"] as const)("limits %s gaps to the original stopped attempt, not a sibling, Goal or stale writer", mode => {
  const failed = mode === "crew";
  const state: WorkflowState = {
    session: "parent", object: "unit", generation: 5, ownerEpoch: 3, rootId: "root", proposalKind: "direct", mode,
    consumed: ["decision"], roleDigests: { task: "role" }, paused: false, stopped: false,
    executionAuthorization: { session: "parent", decisionId: "decision", digest: "d", version: "v", scope: "scope" },
    swarm: { state: "active", owner: "parent", version: 1, runId: "root", objective: "private", ownedChildren: [], seats: 2, revision: 1,
      tasks: [{ id: "task", description: "private", dependencies: [], acceptance: [], claims: [], decision: "needs-decision",
        state: failed ? "failed" : "reported", attempts: [{ callId: "id", number: 1, status: failed ? "failed" : "reported",
          report: "private", ...(!failed ? { checkFailure: "private" } : {}) }] }] },
  };
  const row = { run_id: "run", current_generation: 2, generation: 2, task_id: JSON.stringify(["unit", "task"]),
    attempt: 1, stopped: 1, state: "reported", observation_state: "confirmed" };
  const ledger = { getAttempt: () => row,
    workflowAdmission: () => ({ attempt_id: "id", session_id: "parent", owner_epoch: 3, role_digest: "role", object_id: "unit" }),
    getDecision: () => ({ run_id: "run", session_id: "parent", consumed: 1, source: "trusted-ui", action: "run", execution_binding: "bound", scope: "scope" }) };
  const gap = (patch: Partial<WorkflowState> = {}) => ordinaryGap({ ...state, ...patch }, "id", ledger, "run", 2, "parent");
  expect(gap()?.reason).toBe(failed ? "worker failed" : "acceptance check failed");
  expect(JSON.stringify(gap())).not.toContain("private");
  expect(gap()?.key).toBe(gap({ generation: 6 })?.key);
  for (const patch of [{ paused: true }, { stopped: true }, { ownerEpoch: 4 }, { session: "other" }, { consumed: [] },
    { goal: { maxMinutes: 10, elapsedMinutes: 0, turnsUsed: 0, maxTurns: 1, noProgress: 0 } },
    { goalHistory: [{ maxMinutes: 10, elapsedMinutes: 0, turnsUsed: 0, maxTurns: 1, noProgress: 0 }] }]) expect(gap(patch)).toBeUndefined();
  state.arrangement = { original: {} as never, history: [], graphDigest: "g", roles: {} };
  const task = state.swarm!.tasks[0]!;
  task.state = "reported"; task.decision = undefined;
  task.attempts[0]!.status = "reported"; delete task.attempts[0]!.checkFailure;
  expect(gap()?.reason).toBe("review worker report");
  task.state = "accepted";
  Object.assign(row, { accepted: 1 });
  state.swarm!.tasks.push({ ...task, id: "remaining", attempts: [], state: "ready" });
  expect(gap()).toBeUndefined();
  state.swarm!.tasks.pop();
  expect(gap()?.reason).toMatch(/arrangement settled/);
  expect(gap()?.key).toBe(gap({ generation: 99 })?.key);
  expect(gap({ userIntervened: true })).toBeUndefined();
  row.observation_state = "unknown";
  expect(gap()).toBeUndefined();
});
