import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyAndEmitLoaded,
  applySettings,
  capturedDispatchNotices,
  extractCapturedDispatchLimits,
  loadSettings,
  persistToastFor,
  type SettingsAppliers,
  saveAndEmitChanged,
  saveSettings,
  workflowChatAllowed,
} from "../src/settings.js";

/**
 * Tests for persistent settings. Uses two tmp directories:
 * - `globalDir`: redirected via PI_CODING_AGENT_DIR so getAgentDir() returns it.
 *   Simulates `~/.pi/agent/` — the global scope.
 * - `projectDir`: passed explicitly as cwd to load/save.
 *   Simulates the user's project root. Settings live at `<projectDir>/.pi/forgeharness.json`.
 */
describe("settings persistence", () => {
  let globalDir: string;
  let projectDir: string;
  let originalAgentDirEnv: string | undefined;

  const globalFile = () => join(globalDir, "forgeharness.json");
  const globalLegacyFile = () => join(globalDir, "subagents.json");
  const projectFile = () => join(projectDir, ".pi", "forgeharness.json");
  const projectLegacyFile = () => join(projectDir, ".pi", "subagents.json");

  beforeEach(() => {
    globalDir = mkdtempSync(join(tmpdir(), "pi-settings-global-"));
    projectDir = mkdtempSync(join(tmpdir(), "pi-settings-project-"));
    originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = globalDir;
  });

  afterEach(() => {
    if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
    rmSync(globalDir, { recursive: true, force: true });
    rmSync(projectDir, { recursive: true, force: true });
  });

  function writeGlobal(obj: unknown) {
    writeFileSync(globalFile(), JSON.stringify(obj));
  }

  function writeProject(obj: unknown) {
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectFile(), JSON.stringify(obj));
  }

  it("returns {} when both files are missing", () => {
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
  });

  it("defaults all workflow chat origins to allowed without materializing defaults", () => {
    expect(workflowChatAllowed("crew")).toBe(true);
    expect(workflowChatAllowed("swarm")).toBe(true);
    expect(workflowChatAllowed("dynamic")).toBe(true);
    expect(existsSync(globalFile())).toBe(false);
  });

  it("resolves workflow chat-origin switches from global settings only on every read", () => {
    writeGlobal({ allowCrewFromChat: false, allowSwarmFromChat: true, allowDynamicFromChat: false });
    writeProject({ allowCrewFromChat: true, allowSwarmFromChat: false, allowDynamicFromChat: true });
    expect(workflowChatAllowed("crew")).toBe(false);
    expect(workflowChatAllowed("swarm")).toBe(true);
    expect(workflowChatAllowed("dynamic")).toBe(false);

    writeGlobal({ allowCrewFromChat: true, allowSwarmFromChat: false });
    expect(workflowChatAllowed("crew")).toBe(true);
    expect(workflowChatAllowed("swarm")).toBe(false);
    expect(workflowChatAllowed("dynamic")).toBe(true);
  });

  it("returns {} when both files are malformed JSON", () => {
    writeFileSync(globalFile(), "not json {{");
    mkdirSync(join(projectDir, ".pi"), { recursive: true });
    writeFileSync(projectFile(), "also not json");
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
  });

  it("loads from global when no project file", () => {
    writeGlobal({ maxConcurrent: 16, graceTurns: 10 });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ maxConcurrent: 16, graceTurns: 10 });
  });

  it("loads from project when no global file", () => {
    writeProject({ maxConcurrent: 8, defaultJoinMode: "group" });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ maxConcurrent: 8, defaultJoinMode: "group" });
  });

  it("lets project perAgentTokenLimit: 0 disable a positive global cap", () => {
    writeGlobal({ perAgentTokenLimit: 125000 });
    writeProject({ perAgentTokenLimit: 0 });
    expect(loadSettings(projectDir, { projectTrusted: true }).perAgentTokenLimit).toBe(0);
  });

  it("merges global + project with project winning on conflicts", () => {
    writeGlobal({ maxConcurrent: 16, graceTurns: 10, defaultJoinMode: "async" });
    writeProject({ maxConcurrent: 4, defaultMaxTurns: 50 });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({
      maxConcurrent: 4, // project wins
      graceTurns: 10, // from global
      defaultJoinMode: "async", // from global
      defaultMaxTurns: 50, // from project only
    });
  });

  it("round-trips values: saveSettings then loadSettings", () => {
    const settings = {
      maxConcurrent: 7,
      defaultMaxTurns: 30,
      graceTurns: 3,
      defaultJoinMode: "smart" as const,
      schedulingEnabled: false,
    };
    saveSettings(settings, projectDir, { projectTrusted: true });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual(settings);
  });

  it("round-trips schedulingEnabled (true and false), and absence stays absent", () => {
    saveSettings({ schedulingEnabled: false }, projectDir, { projectTrusted: true });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ schedulingEnabled: false });

    saveSettings({ schedulingEnabled: true }, projectDir, { projectTrusted: true });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ schedulingEnabled: true });

    // Absence — caller's "use default" signal — must not become a stored false.
    saveSettings({}, projectDir, { projectTrusted: true });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
  });

  it("sanitize drops non-boolean schedulingEnabled silently", async () => {
    writeProject({ schedulingEnabled: "yes" } as any);
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    writeProject({ schedulingEnabled: 1 } as any);
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
  });

  it("saveSettings writes only to the project file; global is untouched", () => {
    writeGlobal({ maxConcurrent: 16 });
    saveSettings({ maxConcurrent: 2 }, projectDir, { projectTrusted: true });

    // Project file contains the new value
    expect(JSON.parse(readFileSync(projectFile(), "utf-8"))).toEqual({ maxConcurrent: 2 });
    // Global file unchanged
    expect(JSON.parse(readFileSync(globalFile(), "utf-8"))).toEqual({ maxConcurrent: 16 });
  });

  it("saveSettings creates <cwd>/.pi/ when missing", () => {
    expect(existsSync(join(projectDir, ".pi"))).toBe(false);
    saveSettings({ maxConcurrent: 4 }, projectDir, { projectTrusted: true });
    expect(existsSync(projectFile())).toBe(true);
  });

  it("round-trips defaultMaxTurns: 0 (unlimited marker)", () => {
    saveSettings({ defaultMaxTurns: 0 }, projectDir, { projectTrusted: true });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ defaultMaxTurns: 0 });
  });

  it("ignores unknown extra fields on load (forward-compat)", () => {
    writeProject({ maxConcurrent: 2, futureField: "ignored" });
    const loaded = loadSettings(projectDir, { projectTrusted: true });
    expect(loaded.maxConcurrent).toBe(2);
    // Unknown fields are stripped by the sanitizer — old versions won't persist garbage
    expect((loaded as Record<string, unknown>).futureField).toBeUndefined();
  });

  it("composes partial global + partial project correctly", () => {
    writeGlobal({ graceTurns: 10 });
    writeProject({ maxConcurrent: 2 });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ graceTurns: 10, maxConcurrent: 2 });
  });

  describe("sanitizer", () => {
    it("drops maxConcurrent < 1", () => {
      writeProject({ maxConcurrent: 0, graceTurns: 5 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ graceTurns: 5 });
    });

    it("drops negative maxConcurrent", () => {
      writeProject({ maxConcurrent: -3 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    });

    it("drops non-integer maxConcurrent (floats, NaN, strings)", () => {
      writeProject({ maxConcurrent: 3.5 });
      expect(loadSettings(projectDir, { projectTrusted: true }).maxConcurrent).toBeUndefined();
      writeProject({ maxConcurrent: "four" });
      expect(loadSettings(projectDir, { projectTrusted: true }).maxConcurrent).toBeUndefined();
      writeProject({ maxConcurrent: null });
      expect(loadSettings(projectDir, { projectTrusted: true }).maxConcurrent).toBeUndefined();
    });

    it("accepts defaultMaxTurns: 0 (explicit unlimited)", () => {
      writeProject({ defaultMaxTurns: 0 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ defaultMaxTurns: 0 });
    });

    it("drops negative defaultMaxTurns", () => {
      writeProject({ defaultMaxTurns: -1 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    });

    it("accepts maxEndHookRevisions including 0", () => {
    writeProject({ maxEndHookRevisions: 0 });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ maxEndHookRevisions: 0 });
    writeProject({ maxEndHookRevisions: 3 });
    expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ maxEndHookRevisions: 3 });
    writeProject({ maxEndHookRevisions: 11 });
    expect(loadSettings(projectDir, { projectTrusted: true }).maxEndHookRevisions).toBeUndefined();
  });

  it("drops graceTurns < 1", () => {
      writeProject({ graceTurns: 0 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    });

    it("drops invalid defaultJoinMode values", () => {
      writeProject({ defaultJoinMode: "invalid" });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeProject({ defaultJoinMode: 42 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeProject({ defaultJoinMode: "" });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    });

    it("accepts all four valid join modes", () => {
      for (const mode of ["async", "group", "smart", "swarm"] as const) {
        writeProject({ defaultJoinMode: mode });
        expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ defaultJoinMode: mode });
      }
    });

    it("returns {} when the JSON root is not an object (array, string, null)", () => {
      mkdirSync(join(projectDir, ".pi"), { recursive: true });
      writeFileSync(projectFile(), '["not", "an", "object"]');
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeFileSync(projectFile(), '"just a string"');
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeFileSync(projectFile(), "null");
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    });

    it("keeps valid fields while dropping invalid siblings", () => {
      writeProject({
        maxConcurrent: 4, // ok
        defaultMaxTurns: -5, // dropped
        graceTurns: 3, // ok
        defaultJoinMode: "nope", // dropped
      });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ maxConcurrent: 4, graceTurns: 3 });
    });

    it("accepts values at the ceiling (maxConcurrent=1024, defaultMaxTurns=10000, graceTurns=1000)", () => {
      writeProject({ maxConcurrent: 1024, defaultMaxTurns: 10_000, graceTurns: 1_000 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({
        maxConcurrent: 1024,
        defaultMaxTurns: 10_000,
        graceTurns: 1_000,
      });
    });

    it("drops values above the ceiling", () => {
      writeProject({ maxConcurrent: 1025 });
      expect(loadSettings(projectDir, { projectTrusted: true }).maxConcurrent).toBeUndefined();
      writeProject({ defaultMaxTurns: 10_001 });
      expect(loadSettings(projectDir, { projectTrusted: true }).defaultMaxTurns).toBeUndefined();
      writeProject({ graceTurns: 1_001 });
      expect(loadSettings(projectDir, { projectTrusted: true }).graceTurns).toBeUndefined();
    });

    it("drops absurdly large values (e.g. 1e6)", () => {
      writeProject({ maxConcurrent: 1_000_000, defaultMaxTurns: 1_000_000, graceTurns: 1_000_000 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    });

    it("drops invalid uiStyle values", () => {
      writeProject({ uiStyle: "neon" });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeProject({ uiStyle: 42 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    });

    it("accepts all three valid promptCompressionLevel values", () => {
      for (const level of ["minimal", "balanced", "aggressive"] as const) {
        writeProject({ promptCompressionLevel: level });
        expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ promptCompressionLevel: level });
      }
    });

    it("drops invalid promptCompressionLevel values", () => {
      writeProject({ promptCompressionLevel: "none" });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeProject({ promptCompressionLevel: 42 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeProject({ promptCompressionLevel: "Maximum" });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    });

    it("round-trips promptCompressionLevel", () => {
      saveSettings({ promptCompressionLevel: "aggressive" }, projectDir, { projectTrusted: true });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ promptCompressionLevel: "aggressive" });
    });

    it("preserves subagentModel: 'inherit' (session-default escape hatch)", () => {
      writeProject({ subagentModel: "inherit" });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ subagentModel: "inherit" });
    });

    it("preserves a pinned provider/model subagentModel", () => {
      writeProject({ subagentModel: "zai-env/glm-5.2" });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ subagentModel: "zai-env/glm-5.2" });
    });

    it("round-trips subagentModel through save + load", () => {
      saveSettings({ subagentModel: "inherit" }, projectDir, { projectTrusted: true });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ subagentModel: "inherit" });
      saveSettings({ subagentModel: "anthropic/claude-haiku-4-5" }, projectDir, { projectTrusted: true });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ subagentModel: "anthropic/claude-haiku-4-5" });
    });

    it("drops non-string, empty, and malformed subagentModel silently", () => {
      writeProject({ subagentModel: 42 });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeProject({ subagentModel: "" });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeProject({ subagentModel: null });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      writeProject({ subagentModel: { model: "x" } });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      // Malformed non-empty pins must be dropped, not degraded to the
      // parent-model fallback: a bare provider, a missing provider, and a
      // missing modelId are all invalid "provider/modelId" values.
      for (const malformed of ["provider", "/model", "provider/"]) {
        writeProject({ subagentModel: malformed });
        expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
      }
    });

    it("accepts all valid uiStyle values", () => {
      for (const style of ["premium", "retro", "plain"] as const) {
        writeProject({ uiStyle: style });
        expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({ uiStyle: style });
      }
    });

    it("round-trips display boolean settings", () => {
      writeProject({ showActivityStream: true, showTokenUsage: false, showTurnProgress: true });
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({
        showActivityStream: true,
        showTokenUsage: false,
        showTurnProgress: true,
      });
    });

    it("drops non-boolean display settings silently", () => {
      writeProject({ showActivityStream: 1, showTokenUsage: null, showTurnProgress: "true" } as any);
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
    });

  });

  describe("save result + corrupt-file warning", () => {
    it("saveSettings returns true on success", () => {
      expect(saveSettings({ maxConcurrent: 2 }, projectDir, { projectTrusted: true })).toBe(true);
      expect(JSON.parse(readFileSync(projectFile(), "utf-8"))).toEqual({ maxConcurrent: 2 });
    });

    it("saveSettings returns false when the target dir cannot be created", () => {
      // Place a regular file where the parent of the settings file would go —
      // mkdirSync + writeFileSync both fail with ENOTDIR / EEXIST.
      const filePosingAsCwd = join(tmpdir(), `pi-settings-notdir-${Date.now()}`);
      writeFileSync(filePosingAsCwd, "");
      try {
        expect(saveSettings({ maxConcurrent: 1 }, filePosingAsCwd, { projectTrusted: true })).toBe(false);
      } finally {
        rmSync(filePosingAsCwd, { force: true });
      }
    });

    it("warns to console.warn when an existing file is malformed", () => {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
      mkdirSync(join(projectDir, ".pi"), { recursive: true });
      writeFileSync(projectFile(), "not valid json {{{");
      try {
        expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
        expect(spy).toHaveBeenCalledTimes(1);
        expect(String(spy.mock.calls[0][0])).toMatch(/Ignoring malformed settings/);
      } finally {
        spy.mockRestore();
      }
    });

    it("does NOT warn when a file is simply missing", () => {
      const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({});
        expect(spy).not.toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe("applySettings", () => {
    let appliers: SettingsAppliers;

    beforeEach(() => {
      appliers = {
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
        setComputerUseEnabled: vi.fn(),
        setLanguage: vi.fn(),
      };
    });

    it("is a no-op on an empty settings object", () => {
      applySettings({}, appliers);
      expect(appliers.setMaxConcurrent).not.toHaveBeenCalled();
      expect(appliers.setPerAgentTokenLimit).not.toHaveBeenCalled();
      expect(appliers.setDefaultMaxTurns).not.toHaveBeenCalled();
      expect(appliers.setGraceTurns).not.toHaveBeenCalled();
      expect(appliers.setDefaultJoinMode).not.toHaveBeenCalled();
      expect(appliers.setSchedulingEnabled).not.toHaveBeenCalled();
      expect(appliers.setShowActivityStream).not.toHaveBeenCalled();
      expect(appliers.setShowTokenUsage).not.toHaveBeenCalled();
      expect(appliers.setShowTurnProgress).not.toHaveBeenCalled();
      for (const setter of Object.values(appliers)) expect(setter).not.toHaveBeenCalled();
    });

    it("applies only the fields that are present", () => {
      applySettings({ maxConcurrent: 4, graceTurns: 3 }, appliers);
      expect(appliers.setMaxConcurrent).toHaveBeenCalledWith(4);
      expect(appliers.setSessionLimits).not.toHaveBeenCalled();
      expect(appliers.setGraceTurns).toHaveBeenCalledWith(3);
      expect(appliers.setDefaultMaxTurns).not.toHaveBeenCalled();
      expect(appliers.setDefaultJoinMode).not.toHaveBeenCalled();
      expect(appliers.setSchedulingEnabled).not.toHaveBeenCalled();
      expect(appliers.setShowActivityStream).not.toHaveBeenCalled();
    });

    it("applies all fields when all are present", () => {
      applySettings(
        {
          maxConcurrent: 8,
          perAgentTokenLimit: 120000,
          maxAgentsPerSession: 12,
          maxTotalTurnsPerSession: 80,
          defaultMaxTurns: 50,
          graceTurns: 7,
          defaultJoinMode: "group",
          schedulingEnabled: false,
          uiStyle: "retro",
          showActivityStream: false,
          showTokenUsage: true,
          showTurnProgress: false,
          computerUse: true,
        },
        appliers,
      );
      expect(appliers.setMaxConcurrent).toHaveBeenCalledWith(8);
      expect(appliers.setPerAgentTokenLimit).toHaveBeenCalledWith(120000);
      expect(appliers.setSessionLimits).toHaveBeenCalledWith({
        maxAgentsPerSession: 12,
        maxTotalTurnsPerSession: 80,
      });
      expect(appliers.setDefaultMaxTurns).toHaveBeenCalledWith(50);
      expect(appliers.setGraceTurns).toHaveBeenCalledWith(7);
      expect(appliers.setDefaultJoinMode).toHaveBeenCalledWith("group");
      expect(appliers.setSchedulingEnabled).toHaveBeenCalledWith(false);
      expect(appliers.setUiStyle).toHaveBeenCalledWith("retro");
      expect(appliers.setShowActivityStream).toHaveBeenCalledWith(false);
      expect(appliers.setShowTokenUsage).toHaveBeenCalledWith(true);
      expect(appliers.setShowTurnProgress).toHaveBeenCalledWith(false);
      expect(appliers.setComputerUseEnabled).toHaveBeenCalledWith(true);
    });

    it("loads and applies a persisted per-agent token cap", () => {
      writeProject({ perAgentTokenLimit: 125000 });
      const loaded = loadSettings(projectDir, { projectTrusted: true });
      expect(loaded.perAgentTokenLimit).toBe(125000);
      applySettings(loaded, appliers);
      expect(appliers.setPerAgentTokenLimit).toHaveBeenCalledWith(125000);
    });

    it("applies defaultMaxTurns: 0 as the explicit unlimited marker", () => {
      applySettings({ defaultMaxTurns: 0 }, appliers);
      expect(appliers.setDefaultMaxTurns).toHaveBeenCalledWith(0);
    });

    it("applies partial session limits when one session limit field is present", () => {
      applySettings({ maxAgentsPerSession: 3 }, appliers);
      expect(appliers.setSessionLimits).toHaveBeenCalledWith({
        maxAgentsPerSession: 3,
      });
    });

    it("round-trips explicit 0 session limits as unlimited overrides", () => {
      writeProject({ maxAgentsPerSession: 0, maxTotalTurnsPerSession: 0 });
      const loaded = loadSettings(projectDir, { projectTrusted: true });
      expect(loaded.maxAgentsPerSession).toBe(0);
      expect(loaded.maxTotalTurnsPerSession).toBe(0);
      applySettings(loaded, appliers);
      expect(appliers.setSessionLimits).toHaveBeenCalledWith({
        maxAgentsPerSession: 0,
        maxTotalTurnsPerSession: 0,
      });
    });

    it("loads deprecated sessionMaxSpawns/sessionMaxTurns aliases via setSessionLimits", () => {
      writeProject({ sessionMaxSpawns: 12, sessionMaxTurns: 80 });
      applySettings(loadSettings(projectDir, { projectTrusted: true }), appliers);
      expect(appliers.setSessionLimits).toHaveBeenCalledWith({
        maxAgentsPerSession: 12,
        maxTotalTurnsPerSession: 80,
      });
    });

    it("prefers canonical session limit keys over deprecated aliases", () => {
      writeProject({
        maxAgentsPerSession: 5,
        maxTotalTurnsPerSession: 50,
        sessionMaxSpawns: 99,
        sessionMaxTurns: 999,
      });
      applySettings(loadSettings(projectDir, { projectTrusted: true }), appliers);
      expect(appliers.setSessionLimits).toHaveBeenCalledWith({
        maxAgentsPerSession: 5,
        maxTotalTurnsPerSession: 50,
      });
    });

    // Wiring tests for the master switch — ensures the schedulingEnabled
    // field flows from the parsed settings into the applier callback that
    // sets the in-memory flag in index.ts.
    it("calls setSchedulingEnabled(true) when schedulingEnabled is true", () => {
      applySettings({ schedulingEnabled: true }, appliers);
      expect(appliers.setSchedulingEnabled).toHaveBeenCalledWith(true);
    });

    it("calls setSchedulingEnabled(false) when schedulingEnabled is false", () => {
      applySettings({ schedulingEnabled: false }, appliers);
      expect(appliers.setSchedulingEnabled).toHaveBeenCalledWith(false);
    });

    // Absence preserves the in-memory default — the applier must NOT be
    // called, otherwise loading a settings file without the field would
    // overwrite the runtime default with `undefined`.
    it("does not call setSchedulingEnabled when the field is absent", () => {
      applySettings({ maxConcurrent: 4 }, appliers);
      expect(appliers.setSchedulingEnabled).not.toHaveBeenCalled();
    });

    it("applies display boolean settings correctly", () => {
      applySettings({ showActivityStream: true, showTokenUsage: false, showTurnProgress: true }, appliers);
      expect(appliers.setShowActivityStream).toHaveBeenCalledWith(true);
      expect(appliers.setShowTokenUsage).toHaveBeenCalledWith(false);
      expect(appliers.setShowTurnProgress).toHaveBeenCalledWith(true);
    });

    it("does not call display appliers when fields are absent", () => {
      applySettings({ maxConcurrent: 4 }, appliers);
      expect(appliers.setShowActivityStream).not.toHaveBeenCalled();
      expect(appliers.setShowTokenUsage).not.toHaveBeenCalled();
      expect(appliers.setShowTurnProgress).not.toHaveBeenCalled();
    });

    it("calls setPromptCompressionLevel when present", () => {
      applySettings({ promptCompressionLevel: "aggressive" }, appliers);
      expect(appliers.setPromptCompressionLevel).toHaveBeenCalledWith("aggressive");
    });

    it("does not call setPromptCompressionLevel when absent", () => {
      applySettings({ maxConcurrent: 4 }, appliers);
      expect(appliers.setPromptCompressionLevel).not.toHaveBeenCalled();
    });
  });

  describe("persistToastFor", () => {
    it("returns info-level toast with the plain message on success", () => {
      expect(persistToastFor("Max concurrency set to 7", true)).toEqual({
        message: "Max concurrency set to 7",
        level: "info",
      });
    });

    it("returns warning-level toast with session-only suffix on failure", () => {
      expect(persistToastFor("Max concurrency set to 7", false)).toEqual({
        message: "Max concurrency set to 7 (session only; failed to persist)",
        level: "warning",
      });
    });
  });

  describe("applyAndEmitLoaded", () => {
    let appliers: SettingsAppliers;

    beforeEach(() => {
      appliers = {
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
        setComputerUseEnabled: vi.fn(),
        setLanguage: vi.fn(),
      };
    });

    it("loads, applies, and emits subagents:settings_loaded with merged settings", () => {
      writeGlobal({ maxConcurrent: 16 });
      writeProject({ graceTurns: 7 });
      const emit = vi.fn();

      const result = applyAndEmitLoaded(appliers, emit, projectDir, { projectTrusted: true });

      expect(appliers.setMaxConcurrent).toHaveBeenCalledWith(16);
      expect(appliers.setGraceTurns).toHaveBeenCalledWith(7);
      expect(appliers.setDefaultMaxTurns).toHaveBeenCalledWith(30);
      expect(appliers.setDefaultJoinMode).toHaveBeenCalledWith("smart");

      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith("subagents:settings_loaded", {
        settings: { maxConcurrent: 16, graceTurns: 7 },
      });
      expect(result).toEqual({ maxConcurrent: 16, graceTurns: 7 });
    });

    it("still emits the event when both files are missing (payload carries {})", () => {
      const emit = vi.fn();

      const result = applyAndEmitLoaded(appliers, emit, projectDir, { projectTrusted: true });

      expect(emit).toHaveBeenCalledWith("subagents:settings_loaded", { settings: {} });
      expect(result).toEqual({});
      for (const setter of Object.values(appliers)) expect(setter).toHaveBeenCalledTimes(1);
      expect(appliers.setMaxConcurrent).toHaveBeenCalledWith(3);
      expect(appliers.setDefaultMaxTurns).toHaveBeenCalledWith(30);
      expect(appliers.setGraceTurns).toHaveBeenCalledWith(5);
      expect(appliers.setDefaultJoinMode).toHaveBeenCalledWith("smart");
      expect(appliers.setComputerUseEnabled).toHaveBeenCalledWith(false);
      expect(appliers.setLanguage).toHaveBeenCalledWith("en");
    });
  });

  describe("saveAndEmitChanged", () => {
    it("preserves file-only/expert settings (subagentModel) not surfaced in the snapshot", () => {
      // Regression: saveSettings() overwrites the project file. Settings that
      // are consumed via loadSettings() at spawn time (not held in the
      // in-memory registry / buildSettingsSnapshot) — e.g. subagentModel —
      // must survive a menu save round-trip.
      // A naive overwrite silently wiped them; saveAndEmitChanged now merges
      // the snapshot over the persisted file first.
      writeProject({
        maxConcurrent: 4,
        subagentModel: "inherit",
      });

      const emit = vi.fn();
      // Menu changes maxConcurrent only; the snapshot omits subagentModel.
      saveAndEmitChanged({ maxConcurrent: 8 }, "Max concurrency set to 8", emit, projectDir, { projectTrusted: true });

      // The snapshot field is updated; the file-only fields are carried through.
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({
        maxConcurrent: 8,
        subagentModel: "inherit",
      });
      // The emitted settings reflect the merged persisted state.
      expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
        settings: {
          maxConcurrent: 8,
          subagentModel: "inherit",
        },
        persisted: true,
      });
    });

    it("persists each workflow chat-origin preference as an isolated global setting", () => {
      writeGlobal({ unrelated: "preserve", allowSwarmFromChat: true });
      const emit = vi.fn();
      const keys = ["allowCrewFromChat", "allowSwarmFromChat", "allowDynamicFromChat"] as const;
      for (const key of keys) {
        saveAndEmitChanged({}, `${key} disabled`, emit, projectDir, {
          settingId: key,
          globalPatch: { [key]: false },
        });
        expect(workflowChatAllowed(key === "allowCrewFromChat" ? "crew" : key === "allowSwarmFromChat" ? "swarm" : "dynamic")).toBe(false);
      }
      expect(JSON.parse(readFileSync(globalFile(), "utf8"))).toEqual({
        unrelated: "preserve",
        allowSwarmFromChat: false,
        allowCrewFromChat: false,
        allowDynamicFromChat: false,
      });
      expect(existsSync(projectFile())).toBe(false);
      for (const key of keys) {
        expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
          settings: { [key]: false }, persisted: true,
        });
      }
    });

    it("persists, emits with persisted=true, and returns info toast on success", () => {
      const emit = vi.fn();
      const snapshot = { maxConcurrent: 5, graceTurns: 2 };

      const toast = saveAndEmitChanged(snapshot, "Max concurrency set to 5", emit, projectDir, { projectTrusted: true });

      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
        settings: snapshot,
        persisted: true,
      });
      expect(toast).toEqual({ message: "Max concurrency set to 5", level: "info" });
      // File actually written
      expect(JSON.parse(readFileSync(projectFile(), "utf-8"))).toEqual(snapshot);
    });

    it("strips deprecated session limit aliases when persisting canonical keys", () => {
      writeProject({
        maxConcurrent: 4,
        sessionMaxSpawns: 100,
        sessionMaxTurns: 1000,
      });
      const emit = vi.fn();
      saveAndEmitChanged(
        { maxConcurrent: 4, maxAgentsPerSession: 100, maxTotalTurnsPerSession: 1000 },
        "Session limits updated",
        emit,
        projectDir,
        { projectTrusted: true },
      );
      const persisted = JSON.parse(readFileSync(projectFile(), "utf-8"));
      expect(persisted.sessionMaxSpawns).toBeUndefined();
      expect(persisted.sessionMaxTurns).toBeUndefined();
      expect(loadSettings(projectDir, { projectTrusted: true })).toEqual({
        maxConcurrent: 4,
        maxAgentsPerSession: 100,
        maxTotalTurnsPerSession: 1000,
      });
    });

    it("emits with persisted=false and returns warning toast on save failure", () => {
      const filePosingAsCwd = join(tmpdir(), `pi-settings-notdir-${Date.now()}`);
      writeFileSync(filePosingAsCwd, "");
      const emit = vi.fn();
      try {
        const toast = saveAndEmitChanged(
          { maxConcurrent: 5 },
          "Max concurrency set to 5",
          emit,
          filePosingAsCwd,
          { projectTrusted: true },
        );
        expect(emit).toHaveBeenCalledWith("subagents:settings_changed", {
          settings: {},
          persisted: false,
        });
        expect(toast).toEqual({
          message: "Max concurrency set to 5 (session only; failed to persist)",
          level: "warning",
        });
      } finally {
        rmSync(filePosingAsCwd, { force: true });
      }
    });
  });
});

/**
 * R2 captured-value notices (KTD2): the effective per-agent max turns is
 * provably captured at dispatch (tools/agent.ts bakes `effectiveMaxTurns`
 * into every spawn; agent-runner resolves it once per run), so a settings
 * change reaches only the NEXT dispatch. Each change therefore emits exactly
 * ONE notice stating when it takes effect — never per turn. Values the live
 * chain already applies (maxAgentsPerSession, maxTotalTurnsPerSession,
 * perAgentTokenLimit) never emit a notice.
 */
describe("captured-dispatch limit notices", () => {
  it("extracts dispatch-captured limits, mapping 0/unset to unlimited", () => {
    expect(extractCapturedDispatchLimits({ defaultMaxTurns: 25 })).toEqual({ defaultMaxTurns: 25 });
    // 0 is the explicit unlimited marker (snapshot + sanitize convention).
    expect(extractCapturedDispatchLimits({ defaultMaxTurns: 0 })).toEqual({ defaultMaxTurns: undefined });
    expect(extractCapturedDispatchLimits({})).toEqual({ defaultMaxTurns: undefined });
    expect(extractCapturedDispatchLimits(undefined)).toEqual({ defaultMaxTurns: undefined });
  });

  it("emits exactly one notice when the effective max turns changes, stating when it takes effect", () => {
    const previous = extractCapturedDispatchLimits({ defaultMaxTurns: 25 });
    const next = extractCapturedDispatchLimits({ defaultMaxTurns: 40 });

    const notices = capturedDispatchNotices(previous, next);

    expect(notices).toHaveLength(1);
    expect(notices[0].setting).toBe("defaultMaxTurns");
    expect(notices[0].previous).toBe(25);
    expect(notices[0].next).toBe(40);
    // The notice must state WHEN the value takes effect (R2).
    expect(notices[0].message).toContain("next dispatch");
    expect(notices[0].message).toContain("25");
    expect(notices[0].message).toContain("40");
  });

  it("notices a change to unlimited (0) and back", () => {
    const raise = capturedDispatchNotices(
      extractCapturedDispatchLimits({ defaultMaxTurns: 25 }),
      extractCapturedDispatchLimits({ defaultMaxTurns: 0 }),
    );
    expect(raise).toHaveLength(1);
    expect(raise[0].next).toBeUndefined();

    const limit = capturedDispatchNotices(
      extractCapturedDispatchLimits({ defaultMaxTurns: 0 }),
      extractCapturedDispatchLimits({ defaultMaxTurns: 30 }),
    );
    expect(limit).toHaveLength(1);
    expect(limit[0].previous).toBeUndefined();
    expect(limit[0].next).toBe(30);
  });

  it("emits no notice when the captured value is unchanged", () => {
    const previous = extractCapturedDispatchLimits({ defaultMaxTurns: 25 });
    const next = extractCapturedDispatchLimits({ defaultMaxTurns: 25 });
    expect(capturedDispatchNotices(previous, next)).toEqual([]);

    // The listener updates its state after each change, so re-diffing the
    // new state against itself is silent (once-per-change discipline).
    const changed = extractCapturedDispatchLimits({ defaultMaxTurns: 40 });
    expect(capturedDispatchNotices(changed, changed)).toEqual([]);
  });

  it("emits no notice for values the live chain already applies", () => {
    // maxAgentsPerSession / maxTotalTurnsPerSession / perAgentTokenLimit are
    // enforced live (spawn gate, turn gate, spend check) — changing them in a
    // settings payload must not produce a captured-value notice.
    const previous = extractCapturedDispatchLimits({ defaultMaxTurns: 25 });
    const next = extractCapturedDispatchLimits({
      defaultMaxTurns: 25,
      maxAgentsPerSession: 8,
      maxTotalTurnsPerSession: 500,
      perAgentTokenLimit: 20_000,
    });
    expect(capturedDispatchNotices(previous, next)).toEqual([]);
  });
});
