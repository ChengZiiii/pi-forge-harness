import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/forge/compaction-settings.js", () => ({
  showCompactionSettingsMenu: vi.fn(async () => {}),
}));

import { AgentManager } from "../src/agent-manager.js";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { currentTrust } from "../src/current-trust.js";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { clearSessionPermissionState, setSessionPermissionOverride } from "../src/forge/permission-mode.js";
import { showCompactionSettingsMenu } from "../src/forge/compaction-settings.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";
import type { SettingsGetters, SettingsSetters } from "../src/settings.js";
import { showSettings } from "../src/ui/settings-menu.js";
import { buildSettingsSnapshot } from "../src/ui/settings-snapshot.js";
import {
  buildSettingEntries,
  groupMenuLabel,
  SETTINGS_GROUPS,
  SETTINGS_GROUP_SCOPES,
} from "../src/ui/settings-schema.js";

function fakeManager(overrides: Record<string, unknown> = {}): AgentManager {
  return {
    getMaxConcurrent: () => 8,
    setMaxConcurrent: vi.fn(),
    getPerAgentTokenLimit: () => 0,
    getSessionLimits: () => ({ maxAgentsPerSession: undefined, maxTotalTurnsPerSession: undefined }),
    setSessionLimits: vi.fn(),
    getSessionMaxSpawns: () => 100,
    getSessionMaxTurns: () => 1000,
    getGroupJoinMode: () => "smart",
    ...overrides,
  } as unknown as AgentManager;
}

function fakeCtx(
  projectDir: string,
  selections: Array<string | undefined>,
  options: {
    inputs?: Array<string | undefined>;
    sessionId?: string;
    trusted?: boolean;
  } = {},
) {
  const select = vi.fn(async () => selections.shift());
  const input = vi.fn(async () => options.inputs?.shift());
  const notify = vi.fn();
  const ctx: any = {
    cwd: projectDir,
    isProjectTrusted: () => options.trusted ?? true,
    sessionManager: options.sessionId ? { getSessionId: () => options.sessionId } : undefined,
    ui: {
      select,
      input,
      editor: vi.fn(async () => undefined),
      notify,
    },
  };
  return ctx;
}

function fakeAccessors(): { getters: SettingsGetters; setters: SettingsSetters } {
  let computerUse = false;
  let language: "en" | "zh" = "en";
  let scheduling = true;
  return {
    getters: {
      getDefaultMaxTurns: () => 50,
      getGraceTurns: () => 3,
      getMaxEndHookRevisions: () => 0,
      getDefaultJoinMode: () => "smart",
      isSchedulingEnabled: () => scheduling,
      isComputerUseEnabled: () => computerUse,
      getLanguage: () => language,
    },
    setters: {
      setDefaultMaxTurns: vi.fn(),
      setGraceTurns: vi.fn(),
      setMaxEndHookRevisions: vi.fn(),
      setDefaultJoinMode: vi.fn(),
      setSchedulingEnabled: vi.fn((value: boolean) => { scheduling = value; }),
      setComputerUseEnabled: vi.fn((value: boolean) => { computerUse = value; }),
      setLanguage: vi.fn((value: "en" | "zh") => { language = value; }),
    },
  };
}

const noopSubmenus = {
  openCoordination: vi.fn(async () => {}),
  openCompression: vi.fn(async () => {}),
  openCompaction: vi.fn(async () => {}),
  openPermissionMode: vi.fn(async () => {}),
};

describe("grouped settings menu", () => {
  let projectDir: string;
  let originalAgentDirEnv: string | undefined;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-grouped-menu-"));
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = projectDir;
    resetLanguage();
    vi.mocked(showCompactionSettingsMenu).mockClear();
  });

  afterEach(() => {
    resetLanguage();
    if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("exposes the 27 grouped entries with scope markers and no free-models toggle", () => {
    const entries = buildSettingEntries(noopSubmenus);
    expect(entries).toHaveLength(27);
    expect(entries.filter((entry) => entry.id === "freeModelsOnly")).toHaveLength(0);

    const byGroup = Object.fromEntries(
      SETTINGS_GROUPS.map((group) => [group, entries.filter((entry) => entry.group === group).map((entry) => entry.id)]),
    );
    expect(byGroup).toEqual({
      general: ["language"],
      permissionsDesktop: ["permissionMode", "computerUse", "progressiveToolDisclosure", "workflowAutoStart", "allowCrewFromChat", "allowSwarmFromChat", "allowDynamicFromChat"],
      concurrency: ["concurrency.agent", "concurrency.crew", "concurrency.swarm", "concurrency.dynamic"],
      contextCompression: ["contextCompaction"],
      subagentRuns: [
        "sessionLimits",
        "defaultMaxTurns",
        "graceTurns",
        "coordination",
        "perAgentTokenLimit",
        "scheduling",
      ],
      interfaceDisplay: ["motionProfile", "uiStyle", "showActivityStream", "showTokenUsage", "showTurnProgress"],
      advanced: ["endHookRevisions", "dashboardRefresh", "promptCompression"],
    });

    expect(SETTINGS_GROUP_SCOPES).toEqual({
      general: "global",
      permissionsDesktop: "layered",
      concurrency: "layered",
      contextCompression: "global",
      subagentRuns: "project",
      interfaceDisplay: "project",
      advanced: "project",
    });
    expect(groupMenuLabel("general")).toBe("General (global)");
    expect(groupMenuLabel("subagentRuns")).toBe("Subagent runs (project)");
    const computerUse = entries.find((entry) => entry.id === "computerUse");
    expect(computerUse?.label({ getters: fakeAccessors().getters } as any)).toContain("global");
    setLanguage("zh");
    expect(computerUse?.label({ getters: fakeAccessors().getters } as any)).toContain("全局");
    expect(groupMenuLabel("general")).toBe("通用（全局）");
    expect(groupMenuLabel("advanced")).toBe("高级设置（项目）");
    const preference = entries.find((entry) => entry.id === "progressiveToolDisclosure");
    expect(preference?.label({ getters: fakeAccessors().getters } as any)).toContain("偏好关闭");
    expect(buildSettingsSnapshot(fakeManager(), fakeAccessors().getters).progressiveToolDisclosure).toBe(false);
  });

  it("saves progressive disclosure only as a global preference without enabling the current runtime", async () => {
    const { getters, setters } = fakeAccessors();
    const entries = buildSettingEntries(noopSubmenus);
    const label = entries.find((entry) => entry.id === "progressiveToolDisclosure")?.label({ getters, setters } as any);
    expect(label).toContain("preference off");
    const ctx = fakeCtx(projectDir, [
      "Permissions & access control (session / trusted project / global)",
      label,
      undefined,
      undefined,
    ]);
    const emit = vi.fn();

    await showSettings(ctx as any, fakeManager(), { events: { emit } } as any, {} as any, getters, setters);

    expect(JSON.parse(readFileSync(join(projectDir, "forgeharness.json"), "utf8"))).toEqual({
      progressiveToolDisclosure: true,
    });
    expect(existsSync(join(projectDir, ".pi", "forgeharness.json"))).toBe(false);
    expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
      settings: { progressiveToolDisclosure: true },
      persisted: true,
    });
    expect(buildSettingsSnapshot(fakeManager(), getters).progressiveToolDisclosure).toBe(false);
  });

  it("shows three independent global workflow-origin toggles with bilingual choice labels", async () => {
    const { getters, setters } = fakeAccessors();
    const entries = buildSettingEntries(noopSubmenus);
    const workflowEntries = entries.filter((entry) => entry.id.startsWith("allow") && entry.id.endsWith("FromChat"));
    expect(workflowEntries.map((entry) => entry.id)).toEqual([
      "allowCrewFromChat", "allowSwarmFromChat", "allowDynamicFromChat",
    ]);
    for (const entry of workflowEntries) {
      const label = entry.label({ getters, setters } as any);
      expect(label).toContain("allow chat initiation");
      expect(label).toContain("global");
    }
    writeFileSync(join(projectDir, "forgeharness.json"), JSON.stringify({
      allowCrewFromChat: false, allowSwarmFromChat: false, allowDynamicFromChat: false,
    }));
    setLanguage("zh");
    for (const entry of workflowEntries) {
      expect(entry.label({ getters, setters } as any)).toContain("仅命令发起");
    }
    rmSync(join(projectDir, "forgeharness.json"));
    const crew = workflowEntries[0].label({ getters, setters } as any);
    const ctx = fakeCtx(projectDir, [
      "权限与访问控制（会话 / 可信项目 / 全局）",
      crew,
      undefined,
      undefined,
    ]);
    const emit = vi.fn();
    await showSettings(ctx, fakeManager(), { events: { emit } } as any, {} as any, getters, setters);
    expect(JSON.parse(readFileSync(join(projectDir, "forgeharness.json"), "utf8"))).toEqual({
      allowCrewFromChat: false,
    });
    expect(existsSync(join(projectDir, ".pi", "forgeharness.json"))).toBe(false);
    expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
      settings: { allowCrewFromChat: false }, persisted: true,
    });
  });

  it("rejects a workflow toggle selection when its persisted value changes while the page is open", async () => {
    const { getters, setters } = fakeAccessors();
    const ctx = fakeCtx(projectDir, []);
    let round = 0;
    ctx.ui.select.mockImplementation(async (_title: string, labels: string[]) => {
      round++;
      if (round === 1) return groupMenuLabel("permissionsDesktop");
      if (round === 2) {
        const oldChoice = labels.find((label) => label.includes("Crew") && label.includes("allow chat initiation"));
        expect(oldChoice).toBeDefined();
        writeFileSync(join(projectDir, "forgeharness.json"), JSON.stringify({ allowCrewFromChat: false }));
        return oldChoice;
      }
      return undefined;
    });
    const emit = vi.fn();
    await showSettings(ctx, fakeManager(), { events: { emit } } as any, {} as any, getters, setters);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Invalid settings option"), "warning");
    expect(JSON.parse(readFileSync(join(projectDir, "forgeharness.json"), "utf8"))).toEqual({ allowCrewFromChat: false });
    expect(emit).not.toHaveBeenCalled();
  });

  it("reads concurrency once per page and again after selection before rejecting stale values", async () => {
    const { getters, setters } = fakeAccessors();
    const ctx = fakeCtx(projectDir, []);
    let value = 2, round = 0;
    const view = () => ({ effective: value, source: "session" as const, explicit: { session: value }, inherited: { session: 8, project: 8, global: 8 } });
    const readPage = vi.fn(() => ({ agent: view(), crew: view(), swarm: view(), dynamic: view() }));
    const read = vi.fn(() => view());
    const write = vi.fn();
    ctx.ui.select.mockImplementation(async (_title: string, labels: string[]) => {
      round++;
      if (round === 1) return groupMenuLabel("concurrency");
      if (round === 2) { value = 3; return labels[0]; }
      return undefined;
    });
    await showSettings(ctx, fakeManager(), { events: { emit: vi.fn() } } as any, {} as any, getters, setters, { concurrency: { readPage, read, write } });
    expect(readPage).toHaveBeenCalledTimes(3);
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Invalid settings option"), "warning");
  });

  it("opens Context compaction directly without an empty one-item page", async () => {
    const ctx = fakeCtx(projectDir, ["Context compaction (global)"]);
    const { getters, setters } = fakeAccessors();
    const pi = { events: { emit: vi.fn() } };

    await showSettings(ctx as any, fakeManager(), pi as any, {} as any, getters, setters);

    expect(showCompactionSettingsMenu).toHaveBeenCalledTimes(1);
    const selectTitles = ctx.ui.select.mock.calls.map((call) => call[0]);
    expect(selectTitles).toEqual(["Settings", "Settings"]);
  });

  it("redraws the group page after an edit and returns to categories on Esc", async () => {
    const ctx = fakeCtx(projectDir, [
      "Subagent runs (project)",
      "Scheduling (current: enabled)",
      undefined,
      undefined,
    ]);
    const { getters, setters } = fakeAccessors();
    const pi = { events: { emit: vi.fn() } };
    const scheduler = { stop: vi.fn() };

    await showSettings(ctx as any, fakeManager(), pi as any, scheduler as any, getters, setters);

    expect(setters.setSchedulingEnabled).toHaveBeenCalledWith(false);
    expect(scheduler.stop).toHaveBeenCalledTimes(1);
    const selectTitles = ctx.ui.select.mock.calls.map((call) => call[0]);
    // Category -> group page -> group page redraw after edit -> category after Esc.
    expect(selectTitles).toEqual([
      "Settings",
      "Subagent runs (project)",
      "Subagent runs (project)",
      "Settings",
    ]);
    expect(ctx.ui.select.mock.calls[1][1]).toContain("Scheduling (current: enabled)");
    expect(ctx.ui.select.mock.calls[2][1]).toContain("Scheduling (current: disabled)");
  });

  it("rejects a stale group-page response with a warning and performs no write", async () => {
    const ctx = fakeCtx(projectDir, [
      "Subagent runs (project)",
      "stale option from before language switch",
      undefined,
      undefined,
    ]);
    const { getters, setters } = fakeAccessors();
    const pi = { events: { emit: vi.fn() } };
    const scheduler = { stop: vi.fn() };

    await showSettings(ctx as any, fakeManager(), pi as any, scheduler as any, getters, setters);

    expect(setters.setSchedulingEnabled).not.toHaveBeenCalled();
    expect(setters.setLanguage).not.toHaveBeenCalled();
    expect(scheduler.stop).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("Invalid settings option — please select again.", "warning");
    expect(pi.events.emit).not.toHaveBeenCalled();
    expect(existsSync(join(projectDir, ".pi", "forgeharness.json"))).toBe(false);
    expect(ctx.ui.select.mock.calls.map((call) => call[0])).toEqual([
      "Settings",
      "Subagent runs (project)",
      "Subagent runs (project)",
      "Settings",
    ]);
  });

  it("ignores and preserves denied project limits despite cached host trust", async () => {
    const cwd = join(projectDir, "workspace");
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    const file = join(cwd, ".pi", "forgeharness.json");
    const denied = JSON.stringify({ maxAgentsPerSession: 91, maxTotalTurnsPerSession: 92 });
    writeFileSync(file, denied);
    const limits = { maxAgentsPerSession: 5, maxTotalTurnsPerSession: 50 };
    writeFileSync(join(projectDir, "forgeharness.json"), JSON.stringify(limits));
    new ProjectTrustStore(projectDir).set(cwd, false);
    const label = "Session limits (agents: 5 (inherited), turns: 50 (inherited))";
    const ctx = fakeCtx(cwd, ["Subagent runs (project)", label, undefined, undefined], {
      trusted: true, inputs: ["7", "50"],
    });
    const manager = fakeManager({ getSessionLimits: () => limits, setSessionLimits: vi.fn() });
    const { getters, setters } = fakeAccessors();
    const emit = vi.fn();

    await showSettings(ctx, manager, { events: { emit } } as any, {} as any, getters, setters);

    expect(ctx.ui.select.mock.calls[1][1]).toContain(label);
    expect(ctx.ui.input.mock.calls.map((call: string[]) => call[1])).toEqual(["5", "50"]);
    expect(emit).toHaveBeenCalledWith("subagents:settings_changed", expect.objectContaining({ persisted: false }));
    expect(readFileSync(file, "utf8")).toBe(denied);
  });

  it("persists explicit unlimited session limits without materializing inherited keys", async () => {
    writeFileSync(join(projectDir, "forgeharness.json"), JSON.stringify({
      maxAgentsPerSession: 5,
      maxTotalTurnsPerSession: 50,
    }));
    const setSessionLimits = vi.fn();
    const manager = fakeManager({
      getSessionLimits: () => ({ maxAgentsPerSession: 5, maxTotalTurnsPerSession: 50 }),
      setSessionLimits,
    });
    const ctx = fakeCtx(projectDir, [
      "Subagent runs (project)",
      "Session limits (agents: 5 (inherited), turns: 50 (inherited))",
      undefined,
      undefined,
    ], { inputs: ["0", "50"] });
    const { getters, setters } = fakeAccessors();
    const pi = { events: { emit: vi.fn() } };

    await showSettings(ctx as any, manager, pi as any, {} as any, getters, setters);

    expect(setSessionLimits).toHaveBeenCalledWith({
      maxAgentsPerSession: undefined,
      maxTotalTurnsPerSession: 50,
    });
    expect(JSON.parse(readFileSync(join(projectDir, ".pi", "forgeharness.json"), "utf8"))).toEqual({
      maxAgentsPerSession: 0,
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith("Session limits updated", "info");
  });

  it("restores actual inherited budgets when inherit is chosen with a session-only runtime override", async () => {
    writeFileSync(join(projectDir, "forgeharness.json"), JSON.stringify({
      maxAgentsPerSession: 5,
      maxTotalTurnsPerSession: 50,
    }));
    const setSessionLimits = vi.fn();
    const manager = fakeManager({
      // Runtime-only override may differ from the inherited values on disk.
      getSessionLimits: () => ({ maxAgentsPerSession: 9, maxTotalTurnsPerSession: 90 }),
      setSessionLimits,
    });
    const ctx = fakeCtx(projectDir, [
      "Subagent runs (project)",
      "Session limits (agents: 9 (session-only; inherit 5), turns: 90 (session-only; inherit 50))",
      undefined,
      undefined,
    ], { inputs: ["inherit", "inherit"] });
    const { getters, setters } = fakeAccessors();

    await showSettings(ctx as any, manager, { events: { emit: vi.fn() } } as any, {} as any, getters, setters);

    expect(setSessionLimits).toHaveBeenCalledWith({ maxAgentsPerSession: 5, maxTotalTurnsPerSession: 50 });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "Session limits restored from inherited settings for this session; not persisted.",
      "info",
    );
    expect(existsSync(join(projectDir, ".pi", "forgeharness.json"))).toBe(false);
  });

  it("clears only the project session-limit override requested for inheritance", async () => {
    writeFileSync(join(projectDir, "forgeharness.json"), JSON.stringify({
      maxAgentsPerSession: 5,
      maxTotalTurnsPerSession: 50,
    }));
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(join(projectDir, ".pi", "forgeharness.json"), JSON.stringify({
      maxAgentsPerSession: 7,
      maxTotalTurnsPerSession: 70,
    }));
    const setSessionLimits = vi.fn();
    const manager = fakeManager({
      getSessionLimits: () => ({ maxAgentsPerSession: 7, maxTotalTurnsPerSession: 70 }),
      setSessionLimits,
    });
    const ctx = fakeCtx(projectDir, [
      "Subagent runs (project)",
      "Session limits (agents: 7 (project), turns: 70 (project))",
      undefined,
      undefined,
    ], { inputs: ["inherit", "70"] });
    const { getters, setters } = fakeAccessors();
    const pi = { events: { emit: vi.fn() } };

    await showSettings(ctx as any, manager, pi as any, {} as any, getters, setters);

    expect(setSessionLimits).toHaveBeenCalledWith({
      maxAgentsPerSession: 5,
      maxTotalTurnsPerSession: 70,
    });
    expect(JSON.parse(readFileSync(join(projectDir, ".pi", "forgeharness.json"), "utf8"))).toEqual({
      maxTotalTurnsPerSession: 70,
    });
  });

  it("rejects malformed and out-of-range numeric edits before runtime or file mutation", async () => {
    const setMaxConcurrent = vi.fn();
    const setSessionLimits = vi.fn();
    const manager = fakeManager({ setMaxConcurrent, setSessionLimits });
    const { getters, setters } = fakeAccessors();
    const pi = { events: { emit: vi.fn() } };
    const scheduler = { stop: vi.fn() };

    const run = async (entryLabel: string, input: string) => {
      const ctx = fakeCtx(projectDir, [
        "Subagent runs (project)",
        entryLabel,
        undefined,
        undefined,
      ], { inputs: [input] });
      await showSettings(ctx as any, manager, pi as any, scheduler as any, getters, setters);
      return ctx;
    };

    const malformedTurns = await run("Default max turns (current: 50)", "10abc");
    expect(malformedTurns.ui.notify).toHaveBeenCalledWith(
      "Must be 0 (unlimited) or a positive integer up to 10000.",
      "warning",
    );

    const malformedLimits = await run(
      "Session limits (agents: unlimited (inherited), turns: unlimited (inherited))",
      "2abc",
    );
    expect(malformedLimits.ui.input).toHaveBeenCalledTimes(1);
    expect(malformedLimits.ui.notify).toHaveBeenCalledWith(
      'Must be 0 (unlimited), a positive integer up to 10000, blank or "inherit".',
      "warning",
    );

    expect(setMaxConcurrent).not.toHaveBeenCalled();
    expect(setters.setDefaultMaxTurns).not.toHaveBeenCalled();
    expect(setSessionLimits).not.toHaveBeenCalled();
    expect(scheduler.stop).not.toHaveBeenCalled();
    expect(pi.events.emit).not.toHaveBeenCalled();
    expect(existsSync(join(projectDir, ".pi", "forgeharness.json"))).toBe(false);
  });

  it("aborts without mutation when the active session changes during the category prompt", async () => {
    let sessionId = "session-1";
    const ctx = fakeCtx(projectDir, []);
    ctx.sessionManager = { getSessionId: () => sessionId };
    ctx.ui.select.mockImplementationOnce(async () => {
      sessionId = "session-2";
      return "Subagent runs (project)";
    });
    const { getters, setters } = fakeAccessors();
    const pi = { events: { emit: vi.fn() } };
    const scheduler = { stop: vi.fn() };

    await showSettings(ctx as any, fakeManager(), pi as any, scheduler as any, getters, setters);

    expect(ctx.ui.select).toHaveBeenCalledTimes(1);
    expect(setters.setSchedulingEnabled).not.toHaveBeenCalled();
    expect(scheduler.stop).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
    expect(pi.events.emit).not.toHaveBeenCalled();
    expect(existsSync(join(projectDir, ".pi", "forgeharness.json"))).toBe(false);
  });

  it("rejects a page response whose language changed while the picker was open", async () => {
    const ctx = fakeCtx(projectDir, []);
    let calls = 0;
    ctx.ui.select.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return "Subagent runs (project)";
      if (calls === 2) {
        setLanguage("zh");
        return "Scheduling (current: enabled)";
      }
      return undefined;
    });
    const { getters, setters } = fakeAccessors();
    const pi = { events: { emit: vi.fn() } };
    const scheduler = { stop: vi.fn() };

    await showSettings(ctx as any, fakeManager(), pi as any, scheduler as any, getters, setters);

    expect(setters.setSchedulingEnabled).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith("无效的设置选项，请重新选择。", "warning");
    expect(ctx.ui.select).toHaveBeenCalledTimes(4);
    expect(pi.events.emit).not.toHaveBeenCalled();
  });

  it("uses effective trust when summarizing a denied project's permission", () => {
    const key = canonicalClaimPath(projectDir);
    writeFileSync(join(projectDir, "forgeharness.json"), JSON.stringify({
      permission: { version: 2, global: "yolo", projects: { [key]: { mode: "readOnly" } } },
    }));
    const ctx = fakeCtx(projectDir, [], { trusted: true });
    new ProjectTrustStore(projectDir).set(projectDir, false);

    expect(ctx.isProjectTrusted()).toBe(true);
    expect(currentTrust(ctx)).toBe(false);
    const permission = buildSettingEntries(noopSubmenus).find((entry) => entry.id === "permissionMode");
    expect(permission?.label({ getters: fakeAccessors().getters } as any, ctx)).toBe(
      "Permission mode (effective: YOLO · from global default)",
    );
  });

  it("renders the current effective permission mode and source in the permissions group", async () => {
    const key = canonicalClaimPath(projectDir);
    writeFileSync(join(projectDir, "forgeharness.json"), JSON.stringify({
      permission: { version: 2, global: "readOnly", projects: { [key]: { mode: "yolo" } } },
    }));
    const { getters, setters } = fakeAccessors();
    const pi = { events: { emit: vi.fn() } };

    const projectCtx = fakeCtx(projectDir, ["Permissions & access control (session / trusted project / global)", undefined, undefined]);
    await showSettings(projectCtx, fakeManager(), pi as any, {} as any, getters, setters);
    expect(projectCtx.ui.select.mock.calls[1][1]).toContain(
      "Permission mode (effective: YOLO · from trusted project)",
    );

    setSessionPermissionOverride("session-1", "standard");
    try {
      const sessionCtx = fakeCtx(
        projectDir,
        ["Permissions & access control (session / trusted project / global)", undefined, undefined],
        { sessionId: "session-1" },
      );
      await showSettings(sessionCtx, fakeManager(), pi as any, {} as any, getters, setters);
      expect(sessionCtx.ui.select.mock.calls[1][1]).toContain(
        "Permission mode (effective: standard · from current session)",
      );
    } finally {
      clearSessionPermissionState("session-1");
    }
  });
});
