import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { registerWorkflowCommands } from "../src/forge/workflows/commands.js";
import { WorkflowLaunchService } from "../src/forge/workflows/launch-service.js";
import { fixture } from "./workflow-admission-fixture.js";

const ui = vi.hoisted(() => ({ status: vi.fn(), preview: vi.fn(), project: vi.fn(), scope: vi.fn(() => "execution scope") }));
const turns = vi.hoisted(() => ({ submit: vi.fn(), prepared: vi.fn(), requireCreation: vi.fn(), currentPreviousRef: vi.fn() }));
vi.mock("../src/current-trust.js", () => ({ currentTrust: () => true }));
vi.mock("../src/forge/workflows/entry-turn.js", () => ({ createEntryTurns: () => turns }));
vi.mock("../src/ui/workflow-status.js", () => ({ showWorkflowStatus: ui.status }));
vi.mock("../src/ui/workflow-project.js", () => ({ showWorkflowProject: ui.project }));
vi.mock("../src/ui/workflow-preview.js", () => ({ showWorkflowPreview: ui.preview, workflowScopeText: ui.scope,
  confirmWorkflowScope: (ctx: any, title: string, body: string) => ctx.ui.confirm(title, body) }));
afterEach(() => { vi.resetAllMocks(); vi.unstubAllEnvs(); });

function setup() {
  const f = fixture();
  vi.stubEnv("PI_CODING_AGENT_DIR", f.directory);
  const commands = new Map<string, any>(), tools = new Map<string, any>(), events = new Map<string, () => void>();
  const text = "Review files\nDo not execute";
  const ctx = { cwd: f.directory, hasUI: true, mode: "rpc", sessionManager: { getSessionId: () => f.session,
    buildContextEntries: () => [{ id: "u", type: "message", message: { role: "user", content: [{ type: "text", text }] } }] },
    ui: { notify: vi.fn(), confirm: vi.fn(async () => true), select: vi.fn(async (_: string, choices: string[]) => choices[0]) } };
  const service = new WorkflowLaunchService({ workflows: f.workflows, ledger: f.ledger, runId: () => f.runId,
    ownerGeneration: () => f.ownerGeneration, currentSession: () => f.session, projectForSession: () => f.directory,
    isTrustedContext: () => true, isRoleAvailable: () => true, roleDigest: role => `fixture:${role}`, createContext: () => ctx as never,
    verifyBasis: () => ({ valid: true, approved: false, digest: createHash("sha256").update(text).digest("hex") }) });
  f.workflows.configureLaunch(service);
  f.workflows.configureDynamic({ isWorker: () => false, candidate: () => "", adapter: (_, p) => ({
    stages: [{ objectId: "child", taskId: p.tasks[0].id, mode: "solo" }], initialTaskIds: [p.tasks[0].id], run: async () => {} }) });
  const handle = registerWorkflowCommands({ on: (event: string, fn: () => void) => events.set(event, fn),
    registerCommand: (name: string, cmd: any) => commands.set(name, cmd), registerTool: (tool: any) => tools.set(tool.name, tool) } as never, f.workflows);
  const command = (name: string, args = "") => commands.get(name).handler(args, ctx);
  const tool = (name: string, args: unknown) => tools.get(name).execute("id", args, undefined, undefined, ctx);
  const draft = (objective = "Review", objectId = "review") => JSON.stringify({ objectId, targetId: "target", objective, source: { kind: "session" },
    program: JSON.stringify({ v: 1, limits: { parallel: 1, steps: 2, attempts: 2, seconds: 60 },
      body: [{ id: "scan", op: "stage", group: "inspect", mode: "solo", args: {} }], final: ["verify"] }),
    bindings: JSON.stringify({ roles: ["fixture-reader"], modules: {}, inputs: {}, questions: {}, artifacts: {},
      groups: { inspect: { mode: "solo", inputs: {}, result: "job", tasks: { job: { role: "fixture-reader", description: objective,
        acceptance: ["receipt"], attempts: 1, dependencies: [], resources: [], output: "bool" } } } },
      checks: { verify: { entry: "scripts/check.mjs", args: [], cwd: ".", timeout: 10, artifacts: [] } } }) });
  const latest = () => service.preparedFor(f.session, "review")!;
  return { ...f, command, tool, ctx, latest, commands, draft, handle, service, events };
}

it.each(["crew", "swarm", "dynamic"])("routes %s without converting legacy errors or browsing into submissions", async kind => {
  const h = setup();
  expect(h.commands.get(kind).getArgumentCompletions("n")[0].value.trim()).toBe("new");
  await h.command(kind);
  await h.handle.showStatus(h.ctx as never, kind as never);
  expect(ui.status).toHaveBeenCalledTimes(2);
  expect(ui.status.mock.calls[0][1]).toBe(kind);
  await h.command(kind, "new");
  await h.command(kind, "{broken");
  await h.command(kind, kind === "dynamic" ? "prepare broken" : "begin object broken");
  expect(turns.submit).not.toHaveBeenCalled();
  for (const prefix of ["", "new "]) await h.command(kind, `${prefix}inspect  path\n/agent`);
  expect(turns.submit.mock.calls).toEqual([[h.ctx, kind, "inspect  path\n/agent"], [h.ctx, kind, "inspect  path\n/agent"]]);
  expect(h.workflows.snapshot(h.session)).toHaveLength(0);
});

it("binds edits to a live selected version, preserves retries and only saves validated programs", async () => {
  const h = setup();
  await h.command("dynamic", `prepare ${h.draft()}`);
  const first = h.latest();
  expect(turns.prepared).not.toHaveBeenCalled();
  await h.command("dynamic", "edit revise  this\nversion");
  expect(turns.submit).toHaveBeenCalledWith(h.ctx, "dynamic", "revise  this\nversion", first.ref, { objectId: "review", targetId: "target" });
  turns.currentPreviousRef.mockReturnValue(first.ref);
  await expect(h.tool("dynamic_prepare", { draft: h.draft("wrong", "other") })).rejects.toThrow(/selected/);
  expect(h.latest()).toEqual(first);
  await h.tool("dynamic_prepare", { draft: h.draft("changed") });
  const revised = h.latest();
  expect(turns.prepared).toHaveBeenCalledExactlyOnceWith(h.ctx, revised.ref);
  expect(revised.ref).not.toBe(first.ref);
  ui.status.mockImplementation(async (_, _kind, _workflows, actions) => {
    expect(h.handle.busy()).toBe(true);
    await expect(actions.preview(first.ref)).rejects.toThrow();
    await actions.preview(revised.ref);
    await actions.project();
  });
  ui.preview.mockImplementation(async (_, selected, actions) => {
    expect(selected.ref).toBe(revised.ref);
    expect(actions.previous).toEqual(first);
    await actions.saveTemplate("sample");
    await actions.modify();
    await actions.decide("defer");
  });
  await h.command("dynamic");
  expect(ui.project).toHaveBeenCalledOnce();
  expect(h.handle.busy()).toBe(false);
  expect(h.workflows.dynamicStore(h.session).templates()[0].name).toBe("sample");
  expect(turns.submit).toHaveBeenCalledTimes(1);
  expect(h.ledger.attemptsForRun(h.runId)).toHaveLength(0);
});

it("uses one source decision and one start decision, never a Swarm control for Dynamic", async () => {
  const h = setup();
  await h.tool("dynamic_prepare", { draft: h.draft() });
  const p = h.latest();
  ui.status.mockImplementation(async (_, _kind, _workflows, actions) => actions.preview(p.ref));
  ui.preview.mockImplementation(async (_, _proposal, actions) => {
    await actions.decide("approve-source");
    expect(h.ledger.attemptsForRun(h.runId)).toHaveLength(0);
    await actions.decide("start");
  });
  await h.command("dynamic");
  expect(h.ctx.ui.confirm).toHaveBeenCalledTimes(2);
  expect(h.ctx.ui.confirm.mock.calls[0][1]).toContain("│ Review files\n│ Do not execute");
  expect(h.ctx.ui.confirm.mock.calls[1][1]).toContain("execution scope");
  expect(h.ledger.attemptsForRun(h.runId)).toHaveLength(1);
  expect(h.workflows.getState(h.session, "review").goal).toBeUndefined();
  await h.command("dynamic", "edit wrong");
  await h.command("swarm", "pause review");
  expect(turns.submit).not.toHaveBeenCalled();
  expect(h.ctx.ui.confirm).toHaveBeenCalledTimes(2);
  expect(h.workflows.getState(h.session, "review").paused).toBe(false);
  ui.status.mockImplementation(async (_, _kind, _workflows, actions) => actions.control("pause-dispatch", "review"));
  await h.command("dynamic");
  expect(h.workflows.getState(h.session, "review").paused).toBe(true);
});

it("ignores late actions when the session shuts down while a confirmation is open", async () => {
  const h = setup();
  await h.tool("dynamic_prepare", { draft: h.draft() });
  const p = h.latest();
  h.ctx.ui.confirm.mockImplementation(async () => { h.events.get("session_shutdown")!(); return true; });
  ui.status.mockImplementation(async (_, _kind, _workflows, actions) => actions.preview(p.ref));
  ui.preview.mockImplementation(async (_, _proposal, actions) => {
    await actions.decide("approve-source");
    await actions.saveTemplate("late");
  });
  await h.command("dynamic");
  expect(h.ctx.ui.confirm).toHaveBeenCalledOnce();
  expect(() => h.service.requireApprovedSource(p.ref)).toThrow();
  expect(h.workflows.dynamicStore(h.session).templates()).toEqual([]);
});
