import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DASHBOARD_KEYBINDINGS } from "../src/ui/dashboard-keybindings.js";
import { DEFAULT_FOOTER_STATUS_CONFIG } from "../src/ui/footer-status-config.js";

// Mock logger
vi.mock("../src/logger.js", () => ({
  logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

// Mock agent-runner
vi.mock("../src/agent-runner.js", () => ({
  setDefaultMaxTurns: vi.fn(),
  setGraceTurns: vi.fn(),
  setMaxEndHookRevisions: vi.fn(),
  getDefaultMaxTurns: vi.fn(),
  getGraceTurns: vi.fn(() => 5),
  getMaxEndHookRevisions: vi.fn(() => 0),
}));

// Mock agent-registry
vi.mock("../src/agent-registry.js", () => ({
  isSchedulingEnabled: vi.fn(() => false),
  isComputerUseEnabled: vi.fn(() => false),
  setComputerUseEnabled: vi.fn(),
  isDebugCaptureEnabled: vi.fn(() => false),
  getDebugCapturePaths: vi.fn(() => ({ project: undefined, personal: undefined })),
  reloadCustomAgents: vi.fn(async () => {}),
  setAnimationStyle: vi.fn(),
  setDashboardRefreshInterval: vi.fn(),
  setDefaultJoinMode: vi.fn(),
  setOrchestrationMode: vi.fn(),
  setPromptCompressionLevel: vi.fn(),
  setSchedulingEnabled: vi.fn(),
  setShowActivityStream: vi.fn(),
  setShowAgentTopWidget: vi.fn(),
  setShowTokenUsage: vi.fn(),
  setShowTurnProgress: vi.fn(),
  isShowAgentTopWidget: vi.fn(() => true),
  setUiStyle: vi.fn(),
  setDebugCapture: vi.fn(),
  setDebugCapturePaths: vi.fn(),
  getFooterStatusConfig: () => DEFAULT_FOOTER_STATUS_CONFIG,
  getDashboardKeybindings: () => DEFAULT_DASHBOARD_KEYBINDINGS,
  setDashboardKeybindings: vi.fn(),
  setFooterStatusConfig: vi.fn(),
}));

// Mock batch-orchestrator
vi.mock("../src/batch-orchestrator.js", () => ({
  BatchOrchestrator: vi.fn(function (this: any) {
    this.isPendingBatchFinalization = vi.fn(() => false);
    this.dispose = vi.fn(async () => {});
  }),
}));

// Mock schedule
vi.mock("../src/schedule.js", () => ({
  SubagentScheduler: vi.fn(function (this: any) {
    this.isActive = vi.fn(() => false);
    this.start = vi.fn(async () => {});
    this.stop = vi.fn();
    this.list = vi.fn(() => []);
  }),
}));

// Mock schedule-store
vi.mock("../src/schedule-store.js", () => ({
  resolveStorePath: vi.fn(() => "/tmp/test-schedules"),
  ScheduleStore: vi.fn(function (this: any) {
    this.list = vi.fn(() => []);
  }),
}));

// Mock swarm-join
vi.mock("../src/swarm-join.js", () => ({
  SwarmCoordinator: vi.fn(function (this: any) {
    this.onAgentComplete = vi.fn(() => "pass");
  }),
  setActiveSwarmCoordinator: vi.fn(),
}));

// Mock group-join
vi.mock("../src/group-join.js", () => ({
  GroupJoinManager: vi.fn(function (this: any) {
    this.onAgentComplete = vi.fn(() => "pass");
  }),
}));

// Mock commands
vi.mock("../src/commands/agents.js", () => ({ registerAgentsCommand: vi.fn() }));
vi.mock("../src/commands/hooks.js", () => ({ registerHooksCommand: vi.fn() }));

// Mock cross-extension-rpc
vi.mock("../src/cross-extension-rpc.js", () => ({
  PROTOCOL_VERSION: 2,
  createTokenAuthProvider: vi.fn(() => vi.fn()),
  sanitizeRpcSpawnOptions: vi.fn((options: unknown) => options ?? {}),
  SAFE_EXTENSION_ID: /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
  createSubagentsRpcClient: vi.fn(() => ({
    ping: vi.fn(async () => ({ version: 2 })),
    spawn: vi.fn(async () => ({ id: "mock-agent" })),
    stop: vi.fn(async () => undefined),
    sessionUsage: vi.fn(async () => ({
      usage: { spawnedAgents: 0, totalTurns: 0 },
      limits: { maxAgents: 0, maxTurns: 0 },
    })),
  })),
  registerRpcHandlers: vi.fn(() => ({
    unsubPing: vi.fn(),
    unsubSpawn: vi.fn(),
    unsubStop: vi.fn(),
    unsubSessionUsage: vi.fn(),
    unsubSwarmHealth: vi.fn(),
  })),
}));

// Mock hook registry
vi.mock("../src/hooks.js", () => ({
  HookRegistry: vi.fn(function (this: any) {
    this.getHandlers = vi.fn(() => []);
    // Always-on hook handlers in src/index.ts (debug-capture wiring) call
    // `hookRegistry.register(event, fn, opts)`. The mock returns undefined,
    // matching the production HookRegistry contract.
    this.register = vi.fn();
  }),
}));

// Mock telemetry
// Defensive: src/index.ts's debug-capture wiring calls
// `onTelemetry(event, callback)` at extensionInit time and pushes the
// returned unsub function into `debugTelemetryUnsubs`. The wiring on
// session_shutdown iterates that array and invokes each unsub. Mirroring
// the false-positive safety of the agent-registry + HookRegistry mocks
// above so an analogous import-shape regression in a future commit can't
// trip the same `TypeError: onTelemetry is not a function` pattern during
// extension-init tests.
vi.mock("../src/telemetry.js", () => ({
  onTelemetry: vi.fn(() => () => {}),
}));

// Mock settings
vi.mock("../src/settings.js", () => ({
  applyAndEmitLoaded: vi.fn(),
  loadSettings: vi.fn(() => ({})),
  extractCapturedDispatchLimits: vi.fn(() => ({})),
  capturedDispatchNotices: vi.fn(() => []),
  createCapturedLimitNoticeTracker: vi.fn(() => ({
    syncBaseline: vi.fn(),
    onSettingsChanged: vi.fn(),
    baseline: vi.fn(() => ({})),
  })),
}));

// Mock output-file
vi.mock("../src/output-file.js", () => ({}));

// Mock usage
vi.mock("../src/usage.js", () => ({ getLifetimeTotal: vi.fn(() => 150) }));

// Mock validators
vi.mock("../src/validators.js", () => ({}));

// Mock tool-result-helpers
vi.mock("../src/tool-result-helpers.js", () => ({
  buildNotificationDetails: vi.fn(() => ({})),
  formatTaskNotification: vi.fn(() => "Task completed"),
}));

// Mock tools
vi.mock("../src/tools/agent.js", () => ({ createAgentTool: vi.fn(() => ({ name: "Agent" })) }));
vi.mock("../src/tools/agent-catalog.js", () => ({
  bindAgentCatalog: vi.fn(() => ({ enabled: vi.fn(() => true), roles: vi.fn(() => []) })),
}));
vi.mock("../src/ui/contextual-slash.js", () => ({
  createContextualSlashMenu: vi.fn(() => ({ install: vi.fn(), dispose: vi.fn() })),
}));
vi.mock("../src/tools/get-result.js", () => ({
  createGetResultTool: vi.fn(() => ({ name: "get_subagent_result" })),
}));
vi.mock("../src/tools/steer.js", () => ({
  createSteerTool: vi.fn(() => ({ name: "steer_subagent" })),
}));

// Mock UI modules
vi.mock("../src/ui/agent-widget.js", () => ({
  AgentWidget: vi.fn(function (this: any) {
    this.update = vi.fn();
    this.markFinished = vi.fn();
    this.setUICtx = vi.fn();
    this.ensureTimer = vi.fn();
    this.onTurnStart = vi.fn();
    this.getRenderMetrics = vi.fn(() => ({}));
    this.dispose = vi.fn();
  }),
}));

vi.mock("../src/ui/agent-top-widget.js", () => ({
  AgentTopWidget: vi.fn(function (this: any) {
    this.update = vi.fn();
    this.markFinished = vi.fn();
    this.setUICtx = vi.fn();
    this.ensureTimer = vi.fn();
    this.onTurnStart = vi.fn();
    this.forceRefresh = vi.fn();
    this.dispose = vi.fn();
  }),
}));

vi.mock("../src/ui/animation.js", () => ({ setSpinnerStyle: vi.fn() }));
vi.mock("../src/ui/notification-renderer.js", () => ({
  createNotificationRenderer: vi.fn(() => vi.fn()),
}));

const workflowCapture = vi.hoisted(() => ({ current: undefined as any }));
vi.mock("../src/forge/workflows/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/forge/workflows/index.js")>();
  return { ...actual, registerWorkflows: (pi: any) => {
    const workflow = actual.registerWorkflows(pi, { verifySnapshot: () => true, now: () => 1000 });
    workflowCapture.current = workflow;
    return workflow;
  } };
});

const extensionInit = (await import("../src/index.js")).default;
const { AgentManager } = await import("../src/agent-manager.js");
const { goalDigest } = await import("../src/forge/workflows/index.js");
const { AgentWidget } = await import("../src/ui/agent-widget.js");
const { AgentTopWidget } = await import("../src/ui/agent-top-widget.js");

function buildPiMock() {
  return {
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerCommand: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn(), off: vi.fn() },
    on: vi.fn(),
    sendMessage: vi.fn(),
    appendEntry: vi.fn(),
  };
}

function cleanupGlobals() {
  for (const k of [
    Symbol.for("pi-subagents:manager"),
    Symbol.for("pi-subagents:hooks"),
    Symbol.for("pi-subagents:widget-metrics"),
  ]) {
    if ((globalThis as any)[k] !== undefined) delete (globalThis as any)[k];
  }
}

describe("extension entry point", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    cleanupGlobals();
  });

  it("exports a default async function", () => {
    expect(typeof extensionInit).toBe("function");
  });

  it("registers the original and Forge tools on init", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    const names = pi.registerTool.mock.calls.map((c: any[]) => c[0]?.name);
    expect(names).toEqual(expect.arrayContaining(["Agent", "get_subagent_result", "steer_subagent", "computer_status"]));
  });

  it("binds the registered Agent once and skips the menu when TUI startup degrades", async () => {
    const { bindAgentCatalog } = await import("../src/tools/agent-catalog.js");
    const { createContextualSlashMenu } = await import("../src/ui/contextual-slash.js");
    const pi = buildPiMock();
    await extensionInit(pi);
    const agents = pi.registerTool.mock.calls.filter(([tool]) => tool.name === "Agent");
    expect(agents).toHaveLength(1);
    const bindings = vi.mocked(bindAgentCatalog).mock.calls.filter(([host]) => host === pi);
    expect(bindings).toHaveLength(1);
    expect(bindings[0][1]).toBe(agents[0][0]);
    const menu = vi.mocked(createContextualSlashMenu).mock.results.at(-1)!.value;
    const ctx = { mode: "tui", hasUI: true, ui: { setWidget: vi.fn(), setStatus: vi.fn() } };
    for (const [name, handler] of pi.on.mock.calls) if (name === "session_start") await handler({}, ctx);
    expect(bindings[0][2]()).toBe(false);
    expect(menu.install).not.toHaveBeenCalled();
  });

  it("registers tool names Agent, get_subagent_result, steer_subagent", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    const names = pi.registerTool.mock.calls.map((c: any[]) => c[0]?.name);
    expect(names).toContain("Agent");
    expect(names).toContain("get_subagent_result");
    expect(names).toContain("steer_subagent");
    expect(names).toContain("answer_worker_question");
  });

  it("emits subagents:ready after init with RPC auth token", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    expect(pi.events.emit).toHaveBeenCalledWith(
      "subagents:ready",
      expect.objectContaining({
        rpcAuthToken: expect.any(String),
        protocolVersion: expect.any(Number),
      }),
    );
  });

  it("registers message renderer for subagent-notification", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    expect(pi.registerMessageRenderer).toHaveBeenCalledWith(
      "subagent-notification",
      expect.any(Function),
    );
  });

  it("exposes manager via Symbol.for with readonly API", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);

    const key = Symbol.for("pi-subagents:manager");
    const exposed = (globalThis as any)[key];
    expect(exposed).toBeDefined();
    expect(typeof exposed.waitForAll).toBe("function");
    expect(typeof exposed.hasRunning).toBe("function");
    expect(typeof exposed.getRecord).toBe("function");
    expect(typeof exposed.listAgentIds).toBe("function");
  });

  it("exposes hooks via Symbol.for with readonly API", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);

    const key = Symbol.for("pi-subagents:hooks");
    const exposed = (globalThis as any)[key];
    expect(exposed).toBeDefined();
    expect(typeof exposed.getHandlers).toBe("function");
  });

  it("exposes widget-metrics via Symbol.for", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);

    const key = Symbol.for("pi-subagents:widget-metrics");
    const exposed = (globalThis as any)[key];
    expect(exposed).toBeDefined();
    expect(typeof exposed.getSnapshot).toBe("function");
  });

  it("cleanup on session_shutdown removes global registries", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    const widget = vi.mocked(AgentWidget).mock.results.at(-1)?.value as {
      dispose: ReturnType<typeof vi.fn>;
    };

    const shutdownHandlers = (pi.on as any).mock.calls.filter(
      (c: any[]) => c[0] === "session_shutdown",
    );
    expect(shutdownHandlers.length).toBeGreaterThan(0);
    for (const [, handler] of shutdownHandlers) await handler({ reason: "quit" });

    expect((globalThis as any)[Symbol.for("pi-subagents:manager")]).toBeUndefined();
    expect((globalThis as any)[Symbol.for("pi-subagents:hooks")]).toBeUndefined();
    expect(widget.dispose).toHaveBeenCalledOnce();
    const topWidget = vi.mocked(AgentTopWidget).mock.results.at(-1)?.value as {
      dispose: ReturnType<typeof vi.fn>;
    };
    expect(topWidget.dispose).toHaveBeenCalledOnce();
  });

  it("syncs the captured turn-limit baseline with the effective runtime default", async () => {
    const runner = await import("../src/agent-runner.js");
    const settings = await import("../src/settings.js");
    vi.mocked(runner.getDefaultMaxTurns).mockReturnValue(30);
    const tracker = {
      syncBaseline: vi.fn(),
      onSettingsChanged: vi.fn(),
      baseline: vi.fn(() => ({})),
    };
    vi.mocked(settings.createCapturedLimitNoticeTracker).mockReturnValueOnce(tracker);
    await extensionInit(buildPiMock());
    expect(tracker.syncBaseline).toHaveBeenCalledWith(
      expect.objectContaining({ defaultMaxTurns: 30 }),
    );
  });

  it("registers session_start handler", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    const calls = (pi.on as any).mock.calls.filter((c: any[]) => c[0] === "session_start");
    // Runtime, widgets, slash menu, /agent, todo, permission gate and workflow
    // source capture; plus bounded Bash bind, slow-call progress host bind,
    // background-task session bind and trusted desktop-owner tracking.
    // Workflow entry reset and operation compatibility also bind on start.
    // Catalog hooks are mocked.
    expect(calls.length).toBe(14);
  });

  it("starts with global settings only when persistent denial supersedes cached host trust", async () => {
    const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { ProjectTrustStore } = await import("@earendil-works/pi-coding-agent");
    const { applyAndEmitLoaded } = await import("../src/settings.js");
    const { isProjectRootTrusted } = await import("../src/project-trust.js");
    const root = mkdtempSync(join(tmpdir(), "forge-startup-trust-"));
    const cwd = join(root, "project");
    const pi = buildPiMock();
    const ctx = { cwd, isProjectTrusted: () => true, sessionManager: { getSessionId: () => "denied" } };
    try {
      mkdirSync(cwd);
      vi.stubEnv("PI_CODING_AGENT_DIR", root);
      vi.stubEnv("PI_FORGE_DATA_DIR", join(root, "data"));
      new ProjectTrustStore(root).set(cwd, false);
      await extensionInit(pi);
      // Stop after settings application, before opening a persistent SQLite ledger.
      const { reloadCustomAgents } = await import("../src/agent-registry.js");
      vi.mocked(reloadCustomAgents).mockRejectedValueOnce(new Error("stop before ledger"));
      for (const [name, handler] of pi.on.mock.calls) if (name === "session_start") await handler({}, ctx);
      expect(applyAndEmitLoaded).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), cwd, { projectTrusted: false });
      expect(isProjectRootTrusted(cwd)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("denies Forge diagnostics and recovery after persistent trust revocation", async () => {
    const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { ProjectTrustStore } = await import("@earendil-works/pi-coding-agent");
    const root = mkdtempSync(join(tmpdir(), "forge-recovery-trust-"));
    const cwd = join(root, "project");
    const pi = buildPiMock();
    const ctx = {
      cwd,
      hasUI: true,
      isProjectTrusted: () => true,
      sessionManager: { getSessionId: () => "revoked-session" },
      ui: { notify: vi.fn(), confirm: vi.fn(async () => true) },
    };
    try {
      mkdirSync(cwd);
      vi.stubEnv("PI_CODING_AGENT_DIR", root);
      vi.stubEnv("PI_FORGE_DATA_DIR", join(root, "data"));
      const trust = new ProjectTrustStore(root);
      trust.set(cwd, true);
      await extensionInit(pi);
      const { reloadCustomAgents } = await import("../src/agent-registry.js");
      vi.mocked(reloadCustomAgents).mockRejectedValueOnce(new Error("stop before ledger"));
      for (const [name, handler] of pi.on.mock.calls) if (name === "session_start") await handler({}, ctx);

      const forge = pi.registerCommand.mock.calls.find(([name]) => name === "forge")?.[1] as { handler: (args: string, ctx: typeof ctx) => Promise<void> } | undefined;
      expect(forge).toBeDefined();
      ctx.ui.notify.mockClear();
      trust.set(cwd, false);

      for (const args of ["status", "recovery plan", "recovery writer dispatch-1 evidence", "recovery control old-owner 1 evidence"]) {
        await forge!.handler(args, ctx);
      }

      expect(ctx.ui.notify).toHaveBeenCalledTimes(4);
      for (const [message, level] of ctx.ui.notify.mock.calls) {
        expect(level).toBe("error");
        expect(message).toBe("Forge diagnostics and recovery require a trusted current owner session");
      }
      expect(ctx.ui.confirm).not.toHaveBeenCalled();
    } finally {
      for (const [name, handler] of pi.on.mock.calls) if (name === "session_shutdown") await handler({ reason: "quit" });
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("binds widget UI context on session_start", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    const widget = vi.mocked(AgentWidget).mock.results.at(-1)?.value as {
      setUICtx: ReturnType<typeof vi.fn>;
      ensureTimer: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
    const uiCtx = { setWidget: vi.fn(), setStatus: vi.fn() };
    const ctx = { ui: uiCtx };

    const sessionStartHandlers = (pi.on as any).mock.calls
      .filter((c: any[]) => c[0] === "session_start")
      .map((c: any[]) => c[1]);
    expect(sessionStartHandlers.length).toBeGreaterThanOrEqual(1);

    for (const handler of sessionStartHandlers) await handler({}, ctx);

    expect(widget.setUICtx).toHaveBeenCalledWith(uiCtx);
    expect(widget.ensureTimer).toHaveBeenCalledOnce();
    expect(widget.update).toHaveBeenCalled();
    const topWidget = vi.mocked(AgentTopWidget).mock.results.at(-1)?.value as {
      setUICtx: ReturnType<typeof vi.fn>;
      ensureTimer: ReturnType<typeof vi.fn>;
      update: ReturnType<typeof vi.fn>;
    };
    expect(topWidget.setUICtx).toHaveBeenCalledWith(uiCtx);
    expect(topWidget.ensureTimer).toHaveBeenCalledOnce();
    expect(topWidget.update).toHaveBeenCalled();
  });

  it("does not tear down the session before a switch can be cancelled", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    const calls = (pi.on as any).mock.calls.filter((c: any[]) => c[0] === "session_before_switch");
    // Desktop registers its own handler and /agent adds a completion-snapshot
    // invalidation handler; slow-call progress releases its per-session host
    // and background tasks stop on switch, and trusted desktop-owner tracking
    // clears the departing owner. The original orchestrator must not add
    // destructive pre-switch cleanup. Real cancellation is covered by RPC.
    expect(calls).toHaveLength(7);
  });

  it("registers session_shutdown handler", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    const calls = (pi.on as any).mock.calls.filter((c: any[]) => c[0] === "session_shutdown");
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  it("registers tool_execution_start handler", async () => {
    const pi = buildPiMock();
    await extensionInit(pi);
    const calls = (pi.on as any).mock.calls.filter((c: any[]) => c[0] === "tool_execution_start");
    // Original handler plus slow-call progress for Forge grep/find.
    expect(calls.length).toBe(2);
  });

  it("observes delivery without charging a Goal or waking on an unbound turn_end", async () => {
    const pi = buildPiMock();
    const observe = vi.spyOn(AgentManager.prototype, "observeDelivery").mockImplementation(() => {});
    await extensionInit(pi);
    const calls = (pi.on as any).mock.calls.filter((c: any[]) => c[0] === "turn_end");
    // Goal accounting, delivery observation, and todo widget refresh.
    expect(calls).toHaveLength(3);
    const workflow = workflowCapture.current;
    const goal = { maxMinutes: 60, elapsedMinutes: 0, maxTurns: 10, turnsUsed: 0, noProgress: 0, description: "test", checks: [{ kind: "contains", file: "x", text: "y" }], startedAt: 1000, authorization: "" };
    goal.authorization = goalDigest(goal);
    workflow.bind({ session: "session-a", object: "goal-a", generation: 0, mode: "solo", paused: false, stopped: false, goal, consumed: [] });
    const result = { role: "toolResult", toolCallId: "call-1", toolName: "write", isError: false };
    const event = { messageEntryId: "turn-1", toolResults: [result] };
    const ctx = { sessionManager: { getSessionId: () => "session-a" } };
    for (const [, handler] of calls) await handler(event, ctx);
    expect(observe).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledWith(result);
    expect(workflow.getState("session-a", "goal-a").goal.turnsUsed).toBe(0);
    expect(workflow.getState("session-a", "goal-a").goal.lastTurnId).toBeUndefined();
    expect(workflow.getState("session-a", "goal-a").goal?.progressSinceSettlement).toBeFalsy();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    for (const [, handler] of calls) await handler(event, ctx);
    expect(workflow.getState("session-a", "goal-a").goal.turnsUsed).toBe(0);
    expect(workflow.getState("session-a", "goal-a").goal.lastTurnId).toBeUndefined();
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });
});
