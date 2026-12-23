/**
 * Unit tests for src/ui/health-view.ts — Bash diagnostics observation.
 *
 * `showHealth` must surface the actual host tool-registry ownership and
 * enablement when the host API is supplied, and stay explicitly unknown
 * (never guessed) when it is not. Timeouts, background capacity and the
 * read-only acceleration probe are reported from real policy/manager/probe
 * sources; tests inject observations only where host state is environment
 * dependent.
 */

import { describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { AgentManager } from "../src/agent-manager.js";
import type { SubagentScheduler } from "../src/schedule.js";
import type { SettingsGetters } from "../src/settings.js";
import { showHealth } from "../src/ui/health-view.js";

const scheduler = {
  isActive: () => false,
  list: () => [],
} as unknown as SubagentScheduler;

const getters: SettingsGetters = {
  getDefaultMaxTurns: () => undefined,
  getGraceTurns: () => 0,
  getMaxEndHookRevisions: () => 0,
  getDefaultJoinMode: () => "smart",
  isSchedulingEnabled: () => false,
  isComputerUseEnabled: () => false,
  getLanguage: () => "en",
};

function ctxStub(options: {
  selectedTools?: string[];
  hasUI?: boolean;
  confirm?: boolean;
  cwd?: string;
  sessionId?: string;
} = {}) {
  const editor = vi.fn(async (_title: string, _text: string) => undefined);
  const ctx = {
    cwd: options.cwd ?? "C:/project",
    hasUI: options.hasUI ?? false,
    ui: {
      editor,
      ...(options.confirm ? { confirm: vi.fn(async () => true) } : {}),
    },
    sessionManager: { getSessionId: () => options.sessionId ?? "health-session" },
    isProjectTrusted: () => false,
    getSystemPromptOptions: () => ({ selectedTools: options.selectedTools ?? [] }),
  } as unknown as ExtensionCommandContext;
  return { ctx, editor };
}

function piStub(
  tools: Array<{ name: string; sourceInfo?: { source?: string; path?: string } }>,
  activeTools: string[],
  settings: Record<string, unknown> = {},
): ExtensionAPI {
  return {
    getAllTools: () => tools,
    getActiveTools: () => activeTools,
    getSettings: () => settings,
  } as unknown as ExtensionAPI;
}

const FORGE_PATH = "C:/extensions/pi-forge/index.ts";
const forgeTools = [
  { name: "computer_status", sourceInfo: { source: "user", path: FORGE_PATH } },
  { name: "bash", sourceInfo: { source: "user", path: FORGE_PATH } },
];

describe("showHealth — Bash diagnostics", () => {
  it("reports Forge ownership from the live host registry and passes observed runtime diagnostics", async () => {
    const manager = new AgentManager();
    const { ctx, editor } = ctxStub({ selectedTools: ["bash"], hasUI: true, confirm: true });
    const report = await showHealth(ctx, {
      manager,
      scheduler,
      swarmJoin: null,
      getters,
      pi: piStub(forgeTools, ["bash"]),
      bash: {
        acceleration: { searchEnabled: true, available: true, backend: "ripgrep" },
        background: {
          approval: "full-yolo",
          permissionMode: "yolo",
          permissionSource: "global",
          interactiveConfirm: true,
          tasks: [{ status: "running" }],
        },
      },
    });

    expect(report.bash.source).toBe("forge");
    expect(report.bash.registrar).toBe("forge");
    expect(report.bash.sourcePath).toBe(FORGE_PATH);
    expect(report.bash.enabled).toBe(true);
    expect(report.bash.failureReasons).toEqual([]);
    expect(report.bash.background.approval).toBe("full-yolo");
    expect(report.bash.background.permissionMode).toBe("yolo");
    expect(report.bash.background.tasks).toMatchObject({ observed: true, total: 1, running: 1 });
    expect(report.bash.acceleration).toMatchObject({
      available: true, backend: "ripgrep", searchEnabled: true, blockedByShellSettings: false,
    });

    expect(editor).toHaveBeenCalledTimes(1);
    const text = editor.mock.calls[0][1];
    expect(text).toContain("## Bash / Shell");
    expect(text).toContain("source        : forge");
    expect(text).toContain("registrar     : forge");
    expect(text).toContain("enabled    : yes");
    expect(text).toContain("available (ripgrep)");
    expect(text).toContain("full YOLO auto-approval");
  });

  it("reports Forge Bash as disabled when the host active selection excludes bash", async () => {
    const manager = new AgentManager();
    const { ctx } = ctxStub({ selectedTools: ["read"] });
    const report = await showHealth(ctx, {
      manager,
      scheduler,
      swarmJoin: null,
      getters,
      pi: piStub(forgeTools, ["read"]),
      bash: { acceleration: { searchEnabled: false } },
    });
    expect(report.bash.source).toBe("forge");
    expect(report.bash.enabled).toBe(false);
    expect(report.bash.failureReasons).toContain("Forge Bash is registered but not active in the host tool selection");
    expect(report.bash.acceleration.failureReason).toBe("Forge search tools are disabled");
  });

  it("reports a third-party Bash owner without preempting it", async () => {
    const manager = new AgentManager();
    const { ctx } = ctxStub({ selectedTools: ["bash"] });
    const pi = piStub([
      { name: "computer_status", sourceInfo: { source: "user", path: FORGE_PATH } },
      { name: "bash", sourceInfo: { source: "user", path: "C:/extensions/third-party/index.ts" } },
    ], ["bash"]);
    const report = await showHealth(ctx, {
      manager,
      scheduler,
      swarmJoin: null,
      getters,
      pi,
      bash: { acceleration: { searchEnabled: true, available: false, failureReason: "rg not found on PATH" } },
    });
    expect(report.bash.source).toBe("user");
    expect(report.bash.sourcePath).toBe("C:/extensions/third-party/index.ts");
    expect(report.bash.registrar).toBe("other");
    expect(report.bash.enabled).toBe(true);
    expect(report.bash.failureReasons).toContain("bash is owned by another source; Forge does not preempt third-party tools");
    expect(report.bash.acceleration.failureReason).toBe("rg not found on PATH");
  });

  it("labels Pi Web project-command Bash when Forge takeover did not engage", async () => {
    const manager = new AgentManager();
    const { ctx } = ctxStub({ selectedTools: ["bash"] });
    const pi = piStub([
      { name: "computer_status", sourceInfo: { source: "user", path: FORGE_PATH } },
      { name: "bash", sourceInfo: { source: "inline", path: "<inline:pi-web-project-command-environment>" } },
    ], ["bash"]);
    const report = await showHealth(ctx, {
      manager,
      scheduler,
      swarmJoin: null,
      getters,
      pi,
      bash: { acceleration: { searchEnabled: false } },
    });
    expect(report.bash.source).toBe("pi-web-project");
    expect(report.bash.registrar).toBe("other");
    expect(report.bash.failureReasons).toContain("Forge Bash takeover did not engage; Pi Web project-command bash remains active");
  });

  it("keeps source unknown without a host registry but still reports active state, capacity and probe", async () => {
    const manager = new AgentManager();
    const { ctx } = ctxStub({ selectedTools: ["bash", "read"], hasUI: false });
    const report = await showHealth(ctx, { manager, scheduler, swarmJoin: null, getters });
    expect(report.bash.source).toBe("unknown");
    expect(report.bash.registrar).toBe("unknown");
    expect(report.bash.enabled).toBe(true);
    expect(report.bash.failureReasons).toEqual([
      "host tool registry is unavailable to the health view; bash source is unknown",
    ]);
    expect(report.bash.timeouts).toEqual({
      search: { defaultSeconds: 30, maxSeconds: 60 },
      ordinary: { defaultSeconds: 120, maxSeconds: 600 },
      build: { defaultSeconds: 600, maxSeconds: 3600 },
    });
    expect(report.bash.background.capacity).toEqual(manager.getBackgroundCapacity());
    expect(report.bash.background.tasks.observed).toBe(true);
    expect(report.bash.background.tasks.total).toBe(0);
  });

  it("reports configured shell path/prefix as an acceleration blocker without echoing the value", async () => {
    const manager = new AgentManager();
    const { ctx } = ctxStub({ selectedTools: ["bash"] });
    const prefixValue = "export SECRET_BUILD_FLAG=private-value";
    const pi = piStub(forgeTools, ["bash"], { shellCommandPrefix: prefixValue });
    const report = await showHealth(ctx, {
      manager,
      scheduler,
      swarmJoin: null,
      getters,
      pi,
    });
    expect(report.bash.acceleration).toMatchObject({
      available: false,
      backend: null,
      blockedByShellSettings: true,
      failureReason: "shell path or command prefix is configured",
    });
    expect(JSON.stringify(report)).not.toContain(prefixValue);
    expect(JSON.stringify(report)).not.toContain("SECRET_BUILD_FLAG");
  });
});
