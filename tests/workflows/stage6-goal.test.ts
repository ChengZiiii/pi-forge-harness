import { describe, expect, it } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { goalDigest, registerWorkflows, type WorkflowState } from "../../src/forge/workflows/index.js";
import { ForgeLedger } from "../../src/forge/ledger.js";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";

const goal = (object: string, startedAt: number, extra: Record<string, unknown> = {}) => {
  const g: any = {
    maxMinutes: 4320, elapsedMinutes: 0, maxTurns: 10, turnsUsed: 0, noProgress: 0,
    description: object, checks: [{ kind: "contains", file: "x", text: "y" }], startedAt, ...extra,
  };
  g.authorization = goalDigest(g);
  return g;
};
const task = (id: string) => ({ id, description: id, dependencies: [] as string[], claims: [], acceptance: [] as string[], state: "ready" as const, attempts: [] });
const swarm = (object: string) => ({
  version: 1 as const, runId: object, owner: "a", objective: object, revision: 1, seats: 2,
  state: "active" as const, tasks: [task("t1")], ownedChildren: [],
});
const base = (object: string, startedAt?: number): WorkflowState => ({
  session: "a", object, generation: 0, mode: "swarm", paused: false, stopped: false, consumed: [],
  swarm: swarm(object), ...(startedAt === undefined ? {} : { goal: goal(object, startedAt) as any }),
});
const setup = (now = () => 1000) => {
  const handlers = new Map<string, any>();
  const api = { on: (name: string, handler: any) => { handlers.set(name, handler); } } as unknown as ExtensionAPI;
  const w = registerWorkflows(api, { resolveRole: role => `fixture:${role}`, verifySnapshot: () => true, verifyDecision: () => true, now });
  return { w, handlers };
};

describe("Stage 6 G01 queue head and supervision controls", () => {
  it("even the Goal head needs a pre-send veto while independent objects stay unaffected", () => {
    const { w } = setup();
    w.bind(base("first", 1000));
    w.bind(base("second", 2000));
    w.bind(base("independent"));
    expect(w.goalDecision("a")).toMatchObject({ action: "stop", object: "first" });
    expect(w.dispatch("a", "first")).toEqual([]);
    expect(w.dispatch("a", "second")).toEqual([]);
    expect(w.dispatch("a", "independent").map(t => t.id)).toEqual(["t1"]);

    // A paused/supervision-paused head yields; the next Goal is selected but still cannot dispatch.
    const first = w.getState("a", "first");
    first.goal!.supervisionPaused = true;
    w.replace(first, first.generation);
    expect(w.goalDecision("a")).toMatchObject({ action: "stop", object: "second" });
    expect(w.dispatch("a", "first")).toEqual([]);
    expect(w.dispatch("a", "second")).toEqual([]);

    // Resuming supervision restores queue order without clearing consumption.
    const resumed = w.getState("a", "first");
    resumed.goal!.supervisionPaused = false;
    w.replace(resumed, resumed.generation);
    expect(w.goalDecision("a").object).toBe("first");
    expect(w.goalDecision("a").queue.find((item: any) => item.object === "first")?.reason).toBeUndefined();
    expect(w.goalDecision("a").queue.find((item: any) => item.object === "second")?.reason).toBeUndefined();

    // Execution pause is independent and takes precedence over supervision resume.
    const pausedExecution = w.getState("a", "first");
    pausedExecution.paused = true;
    w.replace(pausedExecution, pausedExecution.generation);
    expect(w.goalDecision("a").object).toBe("second");
    expect(w.goalDecision("a").queue.find((item: any) => item.object === "first")?.reason).toBe("paused");
    expect(w.dispatch("a", "first")).toEqual([]);

    // Detaching cannot convert legacy Goal-only work into independent execution.
    const detached = w.getState("a", "first");
    detached.paused = false;
    delete detached.goal;
    w.replace(detached, detached.generation);
    expect(detached.swarm?.tasks).toHaveLength(1);
    expect(w.dispatch("a", "first")).toEqual([]);
  });

  it("keeps separately authorized ordinary dispatch available while Goal supervision is paused", () => {
    const { w } = setup();
    const independent = base("independent", 1000);
    independent.goal!.supervisionPaused = true;
    independent.executionAuthorization = {
      decisionId: "ordinary-run-decision", digest: "ordinary-execution-digest",
      version: "workflow-v1:ordinary-execution-digest", session: "a", authorizedAt: 1000,
    };
    independent.consumed.push("ordinary-run-decision");
    w.bind(independent);

    const supervisionOnly = base("supervision-only", 2000);
    supervisionOnly.goal!.supervisionPaused = true;
    w.bind(supervisionOnly);

    expect(w.dispatch("a", "independent").map(item => item.id)).toEqual(["t1"]);
    expect(w.dispatch("a", "supervision-only")).toEqual([]);
    expect(w.goalDecision("a").queue.find(item => item.object === "independent")?.reason).toBe("paused");
  });

  it("keeps elapsed time and turn budgets across pause, head switch, reload and 4320/5760 finite limits", () => {
    let time = 1000;
    const dir = mkdtempSync(path.join(tmpdir(), "forge-stage6-budget-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    try {
      ledger.createRun({ runId: "r", project: dir, parentSession: "a" });
      const generation = ledger.acquireControl("r", "owner");
      const { w, handlers } = setup(() => time);
      w.attach(ledger, "r", generation, "a");
      const first = base("first", 1000); first.goal = goal("first", 1000, { maxMinutes: 4320, maxTurns: 8, elapsedMinutes: 5, turnsUsed: 2 }) as any;
      const second = base("second", 2000); second.goal = goal("second", 2000, { maxMinutes: 5760, maxTurns: 5 }) as any;
      w.bind(first); w.bind(second);
      time += 60000;
      handlers.get("turn_end")({ messageEntryId: "t1", toolResults: [] }, { sessionManager: { getSessionId: () => "a" } });
      expect(w.getState("a", "first").goal).toMatchObject({ elapsedMinutes: 5, turnsUsed: 2 });
      expect(w.getState("a", "second").goal!.turnsUsed).toBe(0);

      // No verified activity: switching queue heads cannot charge either Goal.
      const p = w.getState("a", "first"); p.goal!.supervisionPaused = true; w.replace(p, p.generation);
      time += 120000;
      expect(w.goalDecision("a").object).toBe("second");
      const unpause = w.getState("a", "second"); unpause.goal!.supervisionPaused = true; w.replace(unpause, unpause.generation);
      time += 30000;
      // Reload with a new facade attached to the same durable ledger.
      const reloaded = setup(() => time).w;
      reloaded.attach(ledger, "r", generation, "a");
      expect(reloaded.getState("a", "first").goal).toMatchObject({ elapsedMinutes: 5, turnsUsed: 2, maxMinutes: 4320 });
      expect(reloaded.getState("a", "second").goal!.elapsedMinutes).toBe(0);
      expect(reloaded.getState("a", "first").goal!.continuationEvents ?? []).toEqual([]);

      // Explicit longer finite limits are preserved; invalid budgets fail closed.
      const longer = reloaded.getState("a", "first");
      longer.goal!.maxMinutes = 9000; longer.goal!.authorization = goalDigest(longer.goal!); longer.goal!.supervisionPaused = false;
      reloaded.replace(longer, longer.generation);
      expect(reloaded.goalDecision("a").object).toBe("first");
      const invalid = reloaded.getState("a", "first");
      invalid.goal!.maxMinutes = 0;
      invalid.goal!.authorization = goalDigest(invalid.goal!);
      reloaded.replace(invalid, invalid.generation);
      expect(reloaded.goalDecision("a").queue.find((item: any) => item.object === "first")?.reason).toBe("invalid-budget");
      expect(reloaded.dispatch("a", "first")).toEqual([]);

      // Waiting in the queue cannot consume the time budget.
      const bounded = setup(() => time);
      const s = base("bounded", 1000);
      s.goal = goal("bounded", 1000, { maxMinutes: 4320 }) as any;
      bounded.w.bind(s);
      time += 4320 * 60000;
      expect(bounded.w.goalDecision("a").reason).toBe("supervision-unverified");
      expect(bounded.w.getState("a", "bounded").goal!.elapsedMinutes).toBe(0);
      expect(bounded.w.dispatch("a", "bounded")).toEqual([]);
    } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("rejects clock anomalies without negative consumption or unbounded budget", () => {
    let time = 60000;
    const { w, handlers } = setup(() => time);
    const s = base("run", 1000); s.mode = "solo"; s.goal = goal("run", 1000, { maxMinutes: 60 }) as any;
    w.bind(s);
    time = 660000;
    // A backward clock jump cannot subtract elapsed consumption.
    const moved = w.getState("a", "run"); moved.goal!.supervisionPaused = true; w.replace(moved, moved.generation);
    expect(w.getState("a", "run").goal!.elapsedMinutes).toBe(0);
    time = 0;
    const resumed = w.getState("a", "run"); resumed.goal!.supervisionPaused = false; w.replace(resumed, resumed.generation);
    time = 600000;
    const pausedAgain = w.getState("a", "run"); pausedAgain.goal!.supervisionPaused = true; w.replace(pausedAgain, pausedAgain.generation);
    expect(w.getState("a", "run").goal!.elapsedMinutes).toBe(0);
    // Invalid clock while active fails closed instead of granting infinite time.
    const active = w.getState("a", "run"); active.goal!.supervisionPaused = false; w.replace(active, active.generation);
    time = Number.NaN;
    expect(w.goalDecision("a").action).toBe("stop");
    expect(w.goalDecision("a").reason).toBe("invalid-budget");
    time = 600000 + 60000;
    expect(w.goalDecision("a").action).toBe("stop");
    handlers.get("turn_end")({ messageEntryId: "t1", toolResults: [] }, { sessionManager: { getSessionId: () => "a" } });
    expect(w.getState("a", "run").goal!.turnsUsed).toBe(0);
  });
});

describe("Stage 6 G02 attributed progress, stalls and budgets", () => {
  it("records distinct progress without attributing unbound Pi turns or settlements", () => {
    const { w, handlers } = setup();
    const s = base("run", 1000); s.goal = goal("run", 1000, { maxTurns: 3 }) as any;
    w.bind(s);
    const ctx = { sessionManager: { getSessionId: () => "a" } };
    expect(w.recordProgress("a", "run", "receipt:t1:attempt-1", { continuation: true })).toBe(true);
    expect(w.recordProgress("a", "run", "receipt:t1:attempt-1", { continuation: true })).toBe(false);
    const before = w.getState("a", "run");
    handlers.get("turn_end")({ messageEntryId: "turn-1", toolResults: [{ toolName: "write", isError: false }] }, ctx);
    handlers.get("turn_end")({ messageEntryId: "turn-1", toolResults: [] }, ctx);
    handlers.get("agent_settled")({ aborted: false }, ctx);
    expect(w.getState("a", "run")).toEqual(before);
    expect(w.recordProgress("a", "run", "accept:t1:attempt-1", { continuation: true })).toBe(true);
    const after = w.getState("a", "run");
    for (const messageEntryId of ["turn-2", "turn-3", "turn-3"]) {
      handlers.get("turn_end")({ messageEntryId, toolResults: [] }, ctx);
      handlers.get("agent_settled")({ aborted: false }, ctx);
    }
    expect(w.getState("a", "run")).toEqual(after);
    expect(after.goal).toMatchObject({ turnsUsed: 0, noProgress: 0, progressSinceSettlement: true });
    expect(w.goalDecision("a")).toMatchObject({ action: "stop", reason: "supervision-unverified" });
    expect(w.dispatch("a", "run")).toEqual([]);
  });

  it("records plan ticks as verified progress without making unrelated main writes progress", async () => {
    const { w, handlers } = setup();
    const plan = (await import("../../src/forge/workflows/plan-file.js")).renderPlan(
      { goal: "g", context: "c", approach: "a", tasks: ["one"], risks: "r", acceptance: ["ok"], checks: [{ kind: "contains", file: "x", text: "y" }] },
      new Date(1000).toISOString(),
    );
    const s = base("run", 1000); s.mode = "solo"; s.goal = goal("run", 1000) as any; s.plan = plan;
    w.bind(s);
    w.decide({ id: "run", session: "a", object: "run", generation: 0, digest: w.decisionDigest("a", "run"), action: "approve_run" });
    const ctx = { sessionManager: { getSessionId: () => "a" } };
    handlers.get("turn_end")({ messageEntryId: "u1", toolResults: [{ toolName: "write", isError: false }] }, ctx);
    handlers.get("agent_settled")({ aborted: false }, ctx);
    expect(w.getState("a", "run").goal!.noProgress).toBe(0);
    w.tick("a", "run", 1);
    expect(w.getState("a", "run").goal!.progressEventIds?.some(id => id.startsWith("plan:run:1:"))).toBe(true);
    handlers.get("agent_settled")({ aborted: false }, ctx);
    expect(w.getState("a", "run").goal!.noProgress).toBe(0);
  });

  it("keeps waiting Workers from consuming main turns and preserves budget on explicit Goal recovery", async () => {
    let time = 1000;
    const { w, handlers } = setup(() => time);
    const s = base("run", 1000); s.goal = goal("run", 1000, { maxMinutes: 60, maxTurns: 5 }) as any;
    w.bind(s);
    const ctx = { sessionManager: { getSessionId: () => "a" } };
    // A running worker produces no main-model turn or progress by itself.
    handlers.get("agent_settled")({ aborted: false }, ctx);
    handlers.get("agent_settled")({ aborted: false }, ctx);
    expect(w.getState("a", "run").goal).toMatchObject({ turnsUsed: 0, noProgress: 0 });
    expect(w.goalDecision("a").reason).toBe("supervision-unverified");
    time += 5 * 60000;
    // A blocked Goal is out of the active queue, so remaining paused time is not consumed.
    expect(w.getState("a", "run").goal!.elapsedMinutes).toBe(0);
    expect(w.getState("a", "run").goal!.turnsUsed).toBe(0);
  });

  it("closes execution after restart with the current controller generation for historical stopped attempts", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-stage6-close-generations-"));
    const file = path.join(dir, "ledger.sqlite");
    let ledger = new ForgeLedger(file);
    ledger.createRun({ runId: "run", project: dir, parentSession: "a" });
    const g1 = ledger.acquireControl("run", "owner-1");
    const w1 = setup().w;
    w1.attach(ledger, "run", g1, "a");
    const state = base("run");
    state.swarm!.tasks[0].state = "accepted";
    state.swarm!.tasks[0].attempts = [{ number: 1, callId: "call-close", childId: "child", agent: "Explore", status: "reported", report: "done" } as any];
    w1.bind(state);
    ledger.reserve({ runId: "run", taskId: JSON.stringify(["run", "t1"]), attempt: 1, dispatchId: "call-close", generation: g1 }, []);
    ledger.bind("call-close", g1, "child");
    ledger.start("call-close", g1);
    ledger.recordResult("call-close", g1, "child", "receipt-close", JSON.stringify({ status: "completed", outcome: "executed", result: "done" }));
    ledger.confirmStopped("call-close", "confirmed stopped");
    ledger.releaseControl("run", "owner-1", g1);
    ledger.close();

    ledger = new ForgeLedger(file);
    const g2 = ledger.acquireControl("run", "owner-2");
    expect(g2).toBe(g1 + 1);
    const w2 = setup().w;
    w2.attach(ledger, "run", g2, "a");
    const closed = w2.closeExecution("a", "run", "swarm");
    expect(closed.swarm?.state).toBe("closed");
    expect(ledger.getAttempt("call-close").generation).toBe(g1);
    expect(ledger.getAttempt("call-close").current_generation).toBe(g2);
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
