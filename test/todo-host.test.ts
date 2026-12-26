import { describe, expect, it, vi } from "vitest";
import { registerTodoFeature } from "../src/todo/host.js";
import { TODO_WIDGET_KEY } from "../src/todo/controller.js";

const forgeSource = {
  path: "C:/work/pi-forge/dist/index.js",
  source: "local",
  scope: "temporary" as const,
  origin: "top-level" as const,
  baseDir: "C:/work/pi-forge/dist",
};

function makePi(initial: { tools?: any[]; commands?: any[] } = {}) {
  const tools: any[] = [...(initial.tools ?? [])];
  const commands: any[] = [...(initial.commands ?? [])];
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const registeredTools: any[] = [];
  const registeredCommands: Array<{ name: string; options: any }> = [];
  const pi: any = {
    tools,
    commands,
    handlers,
    registeredTools,
    registeredCommands,
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerTool(tool: any) {
      registeredTools.push(tool);
      tools.push({ name: tool.name, exposure: tool.exposure, sourceInfo: tool.sourceInfo ?? forgeSource });
    },
    registerCommand(name: string, options: any) {
      registeredCommands.push({ name, options });
      commands.push({ name, source: "extension", sourceInfo: forgeSource });
    },
    getAllTools() {
      return tools;
    },
    getCommands() {
      return commands;
    },
  };
  return pi;
}

function makeCtx(sessionId = "s1", mode = "tui", branch: unknown[] = []) {
  const notify = vi.fn();
  const setWidget = vi.fn();
  const ctx: any = {
    mode,
    hasUI: true,
    cwd: "C:/work/project",
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: () => branch,
    },
    ui: { notify, setWidget, custom: vi.fn(), select: vi.fn(), editor: vi.fn() },
  };
  return { ctx, notify, setWidget };
}

function baseDeps(overrides: Record<string, unknown> = {}) {
  return {
    status: () => ({ state: "ready", epoch: 1, sessionId: "s1", ledgerOpen: true }),
    isReady: () => true,
    isCurrent: (epoch: number) => epoch === 1,
    getMode: () => ({ mode: "normal", epoch: 0 }),
    ...overrides,
  };
}

async function start(pi: any, ctx: any, event: any = {}) {
  for (const handler of pi.handlers.get("session_start") ?? []) {
    await handler(event, ctx);
  }
}

describe("registerTodoFeature ownership and registration", () => {
  it("registers the unique model-only sequential todo tool and /todos once after ownership precheck", async () => {
    const pi = makePi({ tools: [{ name: "read", sourceInfo: { path: "builtin:read", source: "builtin", scope: "user", origin: "top-level" } }], commands: [] });
    const controller = registerTodoFeature({ pi, ...baseDeps() });
    const { ctx, notify } = makeCtx();

    await start(pi, ctx);
    expect(pi.registeredTools).toHaveLength(1);
    const tool = pi.registeredTools[0];
    expect(tool.name).toBe("todo");
    expect(tool.exposure).toBe("model-only");
    expect(tool.executionMode).toBe("sequential");
    for (const action of ["create", "update", "get", "delete", "list", "clear"]) {
      expect(tool.description).toContain(action);
    }
    expect(tool.description).toMatch(/success returns the ordered snapshot and failure changes nothing/i);
    expect(tool.description).toMatch(/grants no permission and approves no plan/i);
    expect(tool.description).toMatch(/session or branch switch, list before updating/i);
    expect(tool.description.length).toBeLessThan(300);
    expect(tool.promptGuidelines).toHaveLength(3);
    expect(tool.promptGuidelines).toEqual(expect.arrayContaining([expect.stringContaining("simple")]));
    expect(pi.registeredCommands).toHaveLength(1);
    expect(pi.registeredCommands[0].name).toBe("todos");
    expect(pi.registeredCommands[0].options.description).toContain("read-only");
    expect(controller.getConflict()).toBeUndefined();
    expect(notify).not.toHaveBeenCalled();

    await start(pi, ctx);
    expect(pi.registeredTools).toHaveLength(1);
    expect(pi.registeredCommands).toHaveLength(1);
    expect(notify).not.toHaveBeenCalled();

    // The registered command handler reads-only through the controller.
    const rpc = makeCtx("s1", "rpc");
    await pi.registeredCommands[0].options.handler("", rpc.ctx);
    expect(rpc.notify).toHaveBeenCalledWith(expect.stringContaining("empty"), "info");
  });

  it("fails closed when another provider owns todo, /todos, both, or a suffixed command", async () => {
    const otherSource = { path: "C:/other/ext.js", source: "local", scope: "user", origin: "top-level" };
    const cases: Array<{ tools?: any[]; commands?: any[]; match: RegExp }> = [
      { tools: [{ name: "todo", exposure: "direct", sourceInfo: otherSource }], match: /todo tool \(local C:\/other\/ext\.js\)/ },
      { commands: [{ name: "todos", source: "extension", sourceInfo: otherSource }], match: /\/todos \(local C:\/other\/ext\.js\)/ },
      {
        tools: [{ name: "todo", sourceInfo: otherSource }],
        commands: [{ name: "todos", source: "extension", sourceInfo: otherSource }],
        match: /todo tool.*\/todos/,
      },
      { commands: [{ name: "todos:1", source: "extension", sourceInfo: otherSource }], match: /\/todos:1/ },
    ];
    for (const testCase of cases) {
      const pi = makePi(testCase);
      const controller = registerTodoFeature({ pi, ...baseDeps() });
      const { ctx, notify } = makeCtx();
      await start(pi, ctx);
      expect(pi.registeredTools).toHaveLength(0);
      expect(pi.registeredCommands).toHaveLength(0);
      expect(controller.getConflict()).toMatch(/choose a single provider/i);
      expect(controller.getConflict()).toMatch(testCase.match);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][1]).toBe("warning");
      expect(controller.executeTool({ action: "list" }, ctx).details).toMatchObject({
        error: { code: "conflict" },
      });
      // Repeated session_start does not spam the same warning or register.
      await start(pi, ctx);
      expect(notify).toHaveBeenCalledTimes(1);
    }
  });

  it("fails closed when registry checks are unavailable or throw", async () => {
    const missing = makePi();
    delete (missing as any).getAllTools;
    const c1 = registerTodoFeature({ pi: missing, ...baseDeps() });
    const ctx1 = makeCtx();
    await start(missing, ctx1.ctx);
    expect(missing.registeredTools).toHaveLength(0);
    expect(c1.getConflict()).toMatch(/could not be verified/i);

    const throws = makePi();
    throws.getAllTools = () => { throw new Error("registry locked"); };
    const c2 = registerTodoFeature({ pi: throws, ...baseDeps() });
    const ctx2 = makeCtx();
    await start(throws, ctx2.ctx);
    expect(throws.registeredTools).toHaveLength(0);
    expect(c2.getConflict()).toMatch(/registry locked/);
  });

  it("clears a pre-registration conflict after the other provider is removed and on next session_start", async () => {
    const otherSource = { path: "C:/other/ext.js", source: "local", scope: "user", origin: "top-level" };
    const pi = makePi({ tools: [{ name: "todo", sourceInfo: otherSource }] });
    const controller = registerTodoFeature({ pi, ...baseDeps() });
    const { ctx } = makeCtx();
    await start(pi, ctx);
    expect(controller.getConflict()).toBeTruthy();
    expect(pi.registeredTools).toHaveLength(0);

    pi.tools.length = 0;
    await start(pi, ctx);
    expect(controller.getConflict()).toBeUndefined();
    expect(pi.registeredTools).toHaveLength(1);
    expect(controller.executeTool({ action: "list" }, ctx).isError).toBe(false);
  });

  it("rejects missing/partial ownership metadata, non-model-only exposure, and mismatched tool/command sources", async () => {
    const badSources: any[] = [
      undefined,
      { path: "", source: "local", scope: "temporary", origin: "top-level" },
      { path: "x", source: "", scope: "temporary", origin: "top-level" },
      { path: "x", source: "local", scope: "global", origin: "top-level" },
      { path: "x", source: "local", scope: "temporary", origin: "bundled" },
    ];
    for (const sourceInfo of badSources) {
      const pi = makePi();
      pi.registerTool = (tool: any) => {
        pi.registeredTools.push(tool);
        pi.tools.push({ name: tool.name, exposure: tool.exposure, sourceInfo });
      };
      pi.registerCommand = (name: string, options: any) => {
        pi.registeredCommands.push({ name, options });
        pi.commands.push({ name, source: "extension", sourceInfo });
      };
      const controller = registerTodoFeature({ pi, ...baseDeps() });
      const { ctx } = makeCtx();
      await start(pi, ctx);
      expect(controller.getConflict()).toMatch(/ownership could not be verified/i);
      expect(controller.executeTool({ action: "list" }, ctx).details).toMatchObject({ error: { code: "conflict" } });
    }

    const exposed = makePi();
    exposed.registerTool = (tool: any) => {
      exposed.registeredTools.push(tool);
      exposed.tools.push({ name: tool.name, exposure: "direct", sourceInfo: forgeSource });
    };
    const cExposed = registerTodoFeature({ pi: exposed, ...baseDeps() });
    const exCtx = makeCtx();
    await start(exposed, exCtx.ctx);
    expect(cExposed.getConflict()).toMatch(/not model-only/i);

    const mismatched = makePi();
    mismatched.registerCommand = (name: string, options: any) => {
      mismatched.registeredCommands.push({ name, options });
      mismatched.commands.push({
        name,
        source: "extension",
        sourceInfo: { ...forgeSource, path: "C:/elsewhere/other.js" },
      });
    };
    const cMismatch = registerTodoFeature({ pi: mismatched, ...baseDeps() });
    const mismatchCtx = makeCtx();
    await start(mismatched, mismatchCtx.ctx);
    expect(cMismatch.getConflict()).toMatch(/do not share the same verified Forge source/i);
  });

  it("detects ownership changes, missing entries, and suffixed commands after registration", async () => {
    const pi = makePi();
    const controller = registerTodoFeature({ pi, ...baseDeps() });
    const { ctx, notify } = makeCtx();
    await start(pi, ctx);
    expect(controller.getConflict()).toBeUndefined();

    // Tool source changes after registration -> fail closed.
    pi.tools[0].sourceInfo = { ...forgeSource, path: "C:/hijack/other.js" };
    await start(pi, ctx);
    expect(controller.getConflict()).toMatch(/now belongs to/i);
    expect(controller.executeTool({ action: "list" }, ctx).isError).toBe(true);
    pi.tools[0].sourceInfo = forgeSource;
    await start(pi, ctx);
    expect(controller.getConflict()).toBeUndefined();
    expect(controller.executeTool({ action: "list" }, ctx).isError).toBe(false);

    // Command source changes after registration -> conflict.
    pi.commands[0].sourceInfo = { ...forgeSource, path: "C:/hijack/cmd.js" };
    await start(pi, ctx);
    expect(controller.getConflict()).toMatch(/\/todos now belongs to/i);
    pi.commands[0].sourceInfo = forgeSource;
    await start(pi, ctx);
    expect(controller.getConflict()).toBeUndefined();

    // A late suffixed command appears -> conflict even if bare name is Forge's.
    pi.commands.push({
      name: "todos:1",
      source: "extension",
      sourceInfo: { path: "C:/late/ext.js", source: "local", scope: "user", origin: "top-level" },
    });
    await start(pi, ctx);
    expect(controller.getConflict()).toMatch(/multiple \/todos commands/i);
    pi.commands.pop();
    await start(pi, ctx);
    expect(controller.getConflict()).toBeUndefined();

    // Tool removal -> conflict rather than silent success.
    const removed = pi.tools.shift();
    await start(pi, ctx);
    expect(controller.getConflict()).toMatch(/tool is missing/i);
    if (removed) pi.tools.push(removed);
    await start(pi, ctx);
    expect(controller.getConflict()).toBeUndefined();
    expect(notify.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("wires lifecycle events to the controller and withdraws only the todo widget on shutdown", async () => {
    const snapshotBranch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "todo",
          isError: false,
          details: {
            source: "pi-forge",
            version: 1,
            action: "create",
            params: { action: "create", subject: "A", status: "pending", priority: "medium" },
            nextId: 2,
            tasks: [{ id: 1, subject: "A", status: "pending", priority: "medium" }],
            todos: [{ id: 1, content: "A", status: "pending", priority: "medium" }],
          },
        },
      },
    ];
    const pi = makePi();
    const controller = registerTodoFeature({ pi, ...baseDeps() });
    const { ctx, setWidget } = makeCtx("s1", "rpc", snapshotBranch);
    await start(pi, ctx);
    expect(setWidget).toHaveBeenCalledWith(TODO_WIDGET_KEY, expect.any(Array), { placement: "aboveEditor" });

    // Simulate a turn that committed a todo result to the branch.
    const created = controller.executeTool({ action: "update", id: 1, status: "completed" }, ctx);
    expect(created.isError).toBe(false);
    snapshotBranch.push({
      type: "message",
      message: { role: "toolResult", toolName: "todo", isError: false, details: created.details },
    });
    for (const handler of pi.handlers.get("turn_end") ?? []) {
      await handler({ toolResults: [{ toolName: "todo", isError: false, details: created.details }] }, ctx);
    }
    expect(setWidget).toHaveBeenLastCalledWith(TODO_WIDGET_KEY, undefined);
    expect(setWidget.mock.calls.every(call => call[0] === TODO_WIDGET_KEY)).toBe(true);

    for (const handler of pi.handlers.get("session_shutdown") ?? []) {
      await handler({}, ctx);
    }
    expect(controller.getSnapshot()).toBeUndefined();
    expect(controller.getConflict()).toBeUndefined();
  });

  it("rebinds on session switch and reports diagnostics from the branch", async () => {
    const pi = makePi();
    const controller = registerTodoFeature({ pi, ...baseDeps() });
    const badBranch = [
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "todo",
          isError: true,
          details: { source: "pi-forge", version: 1, error: { code: "x", message: "bad" } },
        },
      },
    ];
    const a = makeCtx("s1", "rpc", badBranch);
    await start(pi, a.ctx);
    expect(a.notify).toHaveBeenCalledWith(expect.stringContaining("Forge todo history"), "warning");
    const b = makeCtx("s1", "rpc", []);
    await start(pi, b.ctx);
    expect(controller.getSnapshot()).toEqual({ tasks: [], nextId: 1 });
  });
});
