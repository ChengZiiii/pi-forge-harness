/**
 * Unit tests for the inline Coordination submenu (JOIN mode only).
 *
 * Legacy orchestrationMode is read-only compatibility: it is not offered,
 * not written back, and forged ORCH values do nothing.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-ai", () => ({}));
vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: vi.fn(() => "/tmp/pi-coordination-test-agent-dir"),
  defineTool: <T>(tool: { name: string } & T) => tool,
}));
vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(async () => ""),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(
      message: string,
      public readonly code: string,
      public readonly context?: Record<string, unknown>,
    ) {
      super(message);
      this.name = "AgentRunnerError";
    }
  },
  normalizeMaxTurns: (n: number | undefined) => (n === 0 ? undefined : n),
  getDefaultMaxTurns: () => undefined,
}));
vi.mock("../src/worktree.js", () => ({}));
vi.mock("../src/logger.js", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../src/hooks.js", () => ({ hookRegistry: { register: vi.fn() } }));
vi.mock("../src/custom-agents.js", () => ({ customAgents: new Map() }));
vi.mock("../src/output-file.js", () => ({}));

import type { AgentManager } from "../src/agent-manager.js";
import { getDefaultJoinMode, getOrchestrationMode, setDefaultJoinMode, setOrchestrationMode } from "../src/agent-registry.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";
import type { SettingsGetters, SettingsSetters } from "../src/settings.js";
import { showCoordinationMenu } from "../src/ui/settings-menu.js";

function fakeManager(): AgentManager {
  return {
    getMaxConcurrent: () => 8,
    getPerAgentTokenLimit: () => 0,
    getSessionLimits: () => ({ maxAgentsPerSession: undefined, maxTotalTurnsPerSession: undefined }),
    getSessionMaxSpawns: () => 100,
    getSessionMaxTurns: () => 1000,
    getGroupJoinMode: () => "smart",
  } as unknown as AgentManager;
}

function fakeAccessors(): { getters: SettingsGetters; setters: SettingsSetters } {
  return {
    getters: {
      getDefaultMaxTurns: () => 50,
      getGraceTurns: () => 3,
      getMaxEndHookRevisions: () => 0,
      getDefaultJoinMode: () => getDefaultJoinMode(),
      isSchedulingEnabled: () => true,
      isComputerUseEnabled: () => false,
    },
    setters: {
      setDefaultMaxTurns: vi.fn(),
      setGraceTurns: vi.fn(),
      setMaxEndHookRevisions: vi.fn(),
      setDefaultJoinMode: vi.fn((m) => setDefaultJoinMode(m)),
      setSchedulingEnabled: vi.fn(),
      setComputerUseEnabled: vi.fn(),
      setLanguage: vi.fn(),
    },
  };
}

function fakeCtx(projectDir: string, plannedSelections: Array<string | undefined>) {
  const select = vi.fn(async () => plannedSelections.shift());
  const notify = vi.fn();
  return {
    cwd: projectDir,
    isProjectTrusted: () => true,
    ui: {
      select,
      input: vi.fn(async () => undefined),
      notify,
      editor: vi.fn(async () => undefined),
    },
  };
}

function fakePi() {
  return { events: { emit: vi.fn() } };
}

describe("showCoordinationMenu", () => {
  let projectDir: string;
  let originalAgentDirEnv: string | undefined;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-coord-menu-"));
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = projectDir;
    resetLanguage();
    setOrchestrationMode("auto");
    setDefaultJoinMode("smart");
  });

  afterEach(() => {
    resetLanguage();
    if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("surfaces only the four JOIN modes with the current marker and no ORCH entries", async () => {
    const ctx = fakeCtx(projectDir, []);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    const [prompt, options] = ctx.ui.select.mock.calls[0];
    expect(prompt).toBe("Coordination (join mode)");
    expect(options).toHaveLength(4);
    expect(options).toContain("JOIN: smart — auto-group 2+ agents in the same turn (default) ◀ current");
    expect(options).toContain("JOIN: async — always notify individually");
    expect(options).toContain("JOIN: group — always group background agents");
    expect(options).toContain("JOIN: swarm — dynamic collaborative group (agents can join at runtime)");
    expect(options.join("\n")).not.toContain("ORCH");
    expect(setters.setDefaultJoinMode).not.toHaveBeenCalled();
  });

  it("calls setDefaultJoinMode once and persists to the canonical project file", async () => {
    setDefaultJoinMode("smart");
    const ctx = fakeCtx(projectDir, ["JOIN: group — always group background agents", undefined]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(setters.setDefaultJoinMode).toHaveBeenCalledTimes(1);
    expect(setters.setDefaultJoinMode).toHaveBeenCalledWith("group");
    expect(getDefaultJoinMode()).toBe("group");
    expect(pi.events.emit).toHaveBeenCalledWith(
      "subagents:settings_changed",
      expect.objectContaining({ persisted: true }),
    );
    const written = JSON.parse(readFileSync(join(projectDir, ".pi", "forgeharness.json"), "utf-8"));
    expect(written.defaultJoinMode).toBe("group");
    expect(ctx.ui.notify).toHaveBeenCalledWith("Join mode set to group", "info");
  });

  it("preserves legacy orchestrationMode without writing it back", async () => {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(join(projectDir, ".pi", "forgeharness.json"), JSON.stringify({ orchestrationMode: "crew", defaultJoinMode: "smart" }), "utf8");
    const ctx = fakeCtx(projectDir, ["JOIN: swarm — dynamic collaborative group (agents can join at runtime)", undefined]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    const written = JSON.parse(readFileSync(join(projectDir, ".pi", "forgeharness.json"), "utf-8"));
    expect(written.defaultJoinMode).toBe("swarm");
    expect(written.orchestrationMode).toBe("crew");
    expect(getOrchestrationMode()).toBe("auto");
  });

  it("ignores forged ORCH responses and warns without mutating", async () => {
    const ctx = fakeCtx(projectDir, [
      "ORCH: crew — legacy value (read-only; use a Crew workflow for multi-role work)",
      undefined,
    ]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(setters.setDefaultJoinMode).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("Unexpected coordination option — please select again.", "warning");
    expect(pi.events.emit).not.toHaveBeenCalled();
    expect(ctx.ui.select).toHaveBeenCalledTimes(2);
  });

  it("skips the setter when the user picks the current JOIN mode", async () => {
    setDefaultJoinMode("smart");
    const ctx = fakeCtx(projectDir, [
      "JOIN: smart — auto-group 2+ agents in the same turn (default) ◀ current",
      undefined,
    ]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(setters.setDefaultJoinMode).not.toHaveBeenCalled();
    expect(pi.events.emit).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("Join mode already smart.", "info");
  });

  it("re-reads the active mode on each loop iteration", async () => {
    setDefaultJoinMode("smart");
    const ctx = fakeCtx(projectDir, [
      "JOIN: group — always group background agents",
      "JOIN: async — always notify individually",
      undefined,
    ]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(ctx.ui.select).toHaveBeenCalledTimes(3);
    const first = ctx.ui.select.mock.calls[0][1] as string[];
    const second = ctx.ui.select.mock.calls[1][1] as string[];
    expect(first).toContain("JOIN: smart — auto-group 2+ agents in the same turn (default) ◀ current");
    expect(second).toContain("JOIN: group — always group background agents ◀ current");
    expect(second).not.toContain("JOIN: smart — auto-group 2+ agents in the same turn (default) ◀ current");
    expect(getDefaultJoinMode()).toBe("async");
    expect(pi.events.emit).toHaveBeenCalledTimes(2);
  });

  it("accepts all four JOIN modes", async () => {
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();
    const labels: Record<string, string> = {
      smart: "JOIN: smart — auto-group 2+ agents in the same turn (default)",
      async: "JOIN: async — always notify individually",
      group: "JOIN: group — always group background agents",
      swarm: "JOIN: swarm — dynamic collaborative group (agents can join at runtime)",
    };
    for (const mode of ["async", "group", "swarm", "smart"] as const) {
      setDefaultJoinMode(mode === "smart" ? "group" : "smart");
      const ctx = fakeCtx(projectDir, [labels[mode], undefined]);
      await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);
      expect(setters.setDefaultJoinMode).toHaveBeenLastCalledWith(mode);
    }
  });

  it("renders Chinese labels when language is zh", async () => {
    setLanguage("zh");
    const ctx = fakeCtx(projectDir, []);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    const [prompt, options] = ctx.ui.select.mock.calls[0];
    expect(prompt).toBe("协作（汇合模式）");
    expect(options).toContain("汇合：smart — 同一轮中 2 个及以上代理自动汇合（默认） ◀ 当前");
    expect(options.join("\n")).not.toContain("ORCH");
  });
});
