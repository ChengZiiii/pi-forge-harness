import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { writeWorkflowDelivery } from "../src/forge/workflows/markdown-delivery.js";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { saveProjectWorkflowFile, type ProjectFile } from "../src/forge/workflows/project-workflow-files.js";
import { disposeWorkflowProject, showWorkflowProject, WORKFLOW_PROJECT_WIDGET } from "../src/ui/workflow-project.js";
import type { registerWorkflows } from "../src/forge/workflows/index.js";

const dirs: string[] = [];
afterEach(() => { disposeWorkflowProject(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function project() { const root = mkdtempSync(join(tmpdir(), "workflow-project-ui-")); dirs.push(root); return root; }
function context(cwd: string, ui: Record<string, unknown>, mode = "rpc", trusted = true) {
  return { cwd, mode, hasUI: true, ui, isProjectTrusted: () => trusted, sessionManager: { getSessionId: () => "session-a" } } as unknown as ExtensionContext;
}
function registry(options: { worker?: boolean; definitions?: unknown[]; templates?: unknown[] } = {}) {
  const service = { listProject: vi.fn(() => ({ items: options.definitions ?? [] })) };
  const workflows = {
    getLaunchService: () => service,
    projectFileAction: vi.fn(() => options.templates ?? []),
    getDynamicHost: () => ({ isWorker: () => options.worker === true }),
  };
  return { workflows: workflows as unknown as ReturnType<typeof registerWorkflows>, service, api: workflows };
}
const definition = {
  definitionId: "crew-demo", revision: 4, updatedAt: 100,
  value: JSON.stringify({ protocolVersion: 1, basis: { kind: "file", project: "project", path: "brief.md" }, proposal: {
    kind: "direct", mode: "crew", objective: "Review sources", tasks: [{ id: "read", agent: "Explore", claims: [{ path: "src", mode: "read" }], acceptance: ["List findings"] }],
  } }),
  lastExecution: { session: "session-old", state: "unknown", updatedAt: 90 },
};

describe("workflow project browser", () => {
  it("shows evidence beside its Plan task without calling it acceptance", async () => {
    const root = project();
    const { workflows } = registry();
    (workflows as any).projectOriginals = () => ({ items: [{ path: ".pi/forge/plans/proof.md", status: "open", item: { v: 1, kind: "plan", id: "proof", revision: 1, title: "Plan proof", definition: {}, pending: [], notes: { marks: [{ id: "task-1", text: "Inspect", done: true, source: "manual", evidence: ["output: receipt 42"] }] } } }], issues: [] });
    const setWidget = vi.fn();
    let calls = 0;
    await showWorkflowProject(context(root, { setWidget, select: async (_title: string, options: string[]) => ++calls === 1 ? options.find(option => option.includes("Plan proof")) : undefined }), "plan", workflows, () => true);
    const lines = setWidget.mock.calls.flatMap(call => call[1] ?? []).join("\n");
    expect(lines).toContain("task-1");
    expect(lines).toContain("output: receipt 42");
    expect(lines).toContain("not verified");
  });

  it("shows a history failure alongside healthy project originals", async () => {
    const root = project();
    const { workflows } = registry();
    (workflows as any).projectOriginals = () => ({ items: [{ path: ".pi/forge/crews/good.md", status: "open", item: { v: 1, kind: "crew", id: "good", revision: 1, title: "Healthy original", definition: {}, pending: [] } }], issues: [{ error: "Execution history unavailable: ledger closed" }] });
    const setWidget = vi.fn();
    await showWorkflowProject(context(root, { setWidget, select: async () => undefined }), "crew", workflows, () => true);
    const lines = setWidget.mock.calls.flatMap(call => call[1] ?? []).join(" ");
    expect(lines).toContain("Healthy original");
    expect(lines).toContain("Execution history unavailable");
  });

  it("browses project definitions, missing rebind items, last record and report without writes or controls", async () => {
    const root = project();
    const item: ProjectFile = { v: 1, kind: "crew", id: "crew-file", revision: 2, title: "File mirror",
      definition: { objective: "Read-only source", tasks: [] }, pending: ["rebind source"] };
    const index = { get: vi.fn(() => undefined), put: vi.fn() };
    const saved = saveProjectWorkflowFile(root, item, index);
    const report = writeWorkflowDelivery({ project: root,
      state: { session: "session-a", object: "report-plan", generation: 0, revision: 0, mode: "solo", paused: false, stopped: false, consumed: [], plan: "report plan" },
      trigger: "handoff", writable: true, index });
    expect(report.status).toBe("written");
    const workflowFile = join(root, saved.path);
    const before = readFileSync(workflowFile, "utf8");
    const beforeStat = statSync(workflowFile).mtimeMs;

    const selected: string[] = [];
    const widget = vi.fn();
    const select = vi.fn(async (_title: string, options: string[]) => {
      selected.push(_title);
      if (selected.length === 1) return options.find(option => option.includes("crew-demo"));
      return selected.length === 2 ? options[0] : undefined;
    });
    const { workflows, service, api } = registry({ definitions: [definition] });
    await showWorkflowProject(context(root, { select, setWidget: widget }), "crew", workflows, () => true);

    expect(service.listProject).toHaveBeenCalledTimes(1);
    expect(service.listProject).toHaveBeenCalledWith(canonicalClaimPath(root), undefined, 100);
    expect(api.projectFileAction).not.toHaveBeenCalled();
    expect(widget).toHaveBeenCalledWith(WORKFLOW_PROJECT_WIDGET, expect.arrayContaining([
      expect.stringContaining("Project workflow library"), expect.stringContaining("crew-demo"),
    ]), { placement: "aboveEditor" });
    const detailText = widget.mock.calls.flatMap(call => (call[1] ?? []) as string[]).join("\n");
    expect(detailText).toContain(createHash("sha256").update(definition.lastExecution.session).digest("hex").slice(0, 10));
    expect(detailText).not.toContain(definition.lastExecution.session);
    expect(detailText).toContain("new execution decision");
    expect(detailText).toContain("explicit command or allowed ordinary chat");
    expect(detailText).toContain("Managed delivery report");
    expect(detailText).toContain("File mirror");
    expect(widget).toHaveBeenLastCalledWith(WORKFLOW_PROJECT_WIDGET, undefined, { placement: "aboveEditor" });
    expect(readFileSync(workflowFile, "utf8")).toBe(before);
    expect(statSync(workflowFile).mtimeMs).toBe(beforeStat);
    expect(index.put).toHaveBeenCalledTimes(2);
  });

  it("uses RPC select for templates and renders Dynamic project definitions by decoded title", async () => {
    const root = project();
    const body = { v: 1, name: "Project Check", program: { body: [] }, parameters: {} };
    const revision = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const template: ProjectFile = { v: 1, kind: "template", id: revision, revision, title: "Project Check",
      definition: body, pending: ["input: source"] };
    saveProjectWorkflowFile(root, template, { get: vi.fn(() => undefined), put: vi.fn() });
    const dynamic = { ...definition, definitionId: "dynamic-demo", value: JSON.stringify({ protocolVersion: 1, basis: { kind: "session", sessionId: "old" }, proposal: {
      kind: "composite", mode: "swarm", adapterId: "dynamic.fixture", objective: JSON.stringify({ objective: "Dynamic human title", programDigest: "hidden-digest", sourceDraft: { source: "private source" } }), tasks: [],
    } }) };
    let selectCount = 0;
    const select = vi.fn(async (_title: string, options: string[]) => ++selectCount === 1 ? options.find(option => option.includes("Project template")) ?? options[0] : undefined);
    const widget = vi.fn();
    const { workflows, api } = registry({ definitions: [dynamic], templates: [
      { scope: "project", name: "Project Check", revision },
      { scope: "personal", name: "Check", revision: "a".repeat(64) },
    ] });
    await showWorkflowProject(context(root, { select, setWidget: widget }), "dynamic", workflows, () => true);
    const lines = widget.mock.calls.flatMap(call => (call[1] ?? []) as string[]).join("\n");
    expect(select).toHaveBeenCalled();
    expect(lines).toContain("Personal template");
    expect(lines).toContain("Project template");
    expect(lines).toContain("input: source");
    expect(lines).toContain("Project workflow library · read only");
    expect(api.projectFileAction).toHaveBeenCalledWith("session-a", "templates");
    expect(lines).toContain("explicit workflow command or allowed ordinary chat");
    expect(lines).toContain("Project Check");
    expect(lines).toContain("input: source");
    const dynamicLines = widget.mock.calls.flatMap(call => (call[1] ?? []) as string[]).join("\n");
    expect(dynamicLines).toContain("Dynamic human title");
    expect(lines).not.toContain("hidden-digest");
    expect(lines).not.toContain("private source");
    expect(widget).toHaveBeenLastCalledWith(WORKFLOW_PROJECT_WIDGET, undefined, { placement: "aboveEditor" });
  });

  it("renders a custom TUI detail view with scrolling and releases only its own widget", async () => {
    const root = project();
    const { workflows } = registry({ definitions: [definition] });
    let rendered: string[] = [];
    let input: ((data: string) => void) | undefined;
    const tuiMock = { terminal: { rows: 12, columns: 60 }, requestRender: vi.fn() };
    const themeMock = { fg: (_color: string, text: string) => text };
    const custom = vi.fn(async (factory: (tui: typeof tuiMock, theme: typeof themeMock, keys: unknown, done: () => void) => any) => {
      const done = vi.fn();
      const component = factory(tuiMock, themeMock, {}, done);
      input = component.handleInput.bind(component);
      rendered = component.render(60);
      input?.("\r");
      rendered = component.render(60);
      input?.("\x1b[B");
      rendered = component.render(60);
      input?.("\x1b");
      expect(done).toHaveBeenCalledTimes(1);
    });
    const widget = vi.fn();
    await showWorkflowProject(context(root, { custom, setWidget: widget }, "tui"), "crew", workflows, () => true);
    expect(custom).toHaveBeenCalledTimes(1);
    expect(rendered.join("\n")).toContain("Revision");
    expect(rendered.every(line => line.length < 150)).toBe(true);
    expect(input).toBeTypeOf("function");
    expect(widget).not.toHaveBeenCalled();
  });

  it("keeps RPC browsing usable when the host has select but no widget frames", async () => {
    const root = project();
    let selectCount = 0;
    const select = vi.fn(async (_title: string, options: string[]) => ++selectCount === 1 ? options[0] : undefined);
    const notify = vi.fn();
    const { workflows } = registry({ definitions: [definition] });
    await showWorkflowProject(context(root, { select, notify }), "crew", workflows, () => true);
    expect(select).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls.map(([message]) => String(message)).join("\n")).toContain("Last record");
    expect(notify.mock.calls.map(([message]) => String(message)).join("\n")).toContain(createHash("sha256").update(definition.lastExecution.session).digest("hex").slice(0, 10));
    expect(notify.mock.calls.map(([message]) => String(message)).join("\n")).not.toContain(definition.lastExecution.session);
    expect(notify.mock.calls.map(([message]) => String(message)).join("\n")).not.toContain("\u001b[");
  });

  it("refuses workers and untrusted projects before reading any project source", async () => {
    const root = project();
    const worker = registry({ worker: true });
    const notifyWorker = vi.fn();
    await showWorkflowProject(context(root, { notify: notifyWorker }), "swarm", worker.workflows, () => true);
    expect(worker.service.listProject).not.toHaveBeenCalled();
    expect(worker.api.projectFileAction).not.toHaveBeenCalled();
    expect(notifyWorker).toHaveBeenCalledWith(expect.stringMatching(/trusted main|受信任主会话/), "warning");

    const untrusted = registry();
    const notifyUntrusted = vi.fn();
    await showWorkflowProject(context(root, { notify: notifyUntrusted }, "rpc", false), "crew", untrusted.workflows, () => true);
    expect(untrusted.service.listProject).not.toHaveBeenCalled();
    expect(untrusted.api.projectFileAction).not.toHaveBeenCalled();
    expect(notifyUntrusted).toHaveBeenCalledWith(expect.stringMatching(/Trusted project|可信项目/), "warning");
  });

  it("returns immediately when UI is missing and rejects stale selections after disposal", async () => {
    const root = project();
    const { workflows, service } = registry({ definitions: [definition] });
    await showWorkflowProject({ ...context(root, {}), hasUI: false } as ExtensionContext, "crew", workflows, () => true);
    expect(service.listProject).not.toHaveBeenCalled();

    let resolve!: (value: string | undefined) => void;
    const select = vi.fn(() => new Promise<string | undefined>(done => { resolve = done; }));
    const widget = vi.fn();
    const pending = showWorkflowProject(context(root, { select, setWidget: widget }), "crew", workflows, () => true);
    expect(select).toHaveBeenCalledTimes(1);
    disposeWorkflowProject();
    const calls = widget.mock.calls.length;
    resolve("late selection");
    await pending;
    expect(widget).toHaveBeenCalledTimes(calls);
    expect(service.listProject).toHaveBeenCalledTimes(1);
  });
});
