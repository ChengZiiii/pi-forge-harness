import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import { getDefaultJoinMode, isComputerUseEnabled, setComputerUseEnabled, setDefaultJoinMode } from "../src/agent-registry.js";
import { getLanguage, resetLanguage, setLanguage } from "../src/i18n.js";
import {
  applyAndEmitLoaded,
  createCapturedLimitNoticeTracker,
  loadSettings,
  type SettingsAppliers,
  type SettingsGetters,
  type SettingsSetters,
} from "../src/settings.js";
import { showSettings } from "../src/ui/settings-menu.js";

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

function fakeCtx(projectDir: string, selections: Array<string | undefined>, trusted = true) {
  const select = vi.fn(async () => selections.shift());
  const notify = vi.fn();
  return {
    cwd: projectDir,
    isProjectTrusted: () => trusted,
    ui: {
      select,
      input: vi.fn(async () => undefined),
      editor: vi.fn(async () => undefined),
      notify,
    },
  };
}

function testAppliers(): SettingsAppliers {
  return {
    setMaxConcurrent: vi.fn(),
    setPerAgentTokenLimit: vi.fn(),
    setSessionLimits: vi.fn(),
    setDefaultMaxTurns: vi.fn(),
    setGraceTurns: vi.fn(),
    setMaxEndHookRevisions: vi.fn(),
    setDefaultJoinMode: vi.fn(),
    setSchedulingEnabled: vi.fn(),
    setAnimationStyle: vi.fn(),
    setUiStyle: vi.fn(),
    setShowActivityStream: vi.fn(),
    setShowTokenUsage: vi.fn(),
    setShowTurnProgress: vi.fn(),
    setShowAgentTopWidget: vi.fn(),
    setOrchestrationMode: vi.fn(),
    setDashboardRefreshInterval: vi.fn(),
    setPromptCompressionLevel: vi.fn(),
    setDebugCapture: vi.fn(),
    setDebugCapturePaths: vi.fn(),
    setDashboardKeybindings: vi.fn(),
    setFooterStatusConfig: vi.fn(),
    setComputerUseEnabled: vi.fn((enabled) => setComputerUseEnabled(enabled)),
    setLanguage: vi.fn((language) => setLanguage(language)),
  };
}

function fakeAccessors() {
  const setters: SettingsSetters = {
    setDefaultMaxTurns: vi.fn(),
    setGraceTurns: vi.fn(),
    setMaxEndHookRevisions: vi.fn(),
    setDefaultJoinMode: vi.fn((m) => setDefaultJoinMode(m)),
    setSchedulingEnabled: vi.fn(),
    setComputerUseEnabled: vi.fn((v) => { setComputerUseEnabled(v); }),
    setLanguage: vi.fn((language) => { setLanguage(language); }),
  };
  const getters: SettingsGetters = {
    getDefaultMaxTurns: () => 50,
    getGraceTurns: () => 3,
    getMaxEndHookRevisions: () => 0,
    getDefaultJoinMode: () => getDefaultJoinMode(),
    isSchedulingEnabled: () => true,
    isComputerUseEnabled: () => isComputerUseEnabled(),
    getLanguage: () => getLanguage(),
  };
  return { getters, setters };
}

describe("settings language and global-only routing", () => {
  let globalDir: string;
  let projectDir: string;
  let originalAgentDirEnv: string | undefined;
  const globalCanonical = () => join(globalDir, "forgeharness.json");
  const globalLegacy = () => join(globalDir, "subagents.json");
  const projectCanonical = () => join(projectDir, ".pi", "forgeharness.json");
  const projectLegacy = () => join(projectDir, ".pi", "subagents.json");

  beforeEach(() => {
    globalDir = mkdtempSync(join(tmpdir(), "pi-language-global-"));
    projectDir = mkdtempSync(join(tmpdir(), "pi-language-project-"));
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = globalDir;
    resetLanguage();
    setDefaultJoinMode("smart");
    setComputerUseEnabled(false);
  });

  afterEach(() => {
    resetLanguage();
    if (originalAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    rmSync(globalDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  function wirePi(onSettingsChanged?: (payload: unknown) => void) {
    const emitted: Array<{ event: string; payload: unknown }> = [];
    return {
      emitted,
      pi: {
        events: {
          emit: vi.fn((event: string, payload: unknown) => {
            emitted.push({ event, payload });
            if (event === "subagents:settings_changed") onSettingsChanged?.(payload);
          }),
        },
      } as any,
    };
  }

  it("defaults to English when both scopes lack a language", () => {
    writeFileSync(globalCanonical(), JSON.stringify({ maxConcurrent: 8 }));
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectCanonical(), JSON.stringify({ language: "zh", maxConcurrent: 4 }));

    const loaded = loadSettings(projectDir, { projectTrusted: true });
    expect(loaded.language).toBeUndefined();
    setLanguage("zh");
    applyAndEmitLoaded(testAppliers(), vi.fn(), projectDir, { projectTrusted: true });
    expect(getLanguage()).toBe("en");
  });

  it("applies legacy global language and ignores project/forged/invalid values", () => {
    writeFileSync(globalLegacy(), JSON.stringify({ language: "zh" }));
    expect(loadSettings(projectDir, { projectTrusted: true }).language).toBe("zh");
    expect(readFileSync(globalCanonical())).toEqual(readFileSync(globalLegacy()));

    writeFileSync(globalCanonical(), JSON.stringify({ language: "zh" }));
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectLegacy(), JSON.stringify({ language: "en" }));
    expect(loadSettings(projectDir, { projectTrusted: true }).language).toBe("zh");
    expect(existsSync(projectCanonical())).toBe(false);

    writeFileSync(globalCanonical(), JSON.stringify({ language: "fr" }));
    const invalid = loadSettings(projectDir, { projectTrusted: true });
    expect(invalid.language).toBeUndefined();
    setLanguage("zh");
    applyAndEmitLoaded(testAppliers(), vi.fn(), projectDir, { projectTrusted: true });
    expect(getLanguage()).toBe("en");
  });

  it("selects Chinese from Settings, persists only the global language key, and has no turn/model/role side effects", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ maxConcurrent: 8, computerUse: false, language: "en" }));
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    const legacyBytes = JSON.stringify({ language: "en", defaultJoinMode: "smart", subagentModel: "p/m" });
    writeFileSync(projectLegacy(), legacyBytes);
    const trackerEvents: unknown[] = [];
    const tracker = createCapturedLimitNoticeTracker({
      emitEvent: (event, payload) => trackerEvents.push({ event, payload }),
      sendMessage: () => {},
    });
    tracker.syncBaseline(loadSettings(projectDir, { projectTrusted: true }));
    const { pi, emitted } = wirePi((payload) => tracker.onSettingsChanged(payload));
    const manager = fakeManager();
    const { getters, setters } = fakeAccessors();
    // General is a direct entry (no one-item sub-page); the language picker
    // title carries the current value and the global scope.
    const ctx = fakeCtx(projectDir, ["General (global)", "中文"]);

    await showSettings(ctx as any, manager, pi, {} as any, getters, setters);

    expect(ctx.ui.select.mock.calls[0][0]).toBe("Settings");
    expect(ctx.ui.select.mock.calls[0][1]).toEqual([
      "General (global)",
      "Permissions & access control (session / trusted project / global)",
      "Concurrency control (session / trusted project / global)",
      "Context compaction (global)",
      "Subagent runs (project)",
      "Interface & display (project)",
      "Advanced (project)",
    ]);
    expect(ctx.ui.select.mock.calls[1][0]).toBe("Language (current: English) · global");
    expect(getLanguage()).toBe("zh");
    expect(setters.setLanguage).toHaveBeenCalledWith("zh");
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({
      maxConcurrent: 8,
      computerUse: false,
      language: "zh",
    });
    expect(existsSync(projectCanonical())).toBe(false);
    expect(readFileSync(projectLegacy(), "utf8")).toBe(legacyBytes);
    expect(emitted).toContainEqual({
      event: "subagents:settings_changed",
      payload: { settings: { language: "zh" }, persisted: true },
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith("语言已设为 中文", "info");
    expect(trackerEvents).toEqual([]);
    expect(manager.getMaxConcurrent()).toBe(8);
  });

  it("renders the Chinese settings label and switches back to English", async () => {
    setLanguage("zh");
    writeFileSync(globalCanonical(), JSON.stringify({ language: "zh" }));
    const { pi, emitted } = wirePi();
    const { getters, setters } = fakeAccessors();
    const ctx = fakeCtx(projectDir, ["通用（全局）", "English"]);

    await showSettings(ctx as any, fakeManager(), pi, {} as any, getters, setters);

    expect(ctx.ui.select.mock.calls[0][0]).toBe("设置");
    expect(ctx.ui.select.mock.calls[1][0]).toBe("语言（当前：中文） · 全局");
    expect(getLanguage()).toBe("en");
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ language: "en" });
    expect(emitted).toContainEqual({
      event: "subagents:settings_changed",
      payload: { settings: { language: "en" }, persisted: true },
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith("Language set to English", "info");
  });

  it("cancel, invalid value, and reselecting the current language write nothing and emit nothing", async () => {
    writeFileSync(globalCanonical(), JSON.stringify({ language: "en" }));
    const cases: Array<{ selections: Array<string | undefined>; notify: string }> = [
      { selections: ["General (global)", undefined], notify: "" },
      { selections: ["General (global)", "中文 "], notify: "Invalid language option — please select again." },
      { selections: ["General (global)", "English"], notify: "Language already English." },
      { selections: ["通用（全局）"], notify: "Invalid settings option — please select again." },
    ];
    for (const item of cases) {
      const before = readFileSync(globalCanonical(), "utf8");
      const { pi, emitted } = wirePi();
      const { getters, setters } = fakeAccessors();
      const ctx = fakeCtx(projectDir, [...item.selections]);
      await showSettings(ctx as any, fakeManager(), pi, {} as any, getters, setters);
      expect(setters.setLanguage).not.toHaveBeenCalled();
      expect(emitted).toEqual([]);
      expect(readFileSync(globalCanonical(), "utf8")).toBe(before);
      expect(existsSync(projectCanonical())).toBe(false);
      if (item.notify) expect(ctx.ui.notify).toHaveBeenCalledWith(item.notify, expect.any(String));
    }
    expect(getLanguage()).toBe("en");
  });

  it("keeps Chinese session-only with a Chinese warning when global persistence fails", async () => {
    writeFileSync(globalCanonical(), "{broken");
    const corrupt = readFileSync(globalCanonical());
    const { pi, emitted } = wirePi();
    const { getters, setters } = fakeAccessors();
    const ctx = fakeCtx(projectDir, ["General (global)", "中文"]);

    await showSettings(ctx as any, fakeManager(), pi, {} as any, getters, setters);

    expect(getLanguage()).toBe("zh");
    expect(readFileSync(globalCanonical()).equals(corrupt)).toBe(true);
    expect(existsSync(projectCanonical())).toBe(false);
    expect(emitted).toContainEqual({
      event: "subagents:settings_changed",
      payload: { settings: {}, persisted: false },
    });
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      "语言已设为 中文（仅本会话生效；持久化失败）",
      "warning",
    );

    resetLanguage();
    const reloaded = loadSettings(projectDir, { projectTrusted: true });
    expect(reloaded.language).toBeUndefined();
    applyAndEmitLoaded(testAppliers(), vi.fn(), projectDir, { projectTrusted: true });
    expect(getLanguage()).toBe("en");
  });

  it("toggles Computer use globally even when the project is untrusted, without touching project files", async () => {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectLegacy(), JSON.stringify({ computerUse: false }));
    const before = readFileSync(projectLegacy(), "utf8");
    const { pi, emitted } = wirePi();
    const { getters, setters } = fakeAccessors();
    const ctx = fakeCtx(projectDir, ["Permissions & access control (session / trusted project / global)", "Computer use (current: disabled · global)"], false);

    await showSettings(ctx as any, fakeManager(), pi, {} as any, getters, setters);

    expect(setters.setComputerUseEnabled).toHaveBeenCalledWith(true);
    expect(JSON.parse(readFileSync(globalCanonical(), "utf8"))).toEqual({ computerUse: true });
    expect(existsSync(projectCanonical())).toBe(false);
    expect(readFileSync(projectLegacy(), "utf8")).toBe(before);
    expect(emitted).toContainEqual({
      event: "subagents:settings_changed",
      payload: { settings: { computerUse: true }, persisted: true },
    });
  });
});
