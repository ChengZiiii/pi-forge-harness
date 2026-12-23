/**
 * Unit tests for the inline Background agent reporting submenu (three JOIN
 * choices only).
 *
 * Legacy orchestrationMode is read-only compatibility: it is not offered,
 * not written back, and forged ORCH values do nothing. The legacy persisted
 * defaultJoinMode "group" is only DISPLAYED as smart and re-picking smart
 * writes nothing (no migration, no unrelated write-back).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-ai", () => ({}));
vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: vi.fn(() => process.env.PI_CODING_AGENT_DIR),
  ProjectTrustStore: class { get() { return null; } },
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

const REPORT_LABELS: Record<string, string> = {
  smart: "Background agent reporting: smart — Automatic grouping",
  async: "Background agent reporting: async — Individual notifications",
  group: "Background agent reporting: group — always group background agents",
  swarm: "Background agent reporting: swarm — Dynamic group",
};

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

  it("surfaces only the three reporting modes with the current marker and no group/ORCH entries", async () => {
    const ctx = fakeCtx(projectDir, []);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    const [prompt, options] = ctx.ui.select.mock.calls[0];
    expect(prompt).toBe("Background agent reporting");
    expect(options).toHaveLength(3);
    expect(options).toContain(`${REPORT_LABELS.smart} ◀ current`);
    expect(options).toContain(REPORT_LABELS.async);
    expect(options).toContain(REPORT_LABELS.swarm);
    const joined = options.join("\n");
    expect(joined).not.toContain("ORCH");
    expect(joined).not.toContain(": group");
    expect(setters.setDefaultJoinMode).not.toHaveBeenCalled();
  });

  it("marks a stored legacy group as smart without listing or migrating it", async () => {
    setDefaultJoinMode("group");
    const ctx = fakeCtx(projectDir, [`${REPORT_LABELS.smart} ◀ current`, undefined]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    const [prompt, options] = ctx.ui.select.mock.calls[0];
    expect(prompt).toBe("Background agent reporting");
    // Legacy group is displayed as the smart row's current marker…
    expect(options).toContain(`${REPORT_LABELS.smart} ◀ current`);
    expect(options.join("\n")).not.toContain(": group");
    // …and re-picking the marked smart row writes nothing.
    expect(setters.setDefaultJoinMode).not.toHaveBeenCalled();
    expect(pi.events.emit).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("Reporting mode already smart.", "info");
    expect(getDefaultJoinMode()).toBe("group");
  });

  it("switching away from a stored legacy group persists only the new JOIN value", async () => {
    setDefaultJoinMode("group");
    const ctx = fakeCtx(projectDir, [REPORT_LABELS.swarm, undefined]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(setters.setDefaultJoinMode).toHaveBeenCalledTimes(1);
    expect(setters.setDefaultJoinMode).toHaveBeenCalledWith("swarm");
    expect(getDefaultJoinMode()).toBe("swarm");
    expect(pi.events.emit).toHaveBeenCalledWith(
      "subagents:settings_changed",
      expect.objectContaining({ persisted: true }),
    );
    const written = JSON.parse(readFileSync(join(projectDir, ".pi", "forgeharness.json"), "utf-8"));
    expect(written.defaultJoinMode).toBe("swarm");
    expect(written.group).toBeUndefined();
    expect(ctx.ui.notify).toHaveBeenCalledWith("Background agent reporting set to swarm", "info");
  });

  it("calls setDefaultJoinMode once and persists to the canonical project file", async () => {
    setDefaultJoinMode("smart");
    const ctx = fakeCtx(projectDir, [REPORT_LABELS.swarm, undefined]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(setters.setDefaultJoinMode).toHaveBeenCalledTimes(1);
    expect(setters.setDefaultJoinMode).toHaveBeenCalledWith("swarm");
    expect(getDefaultJoinMode()).toBe("swarm");
    expect(pi.events.emit).toHaveBeenCalledWith(
      "subagents:settings_changed",
      expect.objectContaining({ persisted: true }),
    );
    const written = JSON.parse(readFileSync(join(projectDir, ".pi", "forgeharness.json"), "utf-8"));
    expect(written.defaultJoinMode).toBe("swarm");
    expect(ctx.ui.notify).toHaveBeenCalledWith("Background agent reporting set to swarm", "info");
  });

  it("preserves legacy orchestrationMode without writing it back", async () => {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(join(projectDir, ".pi", "forgeharness.json"), JSON.stringify({ orchestrationMode: "crew", defaultJoinMode: "smart" }), "utf8");
    const ctx = fakeCtx(projectDir, [REPORT_LABELS.swarm, undefined]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    const written = JSON.parse(readFileSync(join(projectDir, ".pi", "forgeharness.json"), "utf-8"));
    expect(written.defaultJoinMode).toBe("swarm");
    expect(written.orchestrationMode).toBe("crew");
    expect(getOrchestrationMode()).toBe("auto");
  });

  it("browse and re-pick of a legacy group project writes nothing and keeps files byte-identical", async () => {
    const globalDir = mkdtempSync(join(tmpdir(), "pi-coord-global-"));
    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = globalDir;
    try {
      mkdirSync(join(projectDir, ".pi"), { recursive: true });
      const projectFile = join(projectDir, ".pi", "forgeharness.json");
      const legacyBytes = JSON.stringify(
        { maxConcurrent: 4, defaultJoinMode: "group", orchestrationMode: "crew" },
        null,
        2,
      );
      writeFileSync(projectFile, legacyBytes, "utf8");
      setDefaultJoinMode("group");
      const ctx = fakeCtx(projectDir, [`${REPORT_LABELS.smart} ◀ current`, undefined]);
      const pi = fakePi();
      const { getters, setters } = fakeAccessors();

      await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

      expect(setters.setDefaultJoinMode).not.toHaveBeenCalled();
      expect(readFileSync(projectFile, "utf8")).toBe(legacyBytes);
      expect(existsSync(join(globalDir, "forgeharness.json"))).toBe(false);
      expect(getDefaultJoinMode()).toBe("group");
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(globalDir, { recursive: true, force: true });
    }
  });

  it("explicitly switching from legacy group writes only defaultJoinMode to the project file", async () => {
    const globalDir = mkdtempSync(join(tmpdir(), "pi-coord-global-"));
    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = globalDir;
    try {
      mkdirSync(join(projectDir, ".pi"), { recursive: true });
      const projectFile = join(projectDir, ".pi", "forgeharness.json");
      writeFileSync(
        projectFile,
        JSON.stringify({ maxConcurrent: 4, defaultJoinMode: "group", orchestrationMode: "crew" }),
        "utf8",
      );
      setDefaultJoinMode("group");
      const ctx = fakeCtx(projectDir, [REPORT_LABELS.swarm, undefined]);
      const pi = fakePi();
      const { getters, setters } = fakeAccessors();

      await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

      expect(setters.setDefaultJoinMode).toHaveBeenCalledWith("swarm");
      expect(JSON.parse(readFileSync(projectFile, "utf8"))).toEqual({
        maxConcurrent: 4,
        defaultJoinMode: "swarm",
        orchestrationMode: "crew",
      });
      expect(existsSync(join(globalDir, "forgeharness.json"))).toBe(false);
    } finally {
      process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      rmSync(globalDir, { recursive: true, force: true });
    }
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
    expect(ctx.ui.notify).toHaveBeenCalledWith("Unexpected reporting option — please select again.", "warning");
    expect(pi.events.emit).not.toHaveBeenCalled();
    expect(ctx.ui.select).toHaveBeenCalledTimes(2);
  });

  it("skips the setter when the user picks the current reporting mode", async () => {
    setDefaultJoinMode("smart");
    const ctx = fakeCtx(projectDir, [
      `${REPORT_LABELS.smart} ◀ current`,
      undefined,
    ]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(setters.setDefaultJoinMode).not.toHaveBeenCalled();
    expect(pi.events.emit).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("Reporting mode already smart.", "info");
  });

  it("returns after a successful reporting-mode choice without reopening the picker", async () => {
    setDefaultJoinMode("smart");
    const ctx = fakeCtx(projectDir, [
      REPORT_LABELS.swarm,
      REPORT_LABELS.async,
    ]);
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    expect(getDefaultJoinMode()).toBe("swarm");
    expect(pi.events.emit).toHaveBeenCalledTimes(1);
  });

  it("rejects a stale reporting label after a language switch during selection", async () => {
    setDefaultJoinMode("smart");
    const ctx = fakeCtx(projectDir, []);
    ctx.ui.select.mockImplementationOnce(async () => {
      setLanguage("zh");
      return REPORT_LABELS.swarm;
    });
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();

    await showCoordinationMenu(ctx as any, pi as any, fakeManager(), getters, setters);

    expect(setters.setDefaultJoinMode).not.toHaveBeenCalled();
    expect(pi.events.emit).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "warning");
    expect(ctx.ui.select).toHaveBeenCalledTimes(2);
  });

  it("accepts all three reporting modes", async () => {
    const pi = fakePi();
    const { getters, setters } = fakeAccessors();
    const labels: Record<string, string> = {
      async: REPORT_LABELS.async,
      swarm: REPORT_LABELS.swarm,
      smart: REPORT_LABELS.smart,
    };
    for (const mode of ["async", "swarm", "smart"] as const) {
      setDefaultJoinMode(mode === "smart" ? "async" : "smart");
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
    expect(prompt).toBe("后台代理结果汇报方式");
    expect(options).toContain("后台代理结果汇报方式：smart — 自动汇总 ◀ 当前");
    expect(options.join("\n")).not.toContain("ORCH");
  });
});
