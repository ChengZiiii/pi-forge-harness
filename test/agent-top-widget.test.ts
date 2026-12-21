import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setShowAgentTopWidget } from "../src/agent-registry.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";
import type { AgentRecord } from "../src/types.js";
import { AgentTopWidget } from "../src/ui/agent-top-widget.js";
import type { AgentActivity } from "../src/ui/agent-ui-types.js";

class MockManager {
  agents: AgentRecord[] = [];
  listAgents(): AgentRecord[] {
    return this.agents;
  }
}

function runningAgent(id: string): AgentRecord {
  return {
    id,
    type: "general-purpose",
    description: `worker ${id}`,
    status: "running",
    toolUses: 2,
    startedAt: Date.now() - 5_000,
    spawnedAt: Date.now() - 5_000,
    lifetimeUsage: { input: 1000, output: 200, cacheWrite: 0 },
    compactionCount: 0,
    currentLevel: 0,
    totalSpawned: 0,
  } as AgentRecord;
}

describe("AgentTopWidget", () => {
  beforeEach(() => {
    setShowAgentTopWidget(true);
    vi.useFakeTimers();
  });

  afterEach(() => {
    setShowAgentTopWidget(true);
    resetLanguage();
    vi.useRealTimers();
  });

  it("registers an aboveEditor widget only while agents are active", () => {
    const manager = new MockManager();
    const activity = new Map<string, AgentActivity>();
    const ui = { setWidget: vi.fn(), setStatus: vi.fn() };
    const top = new AgentTopWidget(manager as never, activity);
    top.setUICtx(ui as never);

    top.update();
    expect(ui.setWidget).not.toHaveBeenCalled();

    manager.agents = [runningAgent("a1")];
    top.update();
    expect(ui.setWidget).toHaveBeenCalledWith(
      "agent-top",
      expect.any(Function),
      { placement: "aboveEditor" },
    );

    const factory = ui.setWidget.mock.calls[0][1] as (tui: unknown, theme: unknown) => {
      render: () => string[];
      invalidate: () => void;
    };
    const component = factory({ terminal: { columns: 100 } }, {});
    const lines = component.render();
    expect(lines.join("\n")).toContain("AGENT TOP");
    expect(lines.join("\n")).toContain("1 active");
  });

  it("invalidates the render cache and redraws exact Chinese lines when language changes without task changes", () => {
    const manager = new MockManager();
    manager.agents = [runningAgent("a1")];
    const activity = new Map<string, AgentActivity>();
    const ui = { setWidget: vi.fn(), setStatus: vi.fn() };
    const top = new AgentTopWidget(manager as never, activity);
    top.setUICtx(ui as never);
    top.update();

    const factory = ui.setWidget.mock.calls[0][1] as (tui: unknown, theme: unknown) => {
      render: () => string[];
      invalidate: () => void;
    };
    const requestRender = vi.fn();
    const tui = { terminal: { columns: 100 }, requestRender };
    const component = factory(tui, {});
    const english = component.render().join("\n");
    expect(english).toContain("1 active");
    expect(english).toContain("STATE");
    expect(english).toContain("TOKENS");

    ui.setWidget.mockClear();
    setLanguage("zh");
    top.update();
    expect(manager.listAgents()).toHaveLength(1);
    expect(requestRender).toHaveBeenCalledTimes(1);
    expect(ui.setWidget).not.toHaveBeenCalled();

    const chinese = component.render().join("\n");
    expect(chinese).toContain("1 活跃");
    expect(chinese).toContain("0 排队");
    expect(chinese).toContain("状态");
    expect(chinese).toContain("令牌");
    expect(chinese).not.toContain("STATE");
    expect(chinese).not.toContain("1 active");

    setLanguage("en");
    top.update();
    expect(requestRender).toHaveBeenCalledTimes(2);
    const englishAgain = component.render().join("\n");
    expect(englishAgain).toContain("1 active");
    expect(englishAgain).toContain("STATE");
    top.dispose();
  });

  it("caps the strip at five rows and throttles idle redraws to 1000 ms", () => {
    const manager = new MockManager();
    manager.agents = Array.from({ length: 7 }, (_, index) => runningAgent(`a${index + 1}`));
    const activity = new Map<string, AgentActivity>();
    const ui = { setWidget: vi.fn(), setStatus: vi.fn() };
    const top = new AgentTopWidget(manager as never, activity);
    top.setUICtx(ui as never);
    top.update();
    const factory = ui.setWidget.mock.calls[0][1] as (tui: unknown, theme: unknown) => { render: () => string[] };
    const lines = factory({ terminal: { columns: 100 } }, {}).render();
    expect(lines).toHaveLength(10);
    expect(lines.join("\n")).toContain("7 active");
    expect(lines.at(-1)).toContain("+2 more");
    top.dispose();

    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const idleManager = new MockManager();
    const completed = (id: string): AgentRecord => ({
      ...runningAgent(id),
      status: "completed",
      completedAt: Date.now(),
    });
    idleManager.agents = [completed("c1")];
    const idleUi = { setWidget: vi.fn(), setStatus: vi.fn() };
    const idleTop = new AgentTopWidget(idleManager as never, new Map());
    idleTop.setUICtx(idleUi as never);
    idleTop.update();
    const idleFactory = idleUi.setWidget.mock.calls[0][1] as (tui: unknown, theme: unknown) => { render: () => string[] };
    const requestRender = vi.fn();
    idleFactory({ terminal: { columns: 100 }, requestRender }, {});
    idleTop.update();
    requestRender.mockClear();
    idleManager.agents = [completed("c1"), completed("c2")];
    vi.advanceTimersByTime(999);
    expect(requestRender).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(requestRender).toHaveBeenCalledTimes(1);
    idleTop.dispose();
  });

  it("clears the widget when the setting is disabled", () => {
    const manager = new MockManager();
    manager.agents = [runningAgent("a1")];
    const activity = new Map<string, AgentActivity>();
    const ui = { setWidget: vi.fn(), setStatus: vi.fn() };
    const top = new AgentTopWidget(manager as never, activity);
    top.setUICtx(ui as never);
    top.update();
    expect(ui.setWidget).toHaveBeenCalled();

    setShowAgentTopWidget(false);
    ui.setWidget.mockClear();
    top.forceRefresh();
    expect(ui.setWidget).toHaveBeenCalledWith("agent-top", undefined);
  });

  it("keeps an idle tick alive so toggles apply without a registry handler", () => {
    const manager = new MockManager();
    manager.agents = [runningAgent("a1")];
    const activity = new Map<string, AgentActivity>();
    const ui = { setWidget: vi.fn(), setStatus: vi.fn() };
    const top = new AgentTopWidget(manager as never, activity);
    top.setUICtx(ui as never);
    top.update();
    expect(ui.setWidget).toHaveBeenCalled();

    setShowAgentTopWidget(false);
    ui.setWidget.mockClear();
    // Idle tick (1000ms) should clear the strip without forceRefresh.
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledWith("agent-top", undefined);

    setShowAgentTopWidget(true);
    ui.setWidget.mockClear();
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledWith(
      "agent-top",
      expect.any(Function),
      { placement: "aboveEditor" },
    );

    top.dispose();
  });
});
