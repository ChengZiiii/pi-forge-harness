import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";
import * as registry from "../src/agent-registry.js";
import * as runner from "../src/agent-runner.js";
import { applyAndEmitLoaded, applySettings, type SettingsAppliers, type SubagentsSettings } from "../src/settings.js";
import { getAnimationProfile, setSpinnerStyle } from "../src/ui/animation.js";
import { DEFAULT_DASHBOARD_KEYBINDINGS } from "../src/ui/dashboard-keybindings.js";
import { DEFAULT_FOOTER_STATUS_CONFIG } from "../src/ui/footer-status-config.js";
import { getLanguage, setLanguage } from "../src/i18n.js";

let root: string, globalFile: string, projectFile: string;
let manager: AgentManager;
const emit = vi.fn();
const appliers: SettingsAppliers = {
  ...registry,
  setMaxConcurrent: n => manager.setMaxConcurrent(n),
  setPerAgentTokenLimit: n => manager.setPerAgentTokenLimit(n),
  setSessionLimits: limits => manager.setSessionLimits(limits),
  setDefaultMaxTurns: runner.setDefaultMaxTurns,
  setGraceTurns: runner.setGraceTurns,
  setMaxEndHookRevisions: runner.setMaxEndHookRevisions,
  setAnimationStyle(style) { registry.setAnimationStyle(style); setSpinnerStyle(style); },
  setLanguage,
};
function load(projectTrusted = true) {
  const before = [globalFile, projectFile].map(file => existsSync(file) && readFileSync(file, "utf8"));
  emit.mockClear();
  const settings = applyAndEmitLoaded(appliers, emit, root, { projectTrusted });
  expect(emit.mock.calls).toEqual([["subagents:settings_loaded", { settings }]]);
  expect([globalFile, projectFile].map(file => existsSync(file) && readFileSync(file, "utf8"))).toEqual(before);
  expect(getAnimationProfile()).toBe(registry.getAnimationStyle());
  return settings;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "forge-settings-reload-"));
  mkdirSync(join(root, ".pi"));
  vi.stubEnv("PI_CODING_AGENT_DIR", root);
  vi.stubEnv("PI_FORGE_SCHEDULE_ENABLED", "1");
  globalFile = join(root, "forgeharness.json");
  projectFile = join(root, ".pi", "forgeharness.json");
  manager = new AgentManager();
});
afterEach(() => {
  manager.dispose();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("replaces all 22 consumers on full load without materializing defaults", () => {
  const paths = { project: join(root, ".pi", "subagent-debug"), personal: join(root, "subagent-debug") };
  // Raw project patch, runtime reader, cold value, and (when normalized) runtime override.
  const rows: [keyof SubagentsSettings, unknown, () => unknown, unknown, unknown?][] = [
    ["maxConcurrent", 1, () => manager.getMaxConcurrent(), 3],
    ["perAgentTokenLimit", 400, () => manager.getPerAgentTokenLimit(), 0],
    ["maxAgentsPerSession", 4, () => manager.getSessionMaxSpawns(), 0],
    ["maxTotalTurnsPerSession", 80, () => manager.getSessionMaxTurns(), 0],
    ["defaultMaxTurns", 0, () => runner.getDefaultMaxTurns() ?? 0, 30],
    ["graceTurns", 2, runner.getGraceTurns, 5],
    ["maxEndHookRevisions", 2, runner.getMaxEndHookRevisions, 0],
    ["defaultJoinMode", "async", registry.getDefaultJoinMode, "smart"],
    ["orchestrationMode", "swarm", registry.getOrchestrationMode, "single"],
    ["schedulingEnabled", false, registry.isSchedulingEnabled, true],
    ["animationStyle", "none", registry.getAnimationStyle, "orchestrator"],
    ["uiStyle", "plain", registry.getUiStyle, "premium"],
    ["showActivityStream", false, registry.isShowActivityStream, true],
    ["showTokenUsage", false, registry.isShowTokenUsage, true],
    ["showTurnProgress", false, registry.isShowTurnProgress, true],
    ["showAgentTopWidget", false, registry.isShowAgentTopWidget, true],
    ["dashboardRefreshInterval", 900, registry.getDashboardRefreshInterval, 750],
    ["dashboardKeybindings", { quitKey: ["x"] }, registry.getDashboardKeybindings, DEFAULT_DASHBOARD_KEYBINDINGS,
      { ...DEFAULT_DASHBOARD_KEYBINDINGS, quitKey: ["x"] }],
    ["footerStatus", { enabled: false }, registry.getFooterStatusConfig, DEFAULT_FOOTER_STATUS_CONFIG,
      { ...DEFAULT_FOOTER_STATUS_CONFIG, enabled: false }],
    ["promptCompressionLevel", "minimal", registry.getPromptCompressionLevel, "balanced"],
    ["debugCapture", true, registry.isDebugCaptureEnabled, false],
    ["debugCapturePaths", { project: join(root, "custom") }, registry.getDebugCapturePaths, paths,
      { ...paths, project: join(root, "custom") }],
  ];
  expect(rows).toHaveLength(22);
  const read = () => Object.fromEntries(rows.map(([key, , get]) => [key, get()]));
  const cold = Object.fromEntries(rows.map(([key, , , value]) => [key, value]));
  const project = Object.fromEntries(rows.map(([key, value]) => [key, value]));
  const active = Object.fromEntries(rows.map(([key, value, , , runtime]) => [key, runtime ?? value]));
  expect(load()).toEqual({});
  expect.soft(read()).toEqual(cold);
  writeFileSync(projectFile, JSON.stringify(project));
  expect(load()).toEqual(project);
  expect(read()).toEqual(active);
  applySettings({}, appliers);
  expect(read()).toEqual(active);
  expect(load(false)).toEqual({});
  expect.soft(read()).toEqual(cold);
  load();
  expect(read()).toEqual(active);
  rmSync(projectFile);
  expect(load()).toEqual({});
  expect.soft(read()).toEqual(cold);
  for (const partial of [{ maxAgentsPerSession: 2 }, { maxTotalTurnsPerSession: 10 }]) {
    const global = { ...partial, showTokenUsage: false, defaultMaxTurns: 8, debugCapturePaths: { personal: join(root, "logs") } };
    writeFileSync(globalFile, JSON.stringify(global));
    writeFileSync(projectFile, JSON.stringify(project));
    load();
    expect(read()).toEqual({ ...active, debugCapturePaths: { ...project.debugCapturePaths, ...global.debugCapturePaths } });
    for (const trusted of [false, true]) {
      if (trusted) rmSync(projectFile);
      expect(load(trusted)).toEqual(global);
      expect.soft(read()).toEqual({ ...cold, ...global, debugCapturePaths: { ...paths, ...global.debugCapturePaths } });
    }
  }
  rmSync(globalFile);
  load();
  expect(read()).toEqual(cold);
});

it("keeps explicit zeros and global-only preferences across an empty patch", () => {
  writeFileSync(globalFile, JSON.stringify({ maxAgentsPerSession: 2, maxTotalTurnsPerSession: 9, language: "zh", computerUse: true }));
  writeFileSync(projectFile, JSON.stringify({ maxAgentsPerSession: 0, maxTotalTurnsPerSession: 0, language: "en", computerUse: false }));
  load();
  applySettings({}, appliers);
  expect(manager.getSessionMaxSpawns()).toBe(0);
  expect(manager.getSessionMaxTurns()).toBe(0);
  expect(registry.isComputerUseEnabled()).toBe(true);
  expect(getLanguage()).toBe("zh");
  rmSync(globalFile);
  load();
  expect(registry.isComputerUseEnabled()).toBe(false);
  expect(getLanguage()).toBe("en");
});


it("patches one session limit, then clears the other on full reload", () => {
  manager.setSessionLimits({ maxAgentsPerSession: 4, maxTotalTurnsPerSession: 60 });
  applySettings({ maxAgentsPerSession: 0 }, appliers);
  expect(manager.getSessionMaxSpawns()).toBe(0);
  expect(manager.getSessionMaxTurns()).toBe(60);
  writeFileSync(globalFile, JSON.stringify({ maxAgentsPerSession: 2 }));
  load();
  expect(manager.getSessionMaxSpawns()).toBe(2);
  expect(manager.getSessionMaxTurns()).toBe(0);
});

it("publishes final capacity last and keeps already-dispatched budgets across a reload", async () => {
  const old = { defaultMaxTurns: 0, graceTurns: 2, maxEndHookRevisions: 1 };
  writeFileSync(projectFile, JSON.stringify({ ...old, maxConcurrent: 1, orchestrationMode: "swarm" }));
  load();
  const seen: unknown[] = [];
  let finish!: () => void;
  const first = new Promise<void>(resolve => { finish = resolve; });
  const run = vi.spyOn(runner, "runAgent").mockImplementation(async (_ctx, _type, prompt, options) => {
    seen.push([prompt, options.dispatchBudget, registry.getOrchestrationMode(), runner.getDefaultMaxTurns()]);
    if (prompt === "first") await first;
    return { responseText: "done", session: { dispose() {} } as any, aborted: false, steered: false };
  });
  const ctx = { cwd: root, sessionManager: { getSessionId: () => "settings-queue" }, isProjectTrusted: () => true } as any;
  const spawn = (prompt: string) => manager.spawn({} as any, ctx, "general-purpose", prompt, { description: prompt, isBackground: true });
  const running = spawn("first");
  const queued = spawn("queued");
  try {
    // Rewriting the global permission file invalidates queued authorization.
    // Change only the project overlay so the captured owner stays authorized.
    writeFileSync(projectFile, JSON.stringify({ maxConcurrent: 1 }));
    load();
    expect(manager.getRecord(queued)?.status).toBe("queued");
    expect(run).toHaveBeenCalledTimes(1);
    writeFileSync(projectFile, JSON.stringify({ maxConcurrent: 2, defaultMaxTurns: 12, orchestrationMode: "crew" }));
    load();
    await manager.getRecord(queued)!.promise;
    const next = spawn("next");
    await manager.getRecord(next)!.promise;
    expect(seen).toEqual([
      ["first", old, "swarm", undefined],
      ["queued", old, "crew", 12],
      ["next", { defaultMaxTurns: 12, graceTurns: 5, maxEndHookRevisions: 0 }, "crew", 12],
    ]);
  } finally {
    finish();
    await manager.getRecord(running)!.promise;
    rmSync(projectFile, { force: true });
    load();
  }
});
