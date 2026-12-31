import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { projectWorkflowStatus, showWorkflowStatus, disposeWorkflowStatus } from "../src/ui/workflow-status.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import type { PreparedWorkflow } from "../src/forge/workflows/launch-control.js";
import type { WorkflowState } from "../src/forge/workflows/workflow-types.js";
import { visibleWidth } from "../src/ui/tui-shim.js";

const state = (object: string, patch: Partial<WorkflowState> = {}): WorkflowState => ({
  session: "s", object, generation: 1, mode: "crew", paused: false, stopped: false, consumed: [], ...patch,
});
const prep = (ref: string, objectId: string, rootId: string, adapterId?: string): PreparedWorkflow => ({
  ref, sessionId: "s", rootId, objectId, targetId: objectId, basis: { kind: "session", sessionId: "s", messageId: "m", summaryDigest: "d" },
  proposal: { kind: adapterId ? "composite" : "direct", mode: adapterId ? "swarm" : "crew", objective: adapterId ? JSON.stringify({ objective: `Readable ${ref}`, body: [] }) : `Readable ${ref}`,
    tasks: [{ id: "task", agent: "Reader", description: "Read", dependencies: [], claims: [], acceptance: [], }], seats: 2, supervision: "none", ...(adapterId ? { adapterId } : {}) },
  digest: ref, createdAt: 1, version: 1,
});

function context(mode: "rpc" | "tui", ui: Record<string, unknown>) {
  return { mode, hasUI: true, cwd: "C:/project", sessionManager: { getSessionId: () => "s" }, ui } as unknown as ExtensionContext;
}

describe("workflow status projection", () => {
  it("shows Crew wave and task receipts and Swarm dependencies in run details", () => {
    const tasks = [
      { id: "a", description: "first", dependencies: [], claims: [], acceptance: [], state: "reported" as const, attempts: [{ number: 1, callId: "call-a", status: "reported" as const, report: "receipt-a" }] },
      { id: "b", description: "second", dependencies: ["a"], claims: [], acceptance: [], state: "ready" as const, waitReason: "dependency a", attempts: [] },
    ];
    const ledger = { version: 1 as const, runId: "r", owner: "s", objective: "test", revision: 1, seats: 2, state: "active" as const, tasks, ownedChildren: [] };
    for (const kind of ["crew", "swarm"] as const) {
      const details = projectWorkflowStatus(kind, "s", [state("run", { mode: kind, rootId: "r", swarm: ledger, wave: { a: 1, b: 2 } })]).rows[0]!.details.join("\n");
      expect(details).toContain("receipt-a");
      expect(details).toContain("dependency a");
      expect(details).toContain("a");
      if (kind === "crew") expect(details).toMatch(/wave|波/i);
    }
  });
  it("filters Dynamic root and stages out of Crew/Swarm but keeps independent same-named objects", () => {
    const dynamic = state("dyn", { mode: "swarm", rootId: "root-d", proposalKind: "composite", composite: {
      record: prep("dyn-ref", "dyn", "root-d", "dynamic.adapter"), stages: [{ objectId: "stage-one", taskId: "task", mode: "crew" }], modeEpoch: 0, project: "C:/project",
    } });
    const stage = state("stage-one", { mode: "crew", rootId: "root-d", proposalKind: "direct" });
    const twin = state("same", { mode: "crew", rootId: "root-other" });
    const projection = projectWorkflowStatus("crew", "s", [dynamic, stage, twin, state("wrong-session", { session: "other" })]);
    expect(projection.rows.map(row => row.objectId)).toEqual(["same"]);
    expect(projectWorkflowStatus("dynamic", "s", [dynamic, stage]).rows.map(row => row.objectId)).toEqual(["dyn"]);
    const dispatched = state("dynamic-active", { mode: "swarm", rootId: "dynamic-run", executionAuthorization: { decisionId: "start", digest: "d", version: "v", session: "s" },
      composite: { record: prep("dynamic-active-ref", "dynamic-active", "dynamic-run", "dynamic.adapter"), stages: [], modeEpoch: 0, project: "C:/project" } });
    const host = { isWorker: () => false, candidate: () => "", progress: () => ({ accepted: 0, expanded: 1, artifacts: 0, stage: "solo:scan", waiting: "capacity" }) };
    const activeProjection = projectWorkflowStatus("dynamic", "s", [dispatched], [], undefined, host);
    expect(activeProjection.rows[0]?.summary).toContain("Running");
    expect(activeProjection.counts.running).toBe(1);
  });

  it("keeps not-started preparation separate, parses Dynamic objective and de-duplicates only exact object/run", () => {
    const running = state("same", { rootId: "root-one", mode: "crew", swarm: { state: "running", seats: 1, tasks: [
      { id: "t", description: "Current read", dependencies: [], claims: [], acceptance: [], state: "running", attempts: [] },
    ], ownedChildren: [] } });
    const preparations = [prep("same-started", "same", "root-one"), prep("same-name", "same", "root-two"), prep("dynamic-preview", "dyn", "root-d", "dynamic.adapter")];
    const crew = projectWorkflowStatus("crew", "s", [running], preparations);
    expect(crew.rows.map(row => row.rootId)).toEqual(["root-one", "root-two"]);
    expect(crew.rows[1]?.prepared).toBe(true);
    expect(crew.rows[1]?.details.join(" ")).toContain("Readable same-name");
    const dynamic = projectWorkflowStatus("dynamic", "s", [], preparations);
    expect(dynamic.rows).toHaveLength(1);
    expect(dynamic.rows[0]?.summary).toContain("Dynamic");
    expect(dynamic.rows[0]?.title).toBe("Readable dynamic-preview · dyn");
    expect(crew.rows[1]?.title).toBe("Readable same-name · same");
    expect(dynamic.rows[0]?.details.join(" ")).toContain("Readable dynamic-preview");
  });

  it("distinguishes cancellation from verified stop using the selected Dynamic checkpoint", () => {
    const stopped = state("scan", { mode: "swarm", stopped: true, rootId: "root", composite: {
      record: prep("p", "scan", "root", "dynamic.adapter"), stages: [], modeEpoch: 0, project: "C:/project",
    } });
    const inspect = (pending: (root: string) => boolean) => projectWorkflowStatus("dynamic", "s", [stopped], [], undefined, undefined, pending);
    const pending = vi.fn((root: string) => root === "root");
    const result = inspect(pending);
    expect(pending).toHaveBeenCalledExactlyOnceWith("root");
    expect(result.rows[0]?.summary).toContain("stop unverified");
    expect(result.rows[0]?.details.join(" ")).toContain("stop unverified");
    expect(result.counts).toMatchObject({ running: 0, waiting: 1 });
    expect(inspect(() => false).rows[0]?.summary).not.toContain("stop unverified");
    expect(inspect(() => { throw Error("checkpoint unavailable"); }).rows[0]?.summary).toContain("stop unverified");
  });

  it("counts unknown totals without fabricating percentage and states empty session explicitly", () => {
    const projection = projectWorkflowStatus("crew", "s", [state("run-a", { rootId: "root-a", mode: "crew", swarm: { state: "running", seats: 1,
      tasks: [{ id: "t", description: "Current task", dependencies: [], claims: [], acceptance: [], state: "running", attempts: [] }], ownedChildren: [] } })]);
    expect(projection.rows[0]?.summary).toContain("0 accepted / 1");
    const empty = projectWorkflowStatus("dynamic", "s", []);
    expect(empty.rows).toEqual([]);
    expect(empty.counts).toEqual({ running: 0, waiting: 0, history: 0 });
  });
});

describe("workflow status UI", () => {
  it("reports unavailable ledger history while keeping associated workers visible", async () => {
    const workflows = registerWorkflows({ on: vi.fn(), registerTool: vi.fn(), registerCommand: vi.fn() } as never, { viewAvailability: () => false });
    const setWidget = vi.fn();
    const ctx = context("rpc", { setWidget, select: async () => undefined });
    await showWorkflowStatus(ctx, "crew", workflows, { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn(),
      workers: () => [{ id: "actual-worker", description: "work", status: "running", cooperation: { sessionId: "s", workId: "w", method: "crew" } } as never] });
    const frame = setWidget.mock.calls[0][1].join(" ");
    expect(frame).toContain("Workflow history unavailable");
    expect(frame).toContain("actual-worker");
    expect(frame).not.toContain("No active runs");
  });
  it("shows only same-session associated workers without guessing acceptance", async () => {
    const workers = [
      { id: "mine", description: "review", status: "running", cooperation: { sessionId: "s", workId: "work", method: "crew" } },
      { id: "other", description: "private", status: "running", cooperation: { sessionId: "other", workId: "work", method: "crew" } },
      { id: "unrelated", description: "unrelated", status: "running" },
    ];
    const frames: string[] = [];
    const ctx = context("rpc", { setWidget: (_key: string, lines?: string[]) => frames.push(...(lines ?? [])), select: async () => undefined });
    await showWorkflowStatus(ctx, "crew", { snapshot: () => [], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never,
      { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn(), workers: () => workers as never });
    expect(frames.join(" ")).toContain("mine");
    expect(frames.join(" ")).toContain("total unknown");
    expect(frames.join(" ")).not.toContain("private");
    expect(frames.join(" ")).not.toContain("unrelated");
  });

  it("shows available worker role, elapsed time and outcome in details", async () => {
    const select = vi.fn(async (_title: string, _options: string[]): Promise<string | undefined> => undefined);
    select.mockImplementationOnce(async (_, options) => options[0]);
    const ctx = context("rpc", { setWidget: vi.fn(), select });
    await showWorkflowStatus(ctx, "crew", { snapshot: () => [], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never,
      { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn(),
        workers: () => [{ id: "done", type: "Reviewer", description: "review", status: "completed", startedAt: 1000, completedAt: 3500, outcome: "executed", cooperation: { sessionId: "s", workId: "work", method: "crew" } } as never] });
    expect(select.mock.calls[1]![0]).toContain("Reviewer");
    expect(select.mock.calls[1]![0]).toContain("2.5");
    expect(select.mock.calls[1]![0]).toContain("executed");
  });

  it("distinguishes a requested stop from a released live seat without treating abort time as completion", async () => {
    const frames: string[] = [];
    const titles: string[] = [];
    let held = true, opening = true;
    const ctx = context("rpc", { setWidget: (_key: string, lines?: string[]) => frames.push(...(lines ?? [])), select: async (title: string, options: string[]) => {
      titles.push(title);
      if (title.startsWith("Workflow details")) return undefined;
      if (opening) { opening = false; return options[0]; }
      return undefined;
    } });
    const worker = { id: "stopping", type: "Reviewer", description: "review", status: "stopped", startedAt: 1000, completedAt: 3500, cooperation: { sessionId: "s", workId: "work", method: "crew" } } as never;
    const workflows = { snapshot: () => [], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never;
    const actions = { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn(), workers: () => [worker], workerSeatHeld: () => held };
    await showWorkflowStatus(ctx, "crew", workflows, actions);
    expect(frames.join(" ")).toMatch(/stop requested.*seat.*held/i);
    expect(titles[1]).not.toContain("2.5");
    held = false; opening = true; frames.length = 0;
    await showWorkflowStatus(ctx, "crew", workflows, actions);
    expect(frames.join(" ")).toMatch(/stop requested.*seat.*released/i);
  });

  it("does not offer stop for a worker known only from history", async () => {
    const select = vi.fn(async (_title: string, _options: string[]): Promise<string | undefined> => undefined);
    select.mockImplementationOnce(async (_, options) => options[0]);
    const ctx = context("rpc", { setWidget: vi.fn(), select });
    await showWorkflowStatus(ctx, "crew", { snapshot: () => [], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never,
      { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn(), stopWorker: vi.fn(),
        workers: () => [{ id: "lost", description: "review", status: "unknown", lastKnown: "running", cooperation: { sessionId: "s", workId: "work", method: "crew" } }] });
    expect(select.mock.calls[1]![0]).toContain("last known: running");
    expect(select.mock.calls[1]![1]).toEqual(["Back"]);
  });

  it("reads the initial RPC view once without requiring execution ownership", async () => {
    const snapshot = vi.fn(() => []);
    const trustedCheckRoot = vi.fn(() => { throw Error("current owner required"); });
    const setWidget = vi.fn();
    const ctx = context("rpc", { setWidget, select: async () => undefined });
    await showWorkflowStatus(ctx, "plan", { snapshot, trustedCheckRoot, getLaunchService: () => undefined, getDynamicHost: () => undefined } as never,
      { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn() });
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(trustedCheckRoot).not.toHaveBeenCalled();
    expect(setWidget.mock.calls[0][1].join(" ")).toContain("No active runs");
  });

  it("shows valid rows and marks an incomplete snapshot", async () => {
    const setWidget = vi.fn();
    const ctx = context("rpc", { setWidget, select: async () => undefined });
    await showWorkflowStatus(ctx, "crew", { snapshotView: () => ({ states: [state("valid")], errors: ["bad row"] }), getLaunchService: () => undefined, getDynamicHost: () => undefined } as never,
      { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn() });
    const frame = setWidget.mock.calls[0][1].join(" ");
    expect(frame).toContain("valid");
    expect(frame).toContain("data incomplete");
  });

  it("keeps workflow history visible when worker facts are unavailable", async () => {
    const setWidget = vi.fn();
    const ctx = context("rpc", { setWidget, select: async () => undefined });
    await showWorkflowStatus(ctx, "crew", { snapshot: () => [state("intact")], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never,
      { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn(), workers: () => { throw Error("worker history unavailable"); } });
    const frame = setWidget.mock.calls[0][1].join(" ");
    expect(frame).toContain("intact");
    expect(frame).toMatch(/worker.*unavailable/i);
  });

  it("keeps worker facts visible when reading workflow history throws", async () => {
    const setWidget = vi.fn();
    const ctx = context("rpc", { setWidget, select: async () => undefined });
    await showWorkflowStatus(ctx, "crew", { snapshot: () => { throw Error("history unavailable"); }, getLaunchService: () => undefined, getDynamicHost: () => undefined } as never,
      { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn(), workers: () => [{ id: "survivor", description: "review", status: "running", cooperation: { sessionId: "s", workId: "w", method: "crew" } } as never] });
    const frame = setWidget.mock.calls[0][1].join(" ");
    expect(frame).toContain("survivor");
    expect(frame).toMatch(/unavailable|incomplete/i);
  });

  it("shows an initial read failure rather than an empty view", async () => {
    const setWidget = vi.fn();
    const ctx = context("rpc", { setWidget, select: async () => undefined });
    await showWorkflowStatus(ctx, "plan", { snapshot: () => { throw Error("broken"); }, getLaunchService: () => undefined, getDynamicHost: () => undefined } as never,
      { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn() });
    expect(setWidget.mock.calls[0][1].join(" ")).toContain("Refresh failed");
    expect(setWidget.mock.calls[0][1].join(" ")).not.toContain("No active runs");
  });
  it("preserves full same-prefix Chinese RPC titles and IDs without terminal controls", async () => {
    const prefix = "非常长的工作流目标".repeat(10);
    const rows = ["alpha", "beta"].map(id => state(id, { rootId:id, swarm: { objective:prefix+id, state:"active", seats:1, tasks:[], ownedChildren:[] } as any }));
    const calls:string[] = [];
    const ctx = context("rpc", {setWidget: (_key:string,lines?:string[]) => calls.push(...(lines??[])),
      select: async (title:string, options:string[]) => {
        calls.push(title, ...options);
        return title.includes("Workflow details") ? undefined : calls.some(line=>line.includes("Workflow details")) ? undefined : options[0];
      }});
    await showWorkflowStatus(ctx,"crew",{snapshot:()=>rows,getLaunchService:()=>undefined,getDynamicHost:()=>undefined} as never,
      {alive:()=>true,preview:vi.fn(),control:vi.fn(),project:vi.fn()});
    expect(calls.join(" ")).not.toContain("\x1b");
    for(const id of ["alpha","beta"]) expect(calls.join(" ")).toContain(prefix+id+" · "+id);
    expect(calls.some(line => line.includes("Workflow details"))).toBe(true);
  });
  it("uses RPC selection, confirms through the supplied action, and controls the selected object id", async () => {
    const calls: string[] = [];
    let selectedControl = false;
    const select = vi.fn(async (title: string, options: string[]) => {
      if (title.includes("Run control")) return options.find(option => option.includes("Cancel"));
      if (title.includes("Workflow details")) return options.find(option => option.includes("Run control"));
      if (!selectedControl) { selectedControl = true; return options.find(option => option.includes("alpha")); }
      return options.find(option => option.includes("Close status"));
    });
    const ctx = context("rpc", { setWidget: vi.fn(), select, confirm: vi.fn(async () => true), notify: vi.fn() });
    const workflows = { snapshot: () => [state("alpha", { mode: "crew", rootId: "root-a", swarm: { state: "running", seats: 1,
      tasks: [{ id: "t", description: "Current", dependencies: [], claims: [], acceptance: [], state: "running", attempts: [] }], ownedChildren: [] } })], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never;
    await showWorkflowStatus(ctx, "crew", workflows, {
      alive: () => true, preview: async ref => calls.push(`preview:${ref}`),
      control: async (action, objectId) => calls.push(`${action}:${objectId}`), project: async () => calls.push("project"),
    });
    expect(calls).toEqual(["cancel:alpha"]);
    expect((ctx.ui.confirm as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("renders two same-name runs on 48 columns without hiding progress; full ids stay in details", async () => {
    const title = "中文检查".repeat(50);
    const runs = ["alpha", "beta"].map(id => state(id, { mode: "swarm", rootId: `root-${id}`, composite: {
      record: prep(title, id, `root-${id}`, "dynamic.adapter"), stages: [], modeEpoch: 0, project: "C:/project",
    } }));
    const frames: string[][] = [];
    const ctx = context("tui", { custom: async (factory: Function) => {
      const browser = factory({ terminal: { rows: 24 }, requestRender: vi.fn() }, { fg: (_color: string, text: string) => text }, {}, vi.fn());
      frames.push(browser.render(48));
      browser.handleInput("\x1b[B");
      browser.handleInput("\r");
      frames.push(browser.render(48));
      return { type: "close" };
    } });
    const workflows = { snapshot: () => runs, getLaunchService: () => undefined, getDynamicHost: () => ({ progress: () => ({ accepted: 1, expanded: 2, artifacts: 0 }) }) } as never;
    await showWorkflowStatus(ctx, "dynamic", workflows, { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn() });
    const list = frames[0].join(" ").replace(/\s+/g, " ");
    for (const term of ["Readable", "中文检查", "alpha", "beta", "Running", "1 accepted / 2 expanded", "Esc"]) expect(list).toContain(term);
    expect(list).not.toContain("root-");
    expect(frames.flat().every(line => visibleWidth(line) <= 48)).toBe(true);
    expect(frames[1].join(" ")).toContain("root-beta");
  });

  it("delivers RPC details without widgets and refuses stale control after same-object replacement", async () => {
    let rootId = "original", opened = false;
    const control = vi.fn(), titles: string[] = [];
    const ctx = context("rpc", { notify: vi.fn(), select: async (title: string, options: string[]) => {
      titles.push(title);
      if (title.startsWith("Workflow details")) return options.find(x => x.includes("Run control"));
      if (title === "Run control") { rootId = "replacement"; return options.find(x => x.includes("Cancel")); }
      if (opened) return undefined;
      opened = true;
      return options[0];
    } });
    const workflows = { snapshot: () => [state("same", { rootId })], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never;
    await showWorkflowStatus(ctx, "crew", workflows, { alive: () => true, preview: vi.fn(), control, project: vi.fn() });
    expect(titles[1]).toContain("Run: original");
    expect(titles[1]).toContain("Status:");
    expect(rootId).toBe("replacement");
    expect(control).not.toHaveBeenCalled();
  });

  it("does not open plan progress after the session changes during selection", async () => {
    let session = "s", opened = false, details = false;
    const planProgress = vi.fn();
    const ctx = context("rpc", { setWidget: vi.fn(), notify: vi.fn(), select: async (title: string, options: string[]) => {
      if (title.startsWith("Workflow details")) { details = true; session = "other"; return options.find(x => x.includes("Edit Plan progress")); }
      if (!opened) { opened = true; return options[0]; }
      return undefined;
    } });
    (ctx.sessionManager as any).getSessionId = () => session;
    const workflows = { snapshot: () => [state("plan", { mode: "plan", plan: "# Plan\n\n- [ ] Task" })], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never;
    await showWorkflowStatus(ctx, "plan", workflows, { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn(), planProgress });
    expect(details).toBe(true);
    expect(planProgress).not.toHaveBeenCalled();
  });

  it("closes cleanly when there is no UI and never starts project or workflow actions", async () => {
    const control = vi.fn();
    const ctx = { ...context("print", {}), hasUI: false } as unknown as ExtensionContext;
    await showWorkflowStatus(ctx, "swarm", {} as never, { alive: () => true, preview: async () => {}, control, project: async () => {} });
    expect(control).not.toHaveBeenCalled();
  });

  it("exits without stacking when reopened and clears the status widget", async () => {
    let finish: ((value: string | undefined) => void) | undefined;
    const setWidget = vi.fn();
    const ctx = context("rpc", { setWidget, select: () => new Promise<string | undefined>(resolve => { finish = resolve; }), notify: vi.fn() });
    const workflows = { snapshot: () => [], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never;
    const pending = showWorkflowStatus(ctx, "dynamic", workflows, { alive: () => true, preview: async () => {}, control: async () => {}, project: async () => {} });
    await Promise.resolve();
    disposeWorkflowStatus();
    finish?.(undefined);
    await pending;
    expect(setWidget).toHaveBeenCalledWith("pi-forge-workflow-status", undefined, { placement: "aboveEditor" });
  });
});

it("keeps the run alive across rendering failure and refuses stale same-root controls", async () => {
  const current = state("same", { rootId: "root", revision: 4, workRecord: { stopPoint: "stop here", tentative: ["later"] },
    mappedPlans: [{ kind: "plan", objectId: "source", revision: 2, digest: "0123456789abcdef", links: [] }] });
  const workflows = { snapshot: () => [structuredClone(current)], getLaunchService: () => undefined, getDynamicHost: () => undefined } as never;
  const actions = { alive: () => true, preview: vi.fn(), control: vi.fn(), project: vi.fn() };
  const broken = () => { throw Error("renderer failed"); };
  const initial = structuredClone(current);
  await showWorkflowStatus(context("tui", { custom: broken, setWidget: broken, select: broken }), "crew", workflows, actions);
  expect(current).toEqual(initial);
  let opened = false;
  const titles: string[] = [];
  const select = async (title: string, options: string[]) => {
    titles.push(title);
    if (title.startsWith("Workflow details")) return options.find(x => x.includes("Run control"));
    if (title === "Run control") { current.generation++; return options.find(x => x.includes("Cancel")); }
    if (opened) return undefined;
    opened = true;
    return options[0];
  };
  const ctx = context("rpc", { setWidget: broken, select, notify: vi.fn() });
  await showWorkflowStatus(ctx, "crew", workflows, actions);
  for (const text of ["stop here", "later", "Plan source", "4 / 1"]) expect(titles[1]).toContain(text);
  expect(actions.control).not.toHaveBeenCalled();
  opened = false; titles.length = 0;
  await showWorkflowStatus(ctx, "crew", workflows, actions);
  expect(titles[1]).toContain("4 / 2");
  expect(actions.control).not.toHaveBeenCalled();
});

it("shows execution receipts without relying on a valid Plan or a live parent", () => {
  const run = state("ledger", { mode: "crew", plan: "broken", swarm: { state: "active", version: 1, revision: 1,
    seats: 3, runId: "r", owner: "s", objective: "audit", ownedChildren: [],
    tasks: (["running", "failed", "reported"] as const).map(status => ({ id: status, description: status,
      dependencies: [], claims: [], acceptance: [], attempts: [], state: status })) } });
  const row = projectWorkflowStatus("crew", "s", [run]).rows[0]!;
  expect(row.summary).toMatch(/document unverified.*1 in flight.*1 reported · pending review.*1 failed/);
  expect(row.details.join(" ")).not.toMatch(/already read|execution closed/i);
});

it("labels session Plan counts separately from project file edits", async () => {
  const { renderPlan } = await import("../src/forge/workflows/plan-file.js");
  const plan = renderPlan({ goal: "Review", context: "test", approach: "read", tasks: ["one", "two"], risks: "none", acceptance: ["ok"] }, "2026-01-01");
  const source = state("pweb", { mode: "solo", plan });
  const row = projectWorkflowStatus("plan", "s", [source]).rows[0]!;
  expect(row.summary).toMatch(/session snapshot.*0\/2/);
  expect(row.details.join("\n")).toContain("current project file");
  expect(source.executionAuthorization).toBeUndefined();
});
