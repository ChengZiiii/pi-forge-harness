import { describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { projectWorkflowStatus, showWorkflowStatus, disposeWorkflowStatus } from "../src/ui/workflow-status.js";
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
