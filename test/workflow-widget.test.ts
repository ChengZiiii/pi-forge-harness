import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readInspections } from "../src/forge/workflows/inspector.js";
import { resolveDeliveryFacts } from "../src/forge/workflows/markdown-delivery.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForgeLedger } from "../src/forge/ledger.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { approvalDigest, goalDigest, registerWorkflows, workflowVersion, type GoalState, type WorkflowState } from "../src/forge/workflows/index.js";
import { renderGoalDashboard } from "../src/forge/workflows/goal-dashboard.js";
import { renderPlan } from "../src/forge/workflows/plan-file.js";
import { projectWorkflowWidget as project } from "../src/forge/workflows/workflow-widget.js";
import { projectWorkflowStatus } from "../src/ui/workflow-status.js";
import { WorkflowWidget } from "../src/ui/workflow-widget.js";
import { disposeWorkflowInspector, showWorkflowInspector } from "../src/ui/workflow-inspector.js";

import { fixture, launchFixture } from "./workflow-admission-fixture.js";

const now = 120_000;
function active(object = "alpha", turnsUsed = 7): WorkflowState {
  const goal: GoalState = { description: "private-prompt", startedAt: 1000, activeSince: now,
    checks: [{ kind: "contains", file: "out", text: "ok" }], elapsedMinutes: 12,
    maxMinutes: 60, turnsUsed, maxTurns: 30, noProgress: 0 };
  goal.authorization = goalDigest(goal);
  return { session: "s", object, generation: 0, mode: "solo", paused: false, stopped: false, consumed: [], goal };
}
const text = (s: WorkflowState) => project([s], "s", now, "en").lines.join(" ");

describe("workflow projection", () => {
  it("groups only explicitly associated same-session workers without inventing totals", () => {
    const workers = [
      { status: "running", cooperation: { sessionId: "s", workId: "one", method: "crew" } },
      { status: "completed", cooperation: { sessionId: "s", workId: "one", method: "crew" } },
      { status: "running", cooperation: { sessionId: "other", workId: "one", method: "crew" } },
      { status: "running" },
    ];
    const lines = project([], "s", now, "en", undefined, workers as never).lines;
    expect(lines).toEqual(["Crew · 1 in flight · 1 returned · total unknown"]);
  });
  it("projects the same ledger snapshot without writes across inspect, Goal and Widget", () => {
    const f = fixture({ session: "s", now: () => now });
    const service = launchFixture(f, { now: () => now });
    const s = group("crew");
    s.executionAuthorization = { decisionId: "execution", digest: approvalDigest(s), version: workflowVersion(s), session: "s" };
    s.consumed = ["execution"];
    f.workflows.bind(s);
    for (const [label, status] of [["blocked: supervision unverified", "blocked"], ["supervision paused", "paused"], ["complete", "none"]] as const) {
      const state = f.workflows.getState("s", s.object);
      const snapshot = f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, "s");
      expect(service.inspect("s", s.object)).toMatchObject({ supervision: status, dispatch: "enabled", goal: { turnsUsed: 7, elapsedMinutes: 12 } });
      expect(renderGoalDashboard([state], now)).toContain(`Status: ${label}`);
      const panel = projectWorkflowStatus("goal", "s", [state]).rows[0]!.summary;
      expect(panel).toContain(`Goal ${label}`);
      expect(panel).toContain("7/30");
      expect(panel).toContain("12/60");
      if (status === "none") expect(text(state)).not.toContain("Goal");
      else expect(text(state)).toContain(label);
      expect(f.ledger.workflowSnapshot(f.runId, f.ownerGeneration, "s")).toEqual(snapshot);
      if (status === "none") break;
      if (status === "blocked") state.goal!.supervisionPaused = true;
      else state.goal!.completed = true;
      f.workflows.replace(state, state.generation);
    }
  });

  it("keeps pending Goal and reused instances visible after Dynamic execution closes", () => {
    const s = { ...active(), dynamic: { expanded: 5, accepted: 5, reused: 4, artifacts: 1 },
      swarm: { state: "closed" } as WorkflowState["swarm"] };
    expect(text(s)).toMatch(/Goal.*reused 4/);
    s.goal!.completed = true;
    expect(text(s)).toBe("");
  });
  it("freezes unverified timestamps and removes completed goals even with stale pause flags", () => {
    const state = active();
    const before = structuredClone(state);
    for (const time of [now, now + 60_000, now + 90 * 60_000]) {
      const view = project([state], "s", time, "en");
      expect(view.ticking).toBe(false);
      for (const line of [view.lines.join(" "), renderGoalDashboard([state], time)]) {
        expect(line).toContain("blocked: supervision unverified");
        expect(line).toMatch(/12 *[/] *60/);
      }
      expect(project([state], "s", time, "zh").lines[0]).toContain("监督待核实");
    }
    expect(state).toEqual(before);
    state.paused = true;
    Object.assign(state.goal!, { completed: true, supervisionPaused: true, completionFailures: ["obsolete"] });
    expect(renderGoalDashboard([state], now)).toContain("Status: complete");
    expect(renderGoalDashboard([state], now)).not.toMatch(/paused|obsolete|unverified/);
    expect(project([state], "s", now, "en")).toEqual({ lines: [], ticking: false });
  });

  it("tracks supervision separately from dispatch and freezes elapsed time", () => {
    const state = active();
    delete state.goal!.activeSince;
    state.goal!.supervisionPaused = true;
    const runtime = registerWorkflows({ on() {} } as unknown as ExtensionAPI, { now: () => now, verifySnapshot: () => true });
    runtime.bind(state);
    expect(runtime.goalDecision("s").reason).toBe("paused");
    const saved = runtime.getState("s", "alpha");
    expect(saved.paused).toBe(false);
    for (const line of [text(saved), renderGoalDashboard([saved], now)]) {
      expect(line).toMatch(/paus/i);
      expect(line).not.toMatch(/queued/i);
    }
    expect(project([saved], "s", now + 60_000, "en")).toEqual({ lines: [text(saved)], ticking: false });
  });

  it.each<[Partial<GoalState>, RegExp]>([
    [{ noProgress: 2 }, /no.progress|stalled/i], [{ completionRequested: true }, /check/i],
    [{ turnsUsed: 30 }, /turn.*budget|budget.*turn|turn limit/i], [{ elapsedMinutes: 60 }, /time.*budget|budget.*time|time limit/i],
  ])("uses the dashboard budget and reason for %j", (patch, reason) => {
    const s = active();
    Object.assign(s.goal!, patch);
    for (const line of [text(s), renderGoalDashboard([s], now)]) {
      expect(line).toMatch(reason);
      expect(line).toMatch(new RegExp(`${s.goal!.turnsUsed}\\s*/\\s*30`));
      expect(line).toMatch(new RegExp(`${s.goal!.elapsedMinutes}\\s*/\\s*60`));
    }
  });

  it("retains failed checks without raw logs and clears obsolete reasons on resume", () => {
    const s = active();
    s.paused = true;
    delete s.goal!.activeSince;
    s.goal!.completionFailures = ["private-log"];
    expect(text(s)).toMatch(/check|fail/i);
    expect(text(s)).not.toMatch(/private/);
    s.paused = false;
    s.goal!.activeSince = now;
    expect(text(s)).not.toMatch(/paus|check|fail/i);
  });

  it("uses the session mode and rejects a future clock without inventing elapsed time", () => {
    const s = active();
    const planning = { ...s, sessionMode: "plan" as const };
    for (const line of [text(planning), renderGoalDashboard([planning], now)]) expect(line).toContain("planning");
    s.goal!.activeSince = now + 1;
    expect(text(s)).toMatch(/(invalid budget|supervision unverified).*12[/]60/);
    expect(project([s], "s", now, "en").ticking).toBe(false);
  });

  it("limits rows, prioritizes intervention, isolates errors and remote sessions", () => {
    const bad = { ...active(), get goal(): GoalState { throw Error("private-error"); } };
    const action = active("注意\n\x1b[31m", 9);
    action.paused = true;
    delete action.goal!.activeSince;
    const states = [bad, { ...active("remote", 24), session: "other" }, ...Array.from({ length: 6 }, (_, i) => active(`common-prefix-${i}`)), action];
    for (const language of ["zh", "en"] as const) {
      const { lines } = project(states, "s", now, language);
      expect(lines.length).toBeLessThanOrEqual(4);
      expect(lines[0]).toMatch(language === "zh" ? /暂停/ : /paus/i);
      expect(lines[0]).toContain("9/30");
      expect(lines.join("")).not.toMatch(/[\u0000-\u001f\u007f]|private|24\/30/);
      expect(lines.at(-1)).toMatch(/\d.*(详情|菜单|更多|more|detail|menu|\/forge)/i);
      expect(new Set(lines).size).toBe(lines.length);
      const narrow = project(states, "s", now, language, 32).lines;
      expect(narrow[0]).toContain("9/30");
      expect(narrow.every(line => visibleWidth(line) <= 32)).toBe(true);
    }
  });
});

function group(mode: "crew" | "swarm"): WorkflowState {
  const state = active();
  state.mode = mode;
  state.swarm = { version: 1, runId: "r", owner: "s", objective: "private-prompt", revision: 3, seats: 3,
    state: "active", ownedChildren: [], tasks: (["accepted", "running", "failed"] as const).map((status, i) => ({
      id: `t${i}`, description: `step${i}`, claims: [], dependencies: [], acceptance: [], state: status,
      attempts: [{ number: 1, callId: `old${i}`, status: "failed" }, { number: 2, callId: `new${i}`, status: status === "accepted" ? "reported" : status }],
    })) };
  return state;
}

it.each(["crew", "swarm"] as const)("counts %s tasks once across attempts and keeps Goal separate", mode => {
  const s = group(mode);
  const before = structuredClone(s);
  const { lines } = project([s], "s", now, "en");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/Goal.*7\/30/);
  expect(lines[1]).toMatch(new RegExp(mode, "i"));
  expect(lines[1]).toContain("1/3");
  expect(lines[1]).toMatch(/1 running|running\D*1/i);
  expect(lines[1]).toMatch(/1 (failed|blocked)|(failed|blocked)\D*1/i);
  expect(lines.join("")).not.toMatch(/old|new|private/);
  expect(s).toEqual(before);
  delete s.swarm;
  expect(text(s)).not.toMatch(/0\/0|NaN|undefined|1\/3/);
});

it("portable8 inspects standalone report references without parsing Markdown or mixing sessions", () => {
  const project = mkdtempSync(join(tmpdir(), "widget-reports-"));
  const ledger = new ForgeLedger(join(project, "ledger.sqlite"));
  try {
    const plan = active("plan\nname");
    delete plan.goal;
    plan.plan = renderPlan({ goal: "verify", context: "context", approach: "run", tasks: ["one", "two", "three", "four"], risks: "none", acceptance: ["ok"] }, "2026-01-01");
    const goal = active("goal"), other = { ...plan, session: "other", object: "foreign" };
    const index = ledger.workflowFileIndex(project);
    const link = (state: WorkflowState, relative: string) => index.put("report", resolveDeliveryFacts(state).chain, { relative, content: "indexed" });
    link(plan, "plan.md");
    link(goal, "missing.md");
    link(other, "foreign.md");
    writeFileSync(join(project, "plan.md"), "private body without managed markers");
    const read = () => readInspections("s", [null as unknown as WorkflowState, other, plan, goal], [], ledger, "run", 1, project);
    const views = read();
    expect(views).toHaveLength(3);
    expect(new Set(views.map(v => v.title)).size).toBe(3);
    expect(views.find(v => v.title === "plan name")?.nodes).toHaveLength(4);
    const reports = views.filter(v => v.nodes[0]?.id === "report");
    expect(reports[0].nodes[0].summary).toContain("available");
    expect(reports[0].nodes[0].detail.join(" ")).toContain("plan.md");
    expect(reports[1].nodes[0].summary).toMatch(/missing|缺失/);
    expect(reports[1].nodes[0].detail.join(" ")).toContain("missing.md");
    expect(JSON.stringify(views)).not.toMatch(/foreign|private body|\\n/);
    link(plan, "../unsafe\npath.md");
    expect(read().map(v => v.title)).toEqual(["plan name", reports[1].title]);
  } finally {
    ledger.close();
    rmSync(project, { recursive: true, force: true });
  }
});

it("pairs a parsed plan with Goal without treating an approval wait as execution", () => {
  const s = active();
  s.plan = renderPlan({ goal: "verify", context: "private-context", approach: "run", tasks: ["one", "two", "three", "four"], risks: "none", acceptance: ["ok"] }, "2026-01-01");
  const draft = project([s], "s", now, "en").lines.find(line => /Plan/.test(line));
  expect(draft).toMatch(/approv|draft/i);
  expect(draft).not.toMatch(/running/i);
  s.plan = s.plan.replace("status: draft", "status: approved").replace("[ ]", "[x]").replace("[ ]", "[x]");
  s.swarm = group("crew").swarm;
  s.swarm!.tasks[1]!.id = "third-task";
  s.approvedDigest = approvalDigest(s);
  s.executionAuthorization = { session: "s", decisionId: "run", digest: s.approvedDigest, version: workflowVersion(s) };
  const lines = project([s], "s", now, "en").lines;
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatch(/Goal.*7\/30/);
  expect(lines[0]).toContain("blocked: supervision unverified");
  expect(lines[1]).toMatch(/Plan.*2\/4.*current.*third/i);
});

function host(session = "s") {
  const setWidget = vi.fn();
  const ctx = { mode: "rpc", hasUI: true, ui: { setWidget }, sessionManager: { getSessionId: () => session } };
  const unsubscribe = vi.fn();
  let refresh = () => {};
  const subscribe = vi.fn((callback: () => void) => { refresh = callback; return unsubscribe; });
  return { ctx: ctx as unknown as Parameters<WorkflowWidget["bind"]>[0], setWidget, subscribe, unsubscribe, refresh: () => refresh(),
    latest: () => setWidget.mock.calls.at(-1)?.[1] as string[] | undefined };
}

it("gap6 inspector skips reads without UI and ignores a late selection after disposal", async () => {
  const read = vi.fn(() => [{ title: "run", nodes: [{ id: "node", depth: 0, summary: "step", detail: ["detail"] }] }]);
  const setWidget = vi.fn();
  let resolveSelection!: (value: string | undefined) => void;
  const select = vi.fn(() => new Promise<string | undefined>(resolve => { resolveSelection = resolve; }));
  const ctx = { mode: "rpc", hasUI: true, ui: { setWidget, select } } as unknown as Parameters<typeof showWorkflowInspector>[0];
  await showWorkflowInspector({ ...ctx, hasUI: false }, read, () => true);
  expect(read).not.toHaveBeenCalled();
  const pending = showWorkflowInspector(ctx, read, () => true);
  expect(select).toHaveBeenCalledTimes(1);
  disposeWorkflowInspector();
  const callsAfterDispose = setWidget.mock.calls.length;
  resolveSelection("1. node");
  await pending;
  expect(setWidget).toHaveBeenCalledTimes(callsAfterDispose);
  expect(select).toHaveBeenCalledTimes(1);
});

describe("workflow UI binding", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("coalesces commits, keeps unverified time frozen and clears only after the last row exits", async () => {
    vi.useFakeTimers({ now });
    const h = host(), widget = new WorkflowWidget();
    let rows = [active(), active("beta", 5)];
    const read = vi.fn(() => rows);
    widget.bind(h.ctx, read, h.subscribe);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.latest()?.join(" ")).toContain("7/30");
    const initial = read.mock.calls.length;
    for (let i = 0; i < 20; i++) h.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(initial + 1);
    expect(h.setWidget).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(initial + 1);
    expect(h.latest()?.join(" ")).toMatch(/7\/30.*12\/60/);
    rows = [active("alpha", 8), { ...active("beta", 5), stopped: true }];
    h.refresh();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.latest()).toEqual([expect.stringContaining("8/30")]);
    rows = [];
    h.refresh();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.latest()).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    widget.dispose();
    expect(h.setWidget.mock.calls.filter(([, content]) => content === undefined)).toHaveLength(1);
    for (const [key, content, options] of h.setWidget.mock.calls) {
      expect(key).toBe("pi-forge-workflows");
      if (content !== undefined) {
        expect(options).toMatchObject({ placement: "aboveEditor" });
        expect(Array.isArray(content)).toBe(true);
        expect(content.join("")).not.toMatch(/\x1b|private/);
      }
    }
  });

  it("rejects stale callbacks across an empty session, restore and shutdown", async () => {
    vi.useFakeTimers({ now });
    const widget = new WorkflowWidget(), old = host(), empty = host("b"), restored = host();
    const stale = vi.fn(() => [active()]);
    widget.bind(old.ctx, stale, old.subscribe);
    await vi.advanceTimersByTimeAsync(500);
    old.refresh();
    widget.bind(empty.ctx, () => [], empty.subscribe);
    expect(old.unsubscribe).toHaveBeenCalledTimes(1);
    expect(old.latest()).toBeUndefined();
    stale.mockClear();
    old.refresh();
    await vi.advanceTimersByTimeAsync(500);
    expect(empty.latest()).toBeUndefined();
    widget.bind(restored.ctx, () => [active("alpha", 10)], restored.subscribe);
    await vi.advanceTimersByTimeAsync(500);
    old.refresh(); empty.refresh();
    await vi.advanceTimersByTimeAsync(500);
    expect(restored.latest()).toEqual([expect.stringContaining("10/30")]);
    expect(stale).not.toHaveBeenCalled();
    widget.dispose();
    restored.refresh();
    expect(restored.unsubscribe).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(restored.latest()).toBeUndefined();
  });

  it("renders repair facts on the same row in TUI and RPC without reviving predecessors", async () => {
    vi.useFakeTimers({ now });
    const rpc = host(), tui = host(), a = new WorkflowWidget(), b = new WorkflowWidget();
    const current = active("next"), previous = active("previous", 17);
    type Rows = Parameters<typeof project>[0];
    let rows: Rows = [current];
    const read = () => [...rows];
    a.bind(rpc.ctx, read, rpc.subscribe);
    b.bind(Object.assign(tui.ctx, { mode: "tui" }), read, tui.subscribe);
    const fg = vi.fn((_color: string, line: string) => line);
    const check = async (snapshot: Rows, pattern: RegExp) => {
      rows = snapshot;
      rpc.refresh(); tui.refresh();
      await vi.advanceTimersByTimeAsync(0);
      const factory = tui.setWidget.mock.calls.at(-1)?.[1];
      const component = factory({}, { fg });
      const rendered = component.render(180);
      expect(rendered).toEqual(rpc.latest());
      expect(rendered).toEqual([expect.stringMatching(pattern)]);
      expect(rendered[0]).toContain("7/30");
      expect(rendered[0]).not.toContain("17/30");
      expect(component.render(28).every((line: string) => visibleWidth(line) <= 28)).toBe(true);
    };
    await check([current], /Goal/);
    expect(rpc.latest()?.[0]).not.toMatch(/reused|复用|analyzing|分析/);
    await check([{ ...current, repair: { status: "analyzing" } }], /analyzing|分析/);
    await check([previous, { ...current, repair: { status: "continued", predecessor: "previous", reused: 3 } }], /continued.*reused 3|接续.*复用 3/);
    await check([{ ...current, repair: { status: "blocked", action: "approve" } }], /blocked.*approve|阻塞.*审批/);
    expect(fg).toHaveBeenCalled();
    rows = [previous, { ...current, repair: { status: "continued", predecessor: "previous" }, goal: { ...current.goal!, completed: true } }];
    rpc.refresh(); tui.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(rpc.latest()).toBeUndefined();
    expect(tui.latest()).toBeUndefined();
    expect(current).toEqual(active("next"));
    a.dispose(); b.dispose();
  });

  it("retries failed RPC withdrawal on the next usable binding, not from retired callbacks", async () => {
    const widget = new WorkflowWidget(), first = host(), second = host("empty");
    widget.bind(first.ctx, () => [active()], first.subscribe);
    first.setWidget.mockImplementationOnce(() => { throw Error("offline"); });
    widget.bind(second.ctx, () => [], second.subscribe);
    expect(second.setWidget).toHaveBeenCalledWith("pi-forge-workflows", undefined, { placement: "aboveEditor" });
    first.refresh(); second.refresh();
    await Promise.resolve();
    widget.dispose();
    expect(first.unsubscribe).toHaveBeenCalledTimes(1);
    expect(second.setWidget).toHaveBeenCalledTimes(1);
  });

  it("does not subscribe without a usable UI", () => {
    const h = host(), widget = new WorkflowWidget(), read = vi.fn(() => [active()]);
    for (const patch of [{ hasUI: false }, { ui: {} }, { mode: "print" }]) {
      widget.bind(Object.assign({}, h.ctx, patch), read, h.subscribe);
    }
    const getUi = vi.fn(() => { throw Error("no UI"); });
    widget.bind(Object.defineProperty({ ...h.ctx, hasUI: false }, "ui", { get: getUi }), read, h.subscribe);
    expect(getUi).not.toHaveBeenCalled();
    widget.dispose();
    expect(h.subscribe).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(h.setWidget).not.toHaveBeenCalled();
  });

  it("contains snapshot and UI errors without changing the authoritative state", async () => {
    vi.useFakeTimers({ now });
    const h = host(), widget = new WorkflowWidget(), row = active(), before = structuredClone(row);
    const fail = () => { throw Error("private-error"); };
    h.setWidget.mockImplementation(fail);
    widget.bind(h.ctx, () => [row], h.subscribe);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.setWidget).toHaveBeenCalled();
    widget.bind(h.ctx, fail, h.subscribe);
    h.refresh();
    await vi.advanceTimersByTimeAsync(500);
    widget.dispose();
    expect(row).toEqual(before);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it("notifies only on committed workflow changes and isolates readers from the writer", () => {
  const project = mkdtempSync(join(tmpdir(), "widget-ledger-"));
  const ledger = new ForgeLedger(join(project, "ledger.sqlite"));
  try {
    ledger.createRun({ runId: "run", project, parentSession: "s" });
    const generation = ledger.acquireControl("run", "owner");
    const read = () => ledger.workflowSnapshot("run", generation, "s");
    const committed: string[][] = [];
    const release = ledger.onWorkflowCommit(() => { throw Error("optional display failed"); });
    const unsubscribe = ledger.onWorkflowCommit(() => committed.push(read()));
    const initial = JSON.stringify(active());
    ledger.workflowBind("run", generation, "s", "alpha", initial);
    expect(() => ledger.workflowReplace("run", generation, "s", "alpha", "stale", initial)).toThrow(/stale/);
    expect(committed).toEqual([[initial]]);
    ledger.setSessionMode("run", generation, "plan");
    expect(committed).toEqual([[initial], [initial]]);
    unsubscribe(); release();
    const next = JSON.stringify(active("alpha", 8));
    ledger.workflowReplace("run", generation, "s", "alpha", initial, next);
    expect(committed).toHaveLength(2);
    expect(read()).toEqual([next]);
  } finally {
    ledger.close();
    rmSync(project, { recursive: true, force: true });
  }
});

it("keeps ledger facts across a broken document, wave settlement and dependency waits", () => {
  const s = group("crew");
  s.plan = "broken";
  s.swarm!.tasks[0]!.state = "reported";
  expect(text(s)).toMatch(/1 running.*1 failed.*1 reported · pending review/);
  s.swarm!.tasks.pop();
  for (const task of s.swarm!.tasks) task.state = "accepted";
  expect(text(s)).toContain("wave 2/2 · next undecided");
  s.swarm!.tasks[0]!.state = "ready";
  s.swarm!.tasks[0]!.dependencies = ["t1"];
  s.swarm!.tasks[1]!.state = "running";
  expect(text(s)).toContain("waiting for dependencies");
  s.swarm!.state = "closed";
  expect(text(s)).not.toContain("Crew");
});
