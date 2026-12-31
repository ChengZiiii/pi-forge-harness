import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approvalDigest, canonicalExecutionScope, canonicalPlanContent, evaluatePlanTool, executionAuthorized,
  registerWorkflows, planFile, type WorkflowState,
} from "../../src/forge/workflows/index.js";
import { ForgeLedger } from "../../src/forge/ledger.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ts = "2026-01-01T00:00:00.000Z";
const rendered = (overrides: Partial<Parameters<typeof planFile.renderPlan>[0]> = {}) =>
  planFile.renderPlan({ goal: "goal", context: "context", approach: "approach", tasks: ["one", "two"], risks: "risks", acceptance: ["ok"], checks: [{ kind: "contains", file: "proof.txt", text: "proof" }], ...overrides }, ts);
const baseState = (): WorkflowState => ({ session: "a", object: "plan", generation: 0, mode: "solo", paused: false, stopped: false, consumed: [], plan: rendered() });
const swarm = () => ({
  version: 1 as const, runId: "plan", owner: "a", objective: "obj", revision: 1, seats: 2, state: "active" as const,
  tasks: [{ id: "t1", description: "task one", dependencies: [], claims: [{ path: "a.txt", mode: "write" as const }], acceptance: ["ok"], agent: "role-a", isolation: "none", state: "ready" as const, attempts: [] }],
  ownedChildren: [],
});
function setup(deps: Parameters<typeof registerWorkflows>[1] = {}) {
  let handler: any;
  const api = { on: (name: string, h: any) => { if (name === "tool_call") handler = h; } } as unknown as ExtensionAPI;
  const w = registerWorkflows(api, { resolveRole: role => `fixture:${role}`, verifyDecision: d => d.id.startsWith("trusted"), verifySnapshot: () => true, ...deps });
  return { w, handler };
}
const decision = (w: ReturnType<typeof setup>["w"], action: any, extra: any = {}) => ({
  id: "trusted-1", session: "a", object: "plan", generation: w.getState("a", "plan").generation,
  digest: w.decisionDigest("a", "plan"), action, ...extra,
});

describe("semantic approval digest", () => {
  it("keeps progress and evidence outside approval and binds explicit requirements", () => {
    const { w } = setup();
    const state = baseState();
    state.plan = rendered({ requirements: ["two seats"], context: `example
- [ ] 1. not work` });
    w.bind(state);
    w.decide(decision(w, "approve", { expiresAt: Date.now() + 60000 }));
    const before = w.decisionDigest("a", "plan");
    w.tick("a", "plan", 1);
    const after = w.tick("a", "plan", 1, "report.md");
    expect(after.plan).toContain("- [ ] 1. not work");
    expect(after.taskEvidence?.[0]?.text).toBe("one");
    expect(w.decisionDigest("a", "plan")).toBe(before);
    expect(approvalDigest({ ...after, plan: after.plan!.replace("two seats", "one seat") })).not.toBe(before);
  });
  it("ignores timestamps, status, ticks and audit logs but covers plan and execution scope", () => {
    const original = rendered();
    const changedMeta = planFile.transitionStatus(planFile.tickTask(planFile.transitionStatus(original, "approved", "2026-02-02T00:00:00.000Z"), 1, "2026-02-03T00:00:00.000Z"), "done", "2026-02-04T00:00:00.000Z") + "\n## Check Log\n- note\n";
    expect(canonicalPlanContent(changedMeta)).toEqual(canonicalPlanContent(original));
    expect(approvalDigest({ mode: "solo", plan: changedMeta })).toBe(approvalDigest({ mode: "solo", plan: original }));
    expect(approvalDigest({ mode: "solo", plan: rendered({ goal: "other" }) })).not.toBe(approvalDigest({ mode: "solo", plan: original }));
    expect(approvalDigest({ mode: "solo", plan: rendered({ tasks: ["one", "changed"] }) })).not.toBe(approvalDigest({ mode: "solo", plan: original }));
    expect(approvalDigest({ mode: "solo", plan: rendered({ checks: [{ kind: "contains", file: "proof.txt", text: "different" }] }) })).not.toBe(approvalDigest({ mode: "solo", plan: original }));
    expect(approvalDigest({ mode: "solo", plan: "not a plan" })).not.toBe(approvalDigest({ mode: "solo", plan: "not a plan changed" }));
    const s = baseState(); s.mode = "swarm"; s.swarm = swarm();
    const scope = approvalDigest(s);
    const progressed = structuredClone(s); progressed.swarm!.tasks[0]!.state = "reported";
    progressed.swarm!.tasks[0]!.attempts = [{ callId: "x", status: "reported" } as any];
    expect(approvalDigest(progressed)).toBe(scope);
    const roleChanged = structuredClone(s); roleChanged.swarm!.tasks[0]!.agent = "role-b";
    const claimChanged = structuredClone(s); claimChanged.swarm!.tasks[0]!.claims[0]!.path = "b.txt";
    const waveChanged = structuredClone(s); waveChanged.mode = "crew"; waveChanged.wave = { t1: 1 };
    expect(approvalDigest(roleChanged)).not.toBe(scope);
    expect(approvalDigest(claimChanged)).not.toBe(scope);
    expect(approvalDigest(waveChanged)).not.toBe(scope);
    expect(canonicalExecutionScope(progressed)).toEqual(canonicalExecutionScope(s));
  });
});

describe("Plan Mode tool policy", () => {
  it("keeps normal mode unrestricted and blocks non-read tools only in explicit plan/corrupt modes", () => {
    expect(evaluatePlanTool({ mode: "normal", epoch: 0 }, { toolName: "bash", input: {} })).toBeUndefined();
    for (const name of ["read", "grep", "find", "ls", "get_subagent_result", "swarm_status", "goal_check", "swarm_update", "plan_help", "plan_exit", "plan_approve_run", "plan_list", "plan_show", "plan_write", "workflow_list", "workflow_show", "workflow_validate", "goal_status"]) {
      expect(evaluatePlanTool({ mode: "plan", epoch: 1, selectedObject: "plan" }, { toolName: name, input: { object: "plan" } })).toBeUndefined();
    }
    for (const name of ["workflow_create", "workflow_update", "workflow_archive", "goal_start", "bash", "write", "edit", "desktop", "mcp__x", "unknown", "forge_prepare", "tool_search", "dynamic_prepare", "dynamic_eval", "dynamic_respond", "crew_begin"]) {
      expect(evaluatePlanTool({ mode: "plan", epoch: 1, selectedObject: "plan" }, { toolName: name, input: {} })).toMatch(/read-only|blocked/);
    }
    expect(evaluatePlanTool({ mode: "plan", epoch: 1, selectedObject: "plan" }, { toolName: "plan_write", input: { object: "other" } })).toMatch(/bound to plan/);
    expect(evaluatePlanTool({ mode: "plan", epoch: 1, selectedObject: "plan" }, { toolName: "Agent", input: { subagent_type: "reader" } })).toBeUndefined();
    expect(evaluatePlanTool({ mode: "plan", epoch: 1, selectedObject: "plan" }, { toolName: "Agent", input: { isolation: "worktree" } })).toBeDefined();
    expect(evaluatePlanTool({ mode: "plan", epoch: 1, selectedObject: "plan" }, { toolName: "Agent", input: { resume: "id" } })).toBeDefined();
    expect(evaluatePlanTool({ mode: "plan", epoch: 1, selectedObject: "plan" }, { toolName: "Agent", input: { schedule: "0 * * * *" } })).toBeDefined();
    for (const name of ["read", "grep", "find", "ls", "get_subagent_result", "plan_help"]) {
      expect(evaluatePlanTool({ mode: "corrupt", epoch: 4 }, { toolName: name, input: {} })).toBeUndefined();
    }
    for (const name of ["bash", "write", "Agent", "plan_write", "plan_exit", "plan_approve", "forge_prepare", "tool_search", "dynamic_prepare", "dynamic_eval", "dynamic_respond", "crew_begin"]) {
      expect(evaluatePlanTool({ mode: "corrupt", epoch: 4 }, { toolName: name, input: {} })).toMatch(/corrupt/);
    }
  });
});

describe("explicit mode, draft separation and one-time decisions", () => {
  it("does not freeze normal mode for drafts, persists explicit plan mode and isolates other sessions", async () => {
    const { w, handler } = setup();
    w.bind(baseState());
    expect(await handler({ toolName: "bash", input: {} }, { sessionManager: { getSessionId: () => "a" } })).toBeUndefined();
    const planMode = w.setMode("a", "plan", "plan");
    expect(planMode).toMatchObject({ mode: "plan", selectedObject: "plan" });
    expect(await handler({ toolName: "bash", input: {} }, { sessionManager: { getSessionId: () => "a" } })).toEqual({ block: true, reason: expect.stringMatching(/read-only/) });
    expect(await handler({ toolName: "read", input: {} }, { sessionManager: { getSessionId: () => "a" } })).toBeUndefined();
    expect(await handler({ toolName: "bash", input: {} }, { sessionManager: { getSessionId: () => "b" } })).toBeUndefined();
    expect(w.getMode("b").mode).toBe("normal");
    expect(() => w.setMode("a", "plan", undefined, planMode.epoch - 1)).toThrow(/changed during confirmation/);
    expect(w.setMode("a", "normal", undefined, planMode.epoch)).toMatchObject({ mode: "normal" });
    expect(w.getState("a", "plan").plan).toContain("status: draft");
  });

  it("separates approval from execution, lets ticks retain authorization and requires fresh approval for scope changes", () => {
    const { w } = setup();
    const s = baseState(); s.mode = "swarm"; s.swarm = swarm(); w.bind(s);
    expect(w.dispatch("a", "plan")).toEqual([]);
    w.decide(decision(w, "approve", { id: "trusted-approve", expiresAt: Date.now() + 60000 }));
    expect(planFile.parsePlan(w.getState("a", "plan").plan!).status).toBe("approved");
    expect(executionAuthorized(w.getState("a", "plan"))).toBe(false);
    expect(w.dispatch("a", "plan")).toEqual([]);
    w.tick("a", "plan", 1);
    expect(executionAuthorized(w.getState("a", "plan"))).toBe(false);
    w.decide(decision(w, "run", { id: "trusted-run", expiresAt: Date.now() + 60000 }));
    expect(executionAuthorized(w.getState("a", "plan"))).toBe(true);
    w.tick("a", "plan", 2);
    expect(executionAuthorized(w.getState("a", "plan"))).toBe(true);
    expect(w.dispatch("a", "plan").map(t => t.id)).toEqual(["t1"]);
    const next = w.getState("a", "plan");
    next.swarm!.tasks.push({ id: "t2", description: "new", dependencies: [], claims: [], acceptance: ["ok"], state: "ready", attempts: [] });
    w.replace(next, next.generation);
    expect(executionAuthorized(w.getState("a", "plan"))).toBe(false);
    expect(w.dispatch("a", "plan")).toEqual([]);
    expect(() => w.decide(decision(w, "run", { id: "trusted-old", expiresAt: Date.now() + 60000 }))).toThrow(/approved matching/);
  });

  it("rejects expired, replayed, version-mismatched and untrusted decisions before mutation", () => {
    let now = 10_000;
    let trusted = true;
    const { w } = setup({ now: () => now, verifyDecision: d => trusted && d.id.startsWith("trusted") });
    w.bind(baseState());
    const early = decision(w, "approve", { id: "trusted-expired", expiresAt: now - 1 });
    expect(() => w.decide(early)).toThrow(/expired/);
    expect(planFile.parsePlan(w.getState("a", "plan").plan!).status).toBe("draft");
    trusted = false;
    expect(() => w.decide(decision(w, "approve", { id: "trusted-unavailable", expiresAt: now + 1000 }))).toThrow(/trusted decision unavailable/);
    trusted = true;
    expect(() => w.decide(decision(w, "approve", { id: "trusted-version", expiresAt: now + 1000, shownVersion: "sha256:wrong" }))).toThrow(/version/);
    w.decide(decision(w, "approve", { id: "trusted-ok", expiresAt: now + 1000 }));
    expect(() => w.decide(decision(w, "approve", { id: "trusted-ok", expiresAt: now + 1000 }))).toThrow(/stale|mismatched/);
    now += 1001;
    expect(() => w.decide(decision(w, "approve_run", { id: "trusted-late", expiresAt: now - 1 }))).toThrow(/expired/);
    expect(executionAuthorized(w.getState("a", "plan"))).toBe(false);
  });

  it("requires quiescence for reopen and handoff, and handoff cannot move authorization", () => {
    const { w } = setup();
    const s = baseState(); s.mode = "swarm"; s.swarm = swarm(); s.swarm.tasks[0]!.state = "running"; w.bind(s);
    w.decide(decision(w, "approve_run", { id: "trusted-auth", expiresAt: Date.now() + 60000 }));
    expect(executionAuthorized(w.getState("a", "plan"))).toBe(true);
    expect(() => w.decide(decision(w, "reopen", { id: "trusted-reopen", expiresAt: Date.now() + 60000 }))).toThrow(/not quiescent/);
    expect(() => w.decide(decision(w, "handoff", { id: "trusted-handoff", expiresAt: Date.now() + 60000, targetSession: "b" }))).toThrow(/not quiescent/);
    const quiet = w.getState("a", "plan"); quiet.swarm!.tasks[0]!.state = "accepted"; w.replace(quiet, quiet.generation);
    expect(() => w.decide(decision(w, "handoff", { id: "trusted-handoff", expiresAt: Date.now() + 60000, targetSession: "b" }))).toThrow(/original session/);
    expect(w.snapshot("b")).toEqual([]);
    expect(executionAuthorized(w.getState("a", "plan"))).toBe(true);
    expect(w.getMode("b").mode).toBe("normal");
  });
});

describe("durable mode corruption and isolation", () => {
  it("surfaces corrupt stored mode, blocks dangerous decisions, and only explicit repair restores normal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-plan-mode-"));
    let ledger: ForgeLedger | undefined;
    try {
      const file = join(dir, "ledger.sqlite");
      ledger = new ForgeLedger(file);
      ledger.createRun({ runId: "run-1", project: dir, parentSession: "session-1" });
      const generation = ledger.acquireControl("run-1", "owner");
      ledger.workflowBind("run-1", generation, "session-1", "plan", JSON.stringify(baseState()));
      const { w, handler } = setup();
      w.attach(ledger, "run-1", generation, "session-1");
      w.configureRoleResolver("session-1", role => `fixture:${role}`);
      w.setMode("session-1", "plan", "plan");
      expect(w.getMode("session-1")).toMatchObject({ mode: "plan", selectedObject: "plan" });
      expect(w.getMode("other-session").mode).toBe("normal");
      ledger.db.prepare("UPDATE session_modes SET mode='weird' WHERE project=? AND session_id=?").run(dir, "session-1");
      expect(w.getMode("session-1").mode).toBe("corrupt");
      expect(await handler({ toolName: "bash", input: {} }, { sessionManager: { getSessionId: () => "session-1" } })).toEqual({ block: true, reason: expect.stringMatching(/corrupt/) });
      expect(await handler({ toolName: "read", input: {} }, { sessionManager: { getSessionId: () => "session-1" } })).toBeUndefined();
      expect(() => w.decide({ id: "trusted-1", session: "session-1", object: "plan", generation: 0, digest: w.decisionDigest("session-1", "plan"), action: "approve", expiresAt: Date.now() + 60000 })).toThrow(/corrupt/);
      expect(w.setMode("session-1", "normal", undefined, w.getMode("session-1").epoch)).toMatchObject({ mode: "normal" });
      expect(w.getMode("session-1").mode).toBe("normal");
      ledger.releaseControl("run-1", "owner", generation);
      ledger.close();
    } finally {
      try { ledger?.close(); } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
