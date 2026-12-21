import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetProgressForTests,
  bindProgress,
  PROGRESS_WIDGET_KEY,
  PROGRESS_WIDGET_PLACEMENT,
  renderProgressLines,
  sanitizeProgressScope,
  sanitizeProgressWorker,
  startProgress,
  type ProgressHandle,
} from "../src/forge/shell/progress.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";
import { visibleWidth } from "../src/ui/tui-shim.js";

function makeCtx(overrides: Record<string, unknown> = {}) {
  const hasUiOverride = Object.prototype.hasOwnProperty.call(overrides, "ui");
  const ui = hasUiOverride ? overrides.ui : { setWidget: vi.fn(), notify: vi.fn() };
  const sessionManager = Object.prototype.hasOwnProperty.call(overrides, "sessionManager")
    ? overrides.sessionManager
    : { getSessionId: vi.fn(() => "session-a") };
  const ctx = {
    mode: "rpc",
    hasUI: true,
    cwd: "C:/work/project",
    sessionManager,
    ui,
    ...overrides,
  };
  return { ctx: ctx as any, ui: ui as any, sessionManager: sessionManager as any };
}

function makePi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
  const pi = {
    on: vi.fn((event: string, handler: (event: any, ctx: any) => void) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    }),
  };
  const emit = (event: string, payload: any, ctx: any) => {
    for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
  };
  return { pi, emit, handlers };
}

function stopAll(handles: ProgressHandle[]): void {
  for (const handle of handles) {
    try {
      handle.stop();
    } catch {
      /* ignore */
    }
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  vi.stubEnv("PI_FORGE_SEARCH_ENABLED", "1");
  resetLanguage();
  __resetProgressForTests();
});

afterEach(() => {
  __resetProgressForTests();
  resetLanguage();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("startProgress slow-call lifecycle", () => {
  it("keeps fast calls invisible and cancels their reveal timer without flicker", () => {
    const { ctx, ui } = makeCtx();
    const handle = startProgress(ctx, { id: "call-1", kind: "search", seconds: 30, scope: "src/" });
    expect(ui.setWidget).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    vi.advanceTimersByTime(999);
    expect(ui.setWidget).not.toHaveBeenCalled();

    handle.stop();
    expect(ui.setWidget).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    handle.output();
    handle.stop();
    vi.advanceTimersByTime(5000);
    expect(ui.setWidget).not.toHaveBeenCalled();
  });

  it("reveals at one second, refreshes at most once per second, and withdraws immediately on stop", () => {
    const { ctx, ui } = makeCtx();
    const handle = startProgress(ctx, { id: "call-2", kind: "search", seconds: 30, scope: "src/" });

    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(ui.setWidget).toHaveBeenLastCalledWith(
      PROGRESS_WIDGET_KEY,
      ["Search · src/ · 1 / 30s · no output yet", "Main session · foreground · cancel: TUI Esc / RPC client cancel"],
      { placement: PROGRESS_WIDGET_PLACEMENT },
    );

    // Output between ticks does not trigger an extra frame.
    vi.advanceTimersByTime(500);
    handle.output();
    expect(ui.setWidget).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(500);
    expect(ui.setWidget).toHaveBeenCalledTimes(2);
    expect(ui.setWidget.mock.calls[1][1]).toEqual([
      "Search · src/ · 2 / 30s · output received",
      "Main session · foreground · cancel: TUI Esc / RPC client cancel",
    ]);

    // Silent refreshes: exactly one frame per second, no burst.
    vi.advanceTimersByTime(3000);
    expect(ui.setWidget).toHaveBeenCalledTimes(5);
    expect(ui.setWidget.mock.calls[4][1][0]).toContain("5 / 30s");

    ui.setWidget.mockClear();
    handle.stop();
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    expect(vi.getTimerCount()).toBe(0);

    handle.stop();
    vi.advanceTimersByTime(5000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
  });

  it("renders Chinese labels by default switch and updates output state", () => {
    setLanguage("zh");
    const { ctx, ui } = makeCtx();
    const handle = startProgress(ctx, { id: "call-zh", kind: "search", seconds: 50, scope: "src/" });
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget.mock.calls[0][1]).toEqual([
      "搜索 · src/ · 1 / 50 秒 · 暂无输出",
      "主会话 · 前台 · 取消：TUI Esc / RPC 客户端取消",
    ]);
    handle.output();
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget.mock.calls[1][1][0]).toContain("已有输出");
    handle.stop();
  });

  it("localizes build/worker/background entries in English and Chinese", () => {
    const { ctx, ui } = makeCtx();
    const first = startProgress(ctx, {
      id: "build-1",
      kind: "build",
      seconds: 600,
      worker: "Architect",
      background: true,
    });
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget.mock.calls[0][1]).toEqual([
      "Build/test · 1 / 600s · no output yet",
      "Worker Architect · background · stop: /agents → run manager",
    ]);
    first.stop();
    ui.setWidget.mockClear();

    setLanguage("zh");
    const second = startProgress(ctx, {
      id: "build-2",
      kind: "build",
      seconds: 600,
      worker: "Architect",
      background: true,
    });
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(ui.setWidget.mock.calls[0][1]).toEqual([
      "构建/测试 · 1 / 600 秒 · 暂无输出",
      "子代理 Architect · 后台 · 停止：/agents → 运行管理",
    ]);
    second.stop();
  });

  it("keeps main and worker calls sharing an id isolated, and stops only the matching call", () => {
    const { ctx, ui } = makeCtx();
    const main = startProgress(ctx, { id: "same-id", kind: "search", seconds: 30, scope: "src/" });
    const worker = startProgress(ctx, { id: "same-id", kind: "search", seconds: 30, scope: "lib/", worker: "Reviewer" });
    vi.advanceTimersByTime(1000);
    const lines = ui.setWidget.mock.calls[0][1] as string[];
    expect(lines).toHaveLength(4);
    expect(lines.join("\n")).toContain("Search · src/");
    expect(lines.join("\n")).toContain("Main session · foreground · cancel: TUI Esc / RPC client cancel");
    expect(lines.join("\n")).toContain("Search · lib/");
    expect(lines.join("\n")).toContain("Worker Reviewer · foreground · cancel: TUI Esc / RPC client cancel");

    main.stop();
    expect(ui.setWidget.mock.calls[1][1]).toEqual([
      "Search · lib/ · 1 / 30s · no output yet",
      "Worker Reviewer · foreground · cancel: TUI Esc / RPC client cancel",
    ]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget.mock.calls[2][1][0]).toContain("2 / 30s");
    worker.stop();
    expect(ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("throttles a second reveal to the next one-second render slot", () => {
    const { ctx, ui } = makeCtx();
    const first = startProgress(ctx, { id: "a", kind: "search", seconds: 30, scope: "src/" });
    vi.advanceTimersByTime(500);
    const second = startProgress(ctx, { id: "b", kind: "search", seconds: 30, scope: "lib/" });
    vi.advanceTimersByTime(500); // t=1000: first reveals
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500); // t=1500: second expresses at its 1s mark, throttled
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(500); // t=2000: next slot shows both
    expect(ui.setWidget).toHaveBeenCalledTimes(2);
    const lines = ui.setWidget.mock.calls[1][1] as string[];
    expect(lines.join("\n")).toContain("src/");
    expect(lines.join("\n")).toContain("lib/");
    stopAll([first, second]);
  });

  it("isolates sessions, withdraws the old channel, and never resurrects old entries", () => {
    const first = makeCtx({ sessionManager: { getSessionId: () => "session-a" } });
    const old = startProgress(first.ctx, { id: "call-a", kind: "search", seconds: 30, scope: "src/" });
    vi.advanceTimersByTime(1000);
    expect(first.ui.setWidget).toHaveBeenCalledTimes(1);

    const secondUi = { setWidget: vi.fn() };
    const second = makeCtx({
      sessionManager: { getSessionId: () => "session-b" },
      ui: secondUi,
    });
    const current = startProgress(second.ctx, { id: "call-b", kind: "search", seconds: 30, scope: "other/" });
    // Separate hosts: the first session's channel and timer are untouched.
    expect(first.ui.setWidget).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(2);

    vi.advanceTimersByTime(1000);
    expect(secondUi.setWidget).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(secondUi.setWidget.mock.calls[0][1])).toContain("other/");
    expect(JSON.stringify(secondUi.setWidget.mock.calls[0][1])).not.toContain("src/");
    expect(JSON.stringify(first.ui.setWidget.mock.calls[0][1])).toContain("src/");

    old.stop(); // stops only its own host's entry and withdraws its own channel
    expect(first.ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    vi.advanceTimersByTime(1000);
    expect(secondUi.setWidget).toHaveBeenCalledTimes(2);
    current.stop();
    expect(secondUi.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
  });

  it("treats fresh context objects with the same session and UI as the same binding", () => {
    const { ctx, ui } = makeCtx();
    const first = startProgress(ctx, { id: "call-1", kind: "search", seconds: 30, scope: "src/" });
    vi.advanceTimersByTime(1000);
    const freshCtx = { ...ctx, sessionManager: { getSessionId: () => "session-a" } };
    const second = startProgress(freshCtx, { id: "call-2", kind: "search", seconds: 30, scope: "lib/" });
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(2);
    const lines = ui.setWidget.mock.calls[1][1] as string[];
    expect(lines.join("\n")).toContain("lib/");
    expect(lines.join("\n")).toContain("src/");
    expect(lines.join("\n")).toContain("Search · src/ · 2 / 30s");
    stopAll([first, second]);
  });

  it("rebinds the same session to a new UI channel cleanly", () => {
    const firstUi = { setWidget: vi.fn() };
    const { ctx } = makeCtx({ ui: firstUi });
    const handle = startProgress(ctx, { id: "call-1", kind: "search", seconds: 30, scope: "src/" });
    vi.advanceTimersByTime(1000);
    expect(firstUi.setWidget).toHaveBeenCalledTimes(1);

    const secondUi = { setWidget: vi.fn() };
    const secondCtx = { ...ctx, ui: secondUi };
    const second = startProgress(secondCtx, { id: "call-2", kind: "search", seconds: 30, scope: "lib/" });
    // The claim switch withdrew the previous display through its own channel.
    expect(firstUi.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    // Second call is still inside its 1s threshold: not yet visible.
    expect(secondUi.setWidget).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1000);
    expect(secondUi.setWidget).toHaveBeenCalledTimes(1);
    // Same session host moved channels: both live calls render on the new UI.
    const reboundLines = JSON.stringify(secondUi.setWidget.mock.calls[0][1]);
    expect(reboundLines).toContain("lib/");
    expect(reboundLines).toContain("src/ · 2 / 30s");
    vi.advanceTimersByTime(1000);
    expect(firstUi.setWidget).toHaveBeenCalledTimes(2); // reveal + withdrawal only
    stopAll([handle, second]);
    expect(secondUi.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
  });

  it("does not write history, request models, notify, or expose secrets", () => {
    const getEntries = vi.fn();
    const appendEntry = vi.fn();
    const notify = vi.fn();
    const setWidget = vi.fn();
    const ctx = {
      mode: "rpc",
      hasUI: true,
      cwd: "C:/work/project",
      sessionManager: {
        getSessionId: () => "session-a",
        getEntries,
        appendEntry,
      },
      ui: { setWidget, notify, setWorkingMessage: vi.fn(), prompt: vi.fn() },
    } as any;
    const handle = startProgress(ctx, {
      id: "call-secret",
      kind: "search",
      seconds: 30,
      scope: "C:/Users/alice/private",
      command: "curl -H 'Authorization: SECRET_TOKEN'",
      env: { TOKEN: "SECRET_ENV" },
    } as any);
    vi.advanceTimersByTime(1000);
    const rendered = JSON.stringify(setWidget.mock.calls[0]);
    expect(rendered).not.toContain("SECRET");
    expect(rendered).not.toContain("alice");
    expect(rendered).not.toContain("private");
    expect(rendered).not.toContain("Authorization");
    expect(setWidget.mock.calls[0][1][0]).toBe("Search · 1 / 30s · no output yet");
    expect(notify).not.toHaveBeenCalled();
    expect(getEntries).not.toHaveBeenCalled();
    expect(appendEntry).not.toHaveBeenCalled();
    expect(ctx.sessionManager.getSessionId).toBeDefined();
    handle.stop();
  });

  it("returns safe no-op handles for headless, mock, invalid, and throwing contexts", () => {
    const cases: any[] = [
      undefined,
      null,
      {},
      { mode: "rpc", hasUI: false, cwd: "C:/p", sessionManager: { getSessionId: () => "s" }, ui: { setWidget: vi.fn() } },
      { mode: "print", hasUI: true, cwd: "C:/p", sessionManager: { getSessionId: () => "s" }, ui: { setWidget: vi.fn() } },
      { mode: "json", hasUI: true, cwd: "C:/p", sessionManager: { getSessionId: () => "s" }, ui: { setWidget: vi.fn() } },
      { mode: "rpc", hasUI: true, cwd: "", sessionManager: { getSessionId: () => "s" }, ui: { setWidget: vi.fn() } },
      { mode: "rpc", hasUI: true, cwd: "C:/p", sessionManager: { getSessionId: () => "" }, ui: { setWidget: vi.fn() } },
      { mode: "rpc", hasUI: true, cwd: "C:/p", sessionManager: { getSessionId: () => { throw new Error("gone"); } }, ui: { setWidget: vi.fn() } },
      { mode: "rpc", hasUI: true, cwd: "C:/p", sessionManager: { getSessionId: () => "s" }, ui: {} },
    ];
    for (const ctx of cases) {
      expect(() => {
        const handle = startProgress(ctx, { id: "call-x", kind: "search", seconds: 30 });
        handle.output();
        handle.stop();
      }).not.toThrow();
      const ui = ctx?.ui;
      if (typeof ui?.setWidget === "function") expect(ui.setWidget).not.toHaveBeenCalled();
    }
    expect(vi.getTimerCount()).toBe(0);

    const { ctx } = makeCtx();
    expect(() => startProgress(ctx, { id: "", kind: "search", seconds: 30 })).not.toThrow();
    expect(() => startProgress(ctx, null as any)).not.toThrow();
    const weird = startProgress(ctx, { id: "weird", kind: "ordinary", seconds: Number.NaN });
    vi.advanceTimersByTime(1000);
    expect(weird.stop).toBeTypeOf("function");
    expect(() => weird.stop()).not.toThrow();
  });

  it("survives UI failures without throwing or tight retrying", () => {
    const setWidget = vi.fn(() => {
      throw new Error("rpc down");
    });
    const { ctx } = makeCtx({ ui: { setWidget } });
    const handle = startProgress(ctx, { id: "call-ui-fail", kind: "search", seconds: 30, scope: "src/" });
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(setWidget).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(0);
    expect(setWidget).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(setWidget).toHaveBeenCalledTimes(2);
    expect(() => handle.stop()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses a width-safe TUI widget factory and requests redraws on refresh", () => {
    setLanguage("zh");
    const { ctx, ui } = makeCtx({ mode: "tui" });
    const scope = "很长很长的中文目录名称/另一段路径/还有更多内容继续";
    const handle = startProgress(ctx, { id: "call-tui", kind: "search", seconds: 30, scope });
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    const [key, factory, options] = ui.setWidget.mock.calls[0];
    expect(key).toBe(PROGRESS_WIDGET_KEY);
    expect(typeof factory).toBe("function");
    expect(options).toEqual({ placement: PROGRESS_WIDGET_PLACEMENT });

    let renders = 0;
    const tui = { terminal: { columns: 34, rows: 24 }, requestRender: () => { renders++; } };
    const component = factory(tui);
    const narrow = component.render(34);
    expect(narrow).toHaveLength(2);
    for (const line of narrow) expect(visibleWidth(line)).toBeLessThanOrEqual(34);
    expect(narrow.join("\n")).toContain("搜索");
    expect(narrow.join("\n")).toContain("主会话");
    expect(narrow.join("\n")).toContain("…");
    for (const line of component.render()) expect(visibleWidth(line)).toBeLessThanOrEqual(34);

    handle.output();
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(renders).toBeGreaterThan(0); // output change requested a redraw
    // Both lines truncate at 34 columns; heads must stay intact.
    const refreshed = component.render();
    expect(refreshed).toHaveLength(2);
    for (const line of refreshed) expect(visibleWidth(line)).toBeLessThanOrEqual(34);
    expect(refreshed[0].startsWith("搜索 · 很长很长的中文目录名称/另…")).toBe(true);
    expect(refreshed[1].startsWith("主会话 · 前台 · 取消：TUI Esc / R…")).toBe(true);
    handle.stop();
    expect(ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("bindProgress main grep/find events", () => {
  it("tracks grep/find start, update, and end without leaking arguments or partial output", () => {
    const { pi, emit, handlers } = makePi();
    bindProgress(pi as any);
    bindProgress(pi as any); // idempotent for the same host API object
    const startHandlers = handlers.get("tool_execution_start") ?? [];
    expect(startHandlers).toHaveLength(1);

    const { ctx, ui } = makeCtx();
    emit("tool_execution_start", {
      type: "tool_execution_start",
      toolCallId: "grep-1",
      toolName: "grep",
      args: { pattern: "SECRET_PATTERN", path: "src/", glob: "*.ts", hidden: true },
    }, ctx);
    vi.advanceTimersByTime(999);
    expect(ui.setWidget).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    const rendered = JSON.stringify(ui.setWidget.mock.calls[0]);
    expect(rendered).toContain("Search · src/");
    expect(rendered).not.toContain("SECRET_PATTERN");
    expect(rendered).not.toContain("*.ts");

    emit("tool_execution_update", {
      type: "tool_execution_update",
      toolCallId: "grep-1",
      toolName: "grep",
      args: {},
      partialResult: { content: [{ type: "text", text: "SECRET_RAW_OUTPUT" }] },
    }, ctx);
    vi.advanceTimersByTime(1000);
    const updated = JSON.stringify(ui.setWidget.mock.calls[1]);
    expect(updated).toContain("output received");
    expect(updated).not.toContain("SECRET_RAW_OUTPUT");

    emit("tool_execution_end", {
      type: "tool_execution_end",
      toolCallId: "grep-1",
      toolName: "grep",
      result: {},
      isError: false,
    }, ctx);
    expect(ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles find, ignores unrelated tools, and clears on session switch/shutdown", () => {
    const { pi, emit } = makePi();
    bindProgress(pi as any);
    const { ctx, ui } = makeCtx();

    emit("tool_execution_start", {
      type: "tool_execution_start",
      toolCallId: "bash-1",
      toolName: "bash",
      args: { command: "SECRET_COMMAND" },
    }, ctx);
    expect(vi.getTimerCount()).toBe(0);
    expect(ui.setWidget).not.toHaveBeenCalled();

    emit("tool_execution_start", {
      type: "tool_execution_start",
      toolCallId: "find-1",
      toolName: "find",
      args: { pattern: "*.ts", path: "C:/work/project/lib" },
    }, ctx);
    vi.advanceTimersByTime(1000);
    expect(JSON.stringify(ui.setWidget.mock.calls[0][1])).toContain("Search · lib");
    expect(JSON.stringify(ui.setWidget.mock.calls[0][1])).not.toContain("C:/work/project");

    emit("session_before_switch", { type: "session_before_switch" }, ctx);
    expect(ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    expect(vi.getTimerCount()).toBe(0);

    emit("tool_execution_start", {
      type: "tool_execution_start",
      toolCallId: "find-2",
      toolName: "find",
      args: { pattern: "*.ts", path: "src/" },
    }, ctx);
    vi.advanceTimersByTime(1000);
    const calls = ui.setWidget.mock.calls.length;
    emit("session_shutdown", { type: "session_shutdown" }, ctx);
    expect(ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    expect(ui.setWidget.mock.calls.length).toBe(calls + 1);
    expect(vi.getTimerCount()).toBe(0);
    // Late update/end events after shutdown are harmless.
    emit("tool_execution_update", { type: "tool_execution_update", toolCallId: "find-2", toolName: "find", args: {}, partialResult: {} }, ctx);
    emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "find-2", toolName: "find", result: {}, isError: false }, ctx);
  });

  it("keeps two Pi hosts with the same call id concurrent and clears only the shutting-down host", () => {
    const { pi, emit } = makePi();
    bindProgress(pi as any);
    const uiA = { setWidget: vi.fn() };
    const uiB = { setWidget: vi.fn() };
    const ctxA = {
      mode: "rpc", hasUI: true, cwd: "C:/work/project", ui: uiA,
      sessionManager: { getSessionId: () => "session-a" },
    };
    const ctxB = {
      mode: "rpc", hasUI: true, cwd: "C:/work/project", ui: uiB,
      sessionManager: { getSessionId: () => "session-b" },
    };

    emit("tool_execution_start", { type: "tool_execution_start", toolCallId: "same-call", toolName: "grep", args: { pattern: "x", path: "src/" } }, ctxA);
    emit("tool_execution_start", { type: "tool_execution_start", toolCallId: "same-call", toolName: "grep", args: { pattern: "y", path: "lib/" } }, ctxB);
    vi.advanceTimersByTime(1000);
    expect(uiA.setWidget).toHaveBeenCalledTimes(1);
    expect(uiB.setWidget).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(uiA.setWidget.mock.calls[0][1])).toContain("Search · src/");
    expect(JSON.stringify(uiB.setWidget.mock.calls[0][1])).toContain("Search · lib/");

    // Output on A must not mark B's call.
    emit("tool_execution_update", { type: "tool_execution_update", toolCallId: "same-call", toolName: "grep", args: {}, partialResult: {} }, ctxA);
    vi.advanceTimersByTime(1000);
    expect(JSON.stringify(uiA.setWidget.mock.calls[1][1])).toContain("output received");
    expect(JSON.stringify(uiB.setWidget.mock.calls[1][1])).toContain("no output yet");

    // Shutting down A leaves B running with its own timer.
    emit("session_shutdown", { type: "session_shutdown" }, ctxA);
    expect(uiA.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    expect(uiB.setWidget).not.toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    expect(vi.getTimerCount()).toBe(1);
    uiA.setWidget.mockClear();

    vi.advanceTimersByTime(1000);
    expect(uiA.setWidget).not.toHaveBeenCalled();
    expect(uiB.setWidget).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(uiB.setWidget.mock.calls[2][1])).toContain("3 / 30s");

    emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "same-call", toolName: "grep", result: {}, isError: false }, ctxB);
    expect(uiB.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
    expect(vi.getTimerCount()).toBe(0);
    // Same-id restart on B works after the previous host ended.
    emit("tool_execution_start", { type: "tool_execution_start", toolCallId: "same-call", toolName: "grep", args: { path: "src/" } }, ctxB);
    vi.advanceTimersByTime(1000);
    expect(uiB.setWidget).toHaveBeenCalledTimes(5);
    expect(JSON.stringify(uiB.setWidget.mock.calls[4][1])).toContain("Search · src/");
    emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "same-call", toolName: "grep", result: {}, isError: false }, ctxB);
  });

  it("shows nothing for grep/find when PI_FORGE_SEARCH_ENABLED=0 and resumes when set", () => {
    const { pi, emit } = makePi();
    bindProgress(pi as any);
    const { ctx, ui } = makeCtx();
    vi.stubEnv("PI_FORGE_SEARCH_ENABLED", "0");
    try {
      emit("tool_execution_start", { type: "tool_execution_start", toolCallId: "off-1", toolName: "grep", args: { pattern: "x", path: "src/" } }, ctx);
      vi.advanceTimersByTime(5000);
      expect(ui.setWidget).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      emit("tool_execution_update", { type: "tool_execution_update", toolCallId: "off-1", toolName: "grep", args: {}, partialResult: {} }, ctx);
      emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "off-1", toolName: "grep", result: {}, isError: false }, ctx);
      expect(ui.setWidget).not.toHaveBeenCalled();
    } finally {
      vi.stubEnv("PI_FORGE_SEARCH_ENABLED", "1");
    }

    // Flag re-enabled: Forge grep/find own the 30s budget again.
    emit("tool_execution_start", { type: "tool_execution_start", toolCallId: "on-1", toolName: "find", args: { pattern: "*.ts", path: "src/" } }, ctx);
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(ui.setWidget.mock.calls[0][1])).toContain("30s");
    emit("tool_execution_end", { type: "tool_execution_end", toolCallId: "on-1", toolName: "find", result: {}, isError: false }, ctx);
    expect(ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);

    // The switch never affects explicit startProgress callers (e.g. bounded Bash).
    const handle = startProgress(ctx, { id: "bash-1", kind: "ordinary", seconds: 120 });
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget.mock.calls[ui.setWidget.mock.calls.length - 1][1][0]).toContain("120s");
    handle.stop();
    expect(ui.setWidget).toHaveBeenLastCalledWith(PROGRESS_WIDGET_KEY, undefined);
  });

  it("binds session context on session_start and tolerates incomplete host mocks", () => {
    expect(() => bindProgress(undefined as any)).not.toThrow();
    expect(() => bindProgress({} as any)).not.toThrow();
    expect(() => bindProgress({ on: () => { throw new Error("unsupported"); } } as any)).not.toThrow();

    const { pi, emit } = makePi();
    bindProgress(pi as any);
    const { ctx, ui } = makeCtx();
    expect(() => emit("session_start", { type: "session_start" }, ctx)).not.toThrow();
    expect(ui.setWidget).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("source safety helpers", () => {
  it("sanitizes scopes to relative safe paths without exposing absolute paths", () => {
    expect(sanitizeProgressScope("C:\\work\\project\\src\\", "C:/work/project")).toBe("src/");
    expect(sanitizeProgressScope("C:/work/project", "C:/work/project")).toBe(".");
    expect(sanitizeProgressScope("C:\\work\\project\\src\\a.ts", "C:/work/project")).toBe("src/a.ts");
    expect(sanitizeProgressScope("C:/Users/alice/private", "C:/work/project")).toBeUndefined();
    expect(sanitizeProgressScope("/etc/passwd", "/work")).toBeUndefined();
    expect(sanitizeProgressScope("~/secret", "/home/me")).toBeUndefined();
    expect(sanitizeProgressScope("//server/share", "/work")).toBeUndefined();
    expect(sanitizeProgressScope("./src", "C:/work/project")).toBe("src");
    expect(sanitizeProgressScope("dir with spaces/中文", "C:/work/project")).toBe("dir with spaces/中文");
    expect(sanitizeProgressScope("\u001b[31msrc\u001b[0m/\nnext", "C:/work/project")).toBe("src/ next");
    expect(sanitizeProgressScope(undefined, "C:/work/project")).toBeUndefined();
    expect(sanitizeProgressScope(42, "C:/work/project")).toBeUndefined();
    const long = sanitizeProgressScope("a".repeat(200), "C:/work/project");
    expect(long?.endsWith("…")).toBe(true);
    expect(visibleWidth(long ?? "")).toBeLessThanOrEqual(48);
  });

  it("sanitizes worker labels and truncates wide graphemes", () => {
    expect(sanitizeProgressWorker("Architect")).toBe("Architect");
    expect(sanitizeProgressWorker("  Worker-B_2  ")).toBe("Worker-B_2");
    expect(sanitizeProgressWorker("架构师")).toBe("架构师");
    for (const bad of ["", "   ", "a/b", "a\\b", "a.b", "a\nb", "a\u001b[31mb", "a\tb", "a:b", "a|b", undefined, 42]) {
      expect(sanitizeProgressWorker(bad)).toBe("Worker");
    }
    setLanguage("zh");
    expect(sanitizeProgressWorker("a/b")).toBe("子代理");
    const long = sanitizeProgressWorker("A".repeat(40));
    expect(long.endsWith("…")).toBe(true);
    expect(visibleWidth(long)).toBeLessThanOrEqual(24);
  });

  it("renders cap and hidden remainder lines and avoids duplicate generic worker labels", () => {
    setLanguage("zh");
    const views = Array.from({ length: 7 }, (_, i) => ({
      id: `id-${i}`,
      kind: "search" as const,
      seconds: 30,
      worker: "a/b",
      scope: "src/",
      startedAt: 1_000_000 + i,
      outputSeen: false,
    }));
    const lines = renderProgressLines(views, 1_000_000) ?? [];
    expect(lines).toHaveLength(5 * 2 + 1);
    expect(lines[1]).toBe("子代理 · 前台 · 取消：TUI Esc / RPC 客户端取消");
    expect(lines[lines.length - 1]).toBe("另有 2 项进行中");
    expect(renderProgressLines([], 1_000_000)).toBeUndefined();
  });
});
