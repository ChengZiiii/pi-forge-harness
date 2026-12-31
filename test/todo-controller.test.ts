import { describe, expect, it, vi } from "vitest";
import {
  applyTodoAction,
  createEmptyTodoSnapshot,
  encodeTodoDetails,
  type TodoSnapshot,
} from "../src/todo/index.js";
import {
  TODO_WIDGET_KEY,
  TODO_WIDGET_PLACEMENT,
  TodoController,
  type TodoRuntimeView,
} from "../src/todo/controller.js";
import { visibleWidth } from "../src/ui/tui-shim.js";

function toolMessage(outcome: { isError: boolean; details: unknown }, toolName = "todo") {
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolName,
      isError: outcome.isError,
      details: outcome.details,
    },
  };
}

function branchEntry(details: unknown, extra: Record<string, unknown> = {}) {
  return {
    type: "message",
    message: { role: "toolResult", toolName: "todo", isError: false, details, ...extra },
  };
}

function makeHarness(initialBranch: unknown[] = [], options: { mode?: string; sessionId?: string } = {}) {
  const runtime: { view: TodoRuntimeView; ready: boolean; current: boolean; mode: string; modeThrows?: boolean } = {
    view: { state: "ready", epoch: 1, sessionId: options.sessionId ?? "s1", ledgerOpen: true },
    ready: true,
    current: true,
    mode: "normal",
  };
  const branch = [...initialBranch];
  const deps = {
    status: () => runtime.view,
    isReady: () => runtime.ready,
    isCurrent: (epoch: number) => runtime.current && runtime.view.epoch === epoch,
    getMode: (_sessionId: string) => {
      if (runtime.modeThrows) throw new Error("corrupt record");
      return { mode: runtime.mode, epoch: 0 };
    },
  };
  const controller = new TodoController(deps);
  const makeCtx = (overrides: { mode?: string; sessionId?: string; hasUI?: boolean; customImpl?: any } = {}) => {
    const setWidget = vi.fn();
    const notify = vi.fn();
    const custom = vi.fn(overrides.customImpl ?? (async () => undefined));
    const ctx: any = {
      mode: overrides.mode ?? options.mode ?? "tui",
      hasUI: overrides.hasUI ?? true,
      sessionManager: {
        getSessionId: () => overrides.sessionId ?? runtime.view.sessionId,
        getBranch: () => branch,
      },
      ui: { setWidget, notify, custom },
    };
    return { ctx, setWidget, notify, custom };
  };
  const commit = (outcome: { isError: boolean; details: unknown }) => {
    branch.push(toolMessage(outcome));
  };
  return { controller, runtime, branch, deps, makeCtx, commit };
}

const status = (outcome: { isError: boolean }) => (outcome.isError ? "error" : "ok");

describe("TodoController tool execution", () => {
  it("recovers from the selected leaf without scanning older ancestors", () => {
    const h = makeHarness();
    const { ctx } = h.makeCtx();
    const initial = applyTodoAction(createEmptyTodoSnapshot(), { action: "create", subject: "recent" });
    if (!initial.ok) throw Error("fixture action failed");
    const details = encodeTodoDetails({ action: "create", subject: "recent" }, initial.snapshot);
    const todo = { ...branchEntry(details), id: "todo", parentId: "old" };
    const leaf = { id: "leaf", parentId: "todo", type: "message", message: { role: "user", content: [] } };
    const getEntry = vi.fn((id: string) => id === "todo" ? todo : undefined);
    Object.assign(ctx.sessionManager, { getLeafEntry: () => leaf, getEntry, getBranch: vi.fn(() => { throw Error("full scan"); }) });
    h.controller.bindSession(ctx);
    expect(h.controller.getSnapshot()?.tasks[0]?.subject).toBe("recent");
    expect(getEntry.mock.calls.map(call => call[0])).toEqual(["todo"]);
  });
  it("applies all six actions, returns full details, and recovers state from the branch", () => {
    const h = makeHarness();
    const { ctx } = h.makeCtx();
    h.controller.bindSession(ctx);

    const run = (params: Record<string, unknown>) => {
      const outcome = h.controller.executeTool(params, ctx);
      expect(outcome.isError).toBe(false);
      h.commit(outcome);
      return outcome;
    };

    const c1 = run({ action: "create", subject: "Alpha" });
    expect((c1.details as any).action).toBe("create");
    expect((c1.details as any).tasks).toEqual([
      { id: 1, subject: "Alpha", status: "pending", priority: "medium" },
    ]);
    expect((c1.details as any).nextId).toBe(2);
    expect((c1.details as any).todos).toEqual([
      { id: 1, content: "Alpha", status: "pending", priority: "medium" },
    ]);
    expect(c1.text).toContain("Created task #1");

    const c2 = run({ action: "create", subject: "Beta", priority: "low" });
    expect((c2.details as any).tasks.map((task: any) => task.id)).toEqual([1, 2]);
    const got = run({ action: "get", id: 2 });
    expect(got.text).toContain("Beta");
    expect((got.details as any).tasks).toHaveLength(2);
    const listed = run({ action: "list" });
    expect((listed.details as any).params).toEqual({ action: "list" });
    expect((listed.details as any).tasks).toHaveLength(2);
    const updated = run({ action: "update", id: 1, status: "in_progress", activeForm: "Doing Alpha", priority: "high" });
    expect((updated.details as any).tasks[0]).toEqual({
      id: 1,
      subject: "Alpha",
      status: "in_progress",
      priority: "high",
      activeForm: "Doing Alpha",
    });
    const deleted = run({ action: "delete", id: 2 });
    expect((deleted.details as any).tasks.map((task: any) => task.id)).toEqual([1]);
    const cleared = run({ action: "clear" });
    expect((cleared.details as any)).toMatchObject({ tasks: [], todos: [], nextId: 3 });

    // Rebind recovers the latest committed branch snapshot (empty, nextId 3).
    const reloaded = new TodoController(h.deps);
    reloaded.bindSession(ctx);
    const next = reloaded.executeTool({ action: "create", subject: "Gamma" }, ctx);
    expect(next.isError).toBe(false);
    expect((next.details as any).tasks[0].id).toBe(3);
  });

  it("rejects invalid actions and conflicts without consuming ids or partially writing", () => {
    const h = makeHarness();
    const { ctx } = h.makeCtx();
    h.controller.bindSession(ctx);
    const first = h.controller.executeTool({ action: "create", subject: "A", status: "in_progress" }, ctx);
    expect(first.isError).toBe(false);
    h.commit(first);
    const conflict = h.controller.executeTool({ action: "create", subject: "B", status: "in_progress" }, ctx);
    expect(conflict.isError).toBe(true);
    expect((conflict.details as any).error.code).toBe("in_progress_conflict");
    expect(conflict.text).toContain("#1");
    const bad = h.controller.executeTool({ action: "update", id: 1 }, ctx);
    expect(bad.isError).toBe(true);
    expect(status(bad)).toBe("error");
    expect((bad.details as any).source).toBe("pi-forge");
    expect((bad.details as any).version).toBe(1);
    expect((bad.details as any).error.code).toBe("empty_update");
    // No writes from failures; next valid create still gets id 2.
    const second = h.controller.executeTool({ action: "create", subject: "B" }, ctx);
    expect(second.isError).toBe(false);
    expect((second.details as any).tasks.map((t: any) => t.id)).toEqual([1, 2]);
  });

  it("fails stale bound epoch, unready runtime, wrong session, plan mode, corrupt mode, and aborted calls", () => {
    const h = makeHarness();
    const { ctx } = h.makeCtx();
    h.controller.bindSession(ctx);
    h.runtime.view.epoch = 2;
    const stale = h.controller.executeTool({ action: "list" }, ctx);
    expect(stale.isError).toBe(true);
    expect((stale.details as any).error.code).toBe("stale");
    h.runtime.view.epoch = 1;
    h.runtime.ready = false;
    const unready = h.controller.executeTool({ action: "list" }, ctx);
    expect(unready.isError).toBe(true);
    expect((unready.details as any).error.code).toBe("not_ready");
    h.runtime.ready = true;
    h.runtime.current = false;
    const fenced = h.controller.executeTool({ action: "list" }, ctx);
    expect((fenced.details as any).error.code).toBe("stale");
    h.runtime.current = true;
    const wrong = h.controller.executeTool({ action: "list" }, h.makeCtx({ sessionId: "s2" }).ctx);
    expect((wrong.details as any).error.code).toBe("not_ready");
    h.runtime.mode = "plan";
    for (const action of ["list", "get"]) {
      const blocked = h.controller.executeTool(action === "get" ? { action, id: 1 } : { action }, ctx);
      expect(blocked.isError).toBe(true);
      expect((blocked.details as any).error.code).toBe("plan_mode");
    }
    h.runtime.mode = "corrupt";
    expect((h.controller.executeTool({ action: "list" }, ctx).details as any).error.code).toBe("corrupt_mode");
    h.runtime.mode = "normal";
    h.runtime.modeThrows = true;
    expect((h.controller.executeTool({ action: "list" }, ctx).details as any).error.code).toBe("corrupt_mode");
    h.runtime.modeThrows = false;
    const aborted = new AbortController();
    aborted.abort();
    const cancelled = h.controller.executeTool({ action: "create", subject: "X" }, ctx, aborted.signal);
    expect(cancelled.isError).toBe(true);
    expect((cancelled.details as any).error.code).toBe("aborted");
    expect((cancelled.details as any).action).toBe("create");
    expect((h.controller.executeTool({ action: "list" }, ctx)).isError).toBe(false);
  });

  it("blocks writes on unreadable or unsupported branches and diagnoses bound sanity", () => {
    const unsupported = makeHarness([
      branchEntry({ source: "pi-forge", version: 2, action: "list", params: { action: "list" }, nextId: 1, tasks: [] }),
    ]);
    const u = unsupported.makeCtx();
    unsupported.controller.bindSession(u.ctx);
    expect(unsupported.controller.getBlockedReason()).toMatch(/unsupported/i);
    const failed = unsupported.controller.executeTool({ action: "list" }, u.ctx);
    expect((failed.details as any).error.code).toBe("unsupported_version");
    expect(u.notify).toHaveBeenCalledWith(expect.stringContaining("unsupported"), "warning");

    const unreadable = makeHarness();
    const brokenCtx: any = {
      mode: "tui",
      sessionManager: { getSessionId: () => "s1", getBranch: () => { throw new Error("no branch"); } },
      ui: { notify: vi.fn(), setWidget: vi.fn(), custom: vi.fn() },
    };
    unreadable.controller.bindSession(brokenCtx);
    expect(unreadable.controller.getSnapshot()).toBeUndefined();
    const failed2 = unreadable.controller.executeTool({ action: "create", subject: "A" }, brokenCtx);
    expect(failed2.isError).toBe(true);
    expect((failed2.details as any).error.code).toBe("unreadable_branch");
  });

  it("honors conflict state and cleans up on clearConflict", () => {
    const h = makeHarness();
    const { ctx, setWidget } = h.makeCtx();
    h.controller.bindSession(ctx);
    h.controller.setConflict("other provider owns /todos");
    expect(h.controller.getConflict()).toBe("other provider owns /todos");
    expect(h.controller.executeTool({ action: "list" }, ctx).details).toMatchObject({
      error: { code: "conflict", message: "other provider owns /todos" },
    });
    h.controller.setConflict(undefined);
    expect(h.controller.executeTool({ action: "list" }, ctx).isError).toBe(false);
    expect(setWidget).not.toHaveBeenCalled();
  });
});

describe("TodoController widgets and lifecycle", () => {
  it("sends plain string[] widget lines in RPC, updates on turn_end, and clears with undefined", () => {
    const h = makeHarness([], { mode: "rpc" });
    const { ctx, setWidget } = h.makeCtx({ mode: "rpc", hasUI: true });
    h.controller.bindSession(ctx);
    // Empty snapshot: no widget sent.
    expect(setWidget).not.toHaveBeenCalled();

    const first = h.controller.executeTool({ action: "create", subject: "中文任务一", status: "in_progress", activeForm: "进行中" }, ctx);
    expect(first.isError).toBe(false);
    h.commit(first);
    const second = h.controller.executeTool({ action: "create", subject: "Task two" }, ctx);
    expect(second.isError).toBe(false);
    h.commit(second);
    const event = {
      toolResults: [
        { toolName: "todo", isError: false, details: first.details },
        { toolName: "todo", isError: false, details: second.details },
      ],
    };
    h.controller.handleTurnEnd(event, ctx);
    expect(setWidget).toHaveBeenCalledTimes(1);
    const [key, lines, options] = setWidget.mock.calls[0];
    expect(key).toBe(TODO_WIDGET_KEY);
    expect(Array.isArray(lines)).toBe(true);
    expect(lines.every((line: unknown) => typeof line === "string" && !/\u001b/.test(line))).toBe(true);
    expect(lines.join("\n")).toContain("0/2 completed");
    expect(lines.join("\n")).toContain("#1");
    expect(lines.join("\n")).toContain("in_progress");
    expect(lines.join("\n")).toContain("Task two");
    expect(lines.length).toBeLessThanOrEqual(4);
    expect(options).toEqual({ placement: TODO_WIDGET_PLACEMENT });

    const done1 = h.controller.executeTool({ action: "update", id: 1, status: "completed" }, ctx);
    h.commit(done1);
    const done2 = h.controller.executeTool({ action: "update", id: 2, status: "completed" }, ctx);
    h.commit(done2);
    const done2Event = { toolName: "todo", isError: done2.isError, details: done2.details };
    h.controller.handleTurnEnd({ toolResults: [done2Event] }, ctx);
    const clearCall = setWidget.mock.calls[setWidget.mock.calls.length - 1];
    expect(clearCall[0]).toBe(TODO_WIDGET_KEY);
    expect(clearCall[1]).toBeUndefined();
    expect(clearCall).toHaveLength(2);
  });

  it("shows up to three incomplete tasks with hidden count and active marker in RPC", () => {
    const tasks = Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      subject: `Task ${i + 1}`,
      status: i === 4 ? "in_progress" : i === 0 ? "completed" : "pending",
      priority: "medium",
      ...(i === 4 ? { activeForm: "Working" } : {}),
    })) as TodoSnapshot["tasks"];
    const details = encodeTodoDetails({ action: "list" }, { tasks, nextId: 7 });
    const h = makeHarness([branchEntry(details)], { mode: "rpc" });
    const { ctx, setWidget } = h.makeCtx({ mode: "rpc", hasUI: true });
    h.controller.bindSession(ctx);
    expect(setWidget).toHaveBeenCalledTimes(1);
    const lines = setWidget.mock.calls[0][1] as string[];
    expect(lines[0]).toBe("Todos: 1/6 completed");
    // in_progress is shown first; 5 incomplete tasks, 3 visible -> 2 hidden.
    expect(lines).toHaveLength(5);
    expect(lines[1]).toContain("#5");
    expect(lines[1]).toContain("in_progress");
    expect(lines.join("\n")).toContain("2 more");
    expect(lines.join("\n")).not.toContain("\u001b");
  });

  it("uses a TUI widget factory that renders width-safe lines, requestRender updates, and only clears its key", () => {
    const h = makeHarness();
    const { ctx, setWidget } = h.makeCtx({ mode: "tui" });
    h.controller.bindSession(ctx);
    const first = h.controller.executeTool({ action: "create", subject: "很长的中文任务标题用于窄屏测试" }, ctx);
    h.commit(first);
    const firstEvent = { toolName: "todo", isError: first.isError, details: first.details };
    h.controller.handleTurnEnd({ toolResults: [firstEvent] }, ctx);
    expect(setWidget).toHaveBeenCalledTimes(1);
    const [key, factory, options] = setWidget.mock.calls[0];
    expect(key).toBe(TODO_WIDGET_KEY);
    expect(typeof factory).toBe("function");
    expect(options).toEqual({ placement: TODO_WIDGET_PLACEMENT });
    let renders = 0;
    const tui = { terminal: { columns: 40, rows: 24 }, requestRender: () => { renders++; } };
    const component = factory(tui);
    const wide = component.render(40);
    expect(wide.join("\n")).toContain("Todos: 0/1 completed");
    expect(wide.join("\n")).toContain("/todos");
    for (const line of wide) expect(visibleWidth(line)).toBeLessThanOrEqual(40);

    const second = h.controller.executeTool({ action: "create", subject: "Second" }, ctx);
    h.commit(second);
    const secondEvent = { toolName: "todo", isError: second.isError, details: second.details };
    h.controller.handleTurnEnd({ toolResults: [secondEvent] }, ctx);
    expect(setWidget).toHaveBeenCalledTimes(1); // reused factory; no re-registration
    expect(renders).toBeGreaterThan(0);
    expect(component.render(60).join("\n")).toContain("0/2 completed");
    for (const line of component.render(20)) expect(visibleWidth(line)).toBeLessThanOrEqual(20);

    const clear = h.controller.executeTool({ action: "clear" }, ctx);
    h.commit(clear);
    const clearEvent = { toolName: "todo", isError: clear.isError, details: clear.details };
    h.controller.handleTurnEnd({ toolResults: [clearEvent] }, ctx);
    expect(setWidget.mock.calls[setWidget.mock.calls.length - 1]).toEqual([TODO_WIDGET_KEY, undefined]);
  });

  it("withdraws only the todo widget on shutdown and does not touch during print/json or RPC without UI", () => {
    const h = makeHarness([branchEntry(encodeTodoDetails({ action: "create", subject: "A" }, {
      tasks: [{ id: 1, subject: "A", status: "pending", priority: "medium" }],
      nextId: 2,
    }))]);
    const { ctx, setWidget } = h.makeCtx({ mode: "rpc", hasUI: true });
    h.controller.bindSession(ctx);
    expect(setWidget).toHaveBeenCalledTimes(1);
    h.controller.shutdown(ctx);
    expect(setWidget).toHaveBeenLastCalledWith(TODO_WIDGET_KEY, undefined);
    expect(setWidget.mock.calls.every(call => call[0] === TODO_WIDGET_KEY)).toBe(true);

    const noUi = makeHarness([], { mode: "rpc" });
    const noUiCtx = noUi.makeCtx({ mode: "rpc", hasUI: false });
    noUi.controller.bindSession(noUiCtx.ctx);
    const created = noUi.controller.executeTool({ action: "create", subject: "A" }, noUiCtx.ctx);
    noUi.commit(created);
    noUi.controller.handleTurnEnd({ toolResults: [created] }, noUiCtx.ctx);
    expect(noUiCtx.setWidget).not.toHaveBeenCalled();

    for (const mode of ["print", "json"]) {
      const p = makeHarness([], { mode });
      const pCtx = p.makeCtx({ mode });
      p.controller.bindSession(pCtx.ctx);
      const r = p.controller.executeTool({ action: "create", subject: "A" }, pCtx.ctx);
      p.commit(r);
      p.controller.handleTurnEnd({ toolResults: [r] }, pCtx.ctx);
      expect(pCtx.setWidget).not.toHaveBeenCalled();
    }
  });

  it("switches sessions without updating the old widget context", () => {
    const h = makeHarness([], { mode: "rpc" });
    const a = h.makeCtx({ mode: "rpc" });
    h.controller.bindSession(a.ctx);
    const made = h.controller.executeTool({ action: "create", subject: "A" }, a.ctx);
    h.commit(made);
    const madeEvent = { toolName: "todo", isError: made.isError, details: made.details };
    h.controller.handleTurnEnd({ toolResults: [madeEvent] }, a.ctx);
    expect(a.setWidget).toHaveBeenCalledTimes(1);
    h.runtime.view.sessionId = "s2";
    h.branch.length = 0; // a different session has its own branch
    const b = h.makeCtx({ mode: "rpc" });
    h.controller.bindSession(b.ctx);
    expect(a.setWidget).toHaveBeenLastCalledWith(TODO_WIDGET_KEY, undefined);
    expect(a.setWidget).toHaveBeenCalledTimes(2);
    expect(b.setWidget).not.toHaveBeenCalled(); // empty new branch
  });

  it("treats fresh Pi context objects for the same session and UI as the same widget owner", () => {
    const h = makeHarness([], { mode: "rpc" });
    const base = h.makeCtx({ mode: "rpc", hasUI: true });
    const fresh = () => ({
      ...base.ctx,
      sessionManager: {
        getSessionId: () => "s1",
        getBranch: () => h.branch,
      },
    });
    h.controller.bindSession(fresh());
    const made = h.controller.executeTool({ action: "create", subject: "A" }, fresh());
    h.commit(made);
    h.controller.handleTurnEnd({ toolResults: [{ toolName: "todo", isError: false, details: made.details }] }, fresh());
    h.controller.handleAgentSettled(fresh());
    expect(base.setWidget).toHaveBeenCalledTimes(1);
    expect(base.setWidget).toHaveBeenCalledWith(
      TODO_WIDGET_KEY,
      expect.any(Array),
      expect.objectContaining({ placement: TODO_WIDGET_PLACEMENT }),
    );
    // A genuinely different session still withdraws through the old UI.
    h.runtime.view.sessionId = "s2";
    h.branch.length = 0;
    const other = h.makeCtx({ mode: "rpc", hasUI: true });
    h.controller.bindSession(other.ctx);
    expect(base.setWidget).toHaveBeenLastCalledWith(TODO_WIDGET_KEY, undefined);
    expect(other.setWidget).not.toHaveBeenCalled();
  });

  it("ignores unrelated/error turn_end results and reconciles on agent_settled once dirty", () => {
    const h = makeHarness([], { mode: "rpc" });
    const { ctx, setWidget } = h.makeCtx({ mode: "rpc" });
    h.controller.bindSession(ctx);
    const res = h.controller.executeTool({ action: "create", subject: "A" }, ctx);
    h.commit(res);
    h.controller.handleTurnEnd({ toolResults: [{ toolName: "todo", isError: true, details: res.details }] }, ctx);
    expect(setWidget).not.toHaveBeenCalled();
    h.controller.handleTurnEnd({ toolResults: [{ toolName: "other", isError: false, details: res.details }] }, ctx);
    expect(setWidget).not.toHaveBeenCalled();
    h.controller.handleTurnEnd({ toolResults: [{ toolName: "todo", isError: false, details: { source: "other", version: 1 } }] }, ctx);
    expect(setWidget).not.toHaveBeenCalled();
    h.controller.handleAgentSettled(ctx);
    expect(setWidget).toHaveBeenCalledTimes(1);
  });
});

describe("TodoController /todos command", () => {
  it("prints the full list for RPC without custom, and stays silent in print/json", async () => {
    const snapshot: TodoSnapshot = {
      tasks: [
        { id: 1, subject: "中文", status: "in_progress", priority: "high", activeForm: "处理中" },
        { id: 2, subject: "Second", status: "completed", priority: "low" },
      ],
      nextId: 3,
    };
    const h = makeHarness([branchEntry(encodeTodoDetails({ action: "list" }, snapshot))]);
    const rpc = h.makeCtx({ mode: "rpc" });
    const before = JSON.stringify(h.branch);
    await h.controller.handleCommand(rpc.ctx);
    expect(rpc.custom).not.toHaveBeenCalled();
    expect(rpc.notify).toHaveBeenCalledTimes(1);
    const [message, level] = rpc.notify.mock.calls[0];
    expect(level).toBe("info");
    expect(message).toContain("#1");
    expect(message).toContain("中文");
    expect(message).toContain("in_progress");
    expect(message).toContain("high");
    expect(message).toContain("#2");
    expect(JSON.stringify(h.branch)).toBe(before);

    const empty = makeHarness();
    const emptyRpc = empty.makeCtx({ mode: "rpc" });
    await empty.controller.handleCommand(emptyRpc.ctx);
    expect(emptyRpc.notify.mock.calls[0][0]).toContain("empty");

    for (const mode of ["print", "json"]) {
      const p = h.makeCtx({ mode });
      await h.controller.handleCommand(p.ctx);
      expect(p.notify).not.toHaveBeenCalled();
      expect(p.custom).not.toHaveBeenCalled();
    }
  });

  it("renders a scrolling TUI details panel within width, supports navigation and Esc, and does not change state", async () => {
    const tasks = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      subject: `长中文任务名称第${i + 1}项用于窄屏检验`,
      status: i === 28 ? "in_progress" : "pending",
      priority: i === 0 ? "high" : "medium",
    })) as TodoSnapshot["tasks"];
    const snapshot: TodoSnapshot = { tasks, nextId: 31 };
    const h = makeHarness([branchEntry(encodeTodoDetails({ action: "list" }, snapshot))]);
    let component: any;
    let finished: any;
    const harness = h.makeCtx({
      mode: "tui",
      customImpl: async (factory: any) => await new Promise(resolve => {
        const tui = { terminal: { rows: 10, columns: 40 }, requestRender: vi.fn() };
        component = factory(tui, {}, {}, (value: any) => { finished = value; resolve(value); });
      }),
    });
    h.controller.bindSession(harness.ctx);
    const before = JSON.stringify(h.branch);
    const run = h.controller.handleCommand(harness.ctx);
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.custom).toHaveBeenCalledTimes(1);
    expect(component).toBeTruthy();
    const first = component.render(40);
    expect(harness.custom.mock.calls[0]).toHaveLength(1);
    expect(first[0]).toContain("Todos");
    expect(first.join("\n")).toMatch(/1-8\/\d+/);
    for (const line of first) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    expect(first.some(line => line.includes("Esc close"))).toBe(true);
    component.handleInput("pagedown");
    const second = component.render(40);
    expect(second[1]).not.toBe(first[1]);
    component.handleInput("end");
    const last = component.render(40);
    expect(last.join("\n")).toContain("#30");
    expect(last.join("\n")).toContain("用于窄屏检验");
    component.handleInput("escape");
    expect(finished).toBeUndefined();
    await run;
    expect(JSON.stringify(h.branch)).toBe(before);
    expect(h.controller.getSnapshot()).toEqual(snapshot);
  });

  it("falls back to notify when the TUI custom renderer throws, and reports conflict", async () => {
    const h = makeHarness();
    const failing = h.makeCtx({ mode: "tui", customImpl: async () => { throw new Error("no renderer"); } });
    await h.controller.handleCommand(failing.ctx);
    expect(failing.notify).toHaveBeenCalledTimes(1);
    expect(failing.notify.mock.calls[0][1]).toBe("info");

    h.controller.setConflict("conflict!");
    const c = h.makeCtx({ mode: "rpc" });
    await h.controller.handleCommand(c.ctx);
    expect(c.notify.mock.calls[0][0]).toContain("conflict!");
    expect(c.notify.mock.calls[0][1]).toBe("warning");
  });

  it("reports unsupported and unreadable history safely", async () => {
    const unsupported = makeHarness([branchEntry({ source: "pi-forge", version: 3, action: "list", params: { action: "list" }, nextId: 1, tasks: [] })]);
    const rpc = unsupported.makeCtx({ mode: "rpc" });
    await unsupported.controller.handleCommand(rpc.ctx);
    expect(rpc.notify.mock.calls[0][0]).toContain("unsupported");
    expect(rpc.notify.mock.calls[0][1]).toBe("info");

    const unreadable = makeHarness();
    const rpc2 = unreadable.makeCtx({ mode: "rpc" });
    rpc2.ctx.sessionManager.getBranch = () => { throw new Error("bad"); };
    await unreadable.controller.handleCommand(rpc2.ctx);
    expect(rpc2.notify.mock.calls[0][0]).toContain("could not be read");
  });
});
