/**
 * health-view.ts — TUI overlay for the `/agents → Health check` command.
 *
 * Renders a `HealthReport` as a read-only scrollable text buffer using
 * `ctx.ui.editor(...)`. The editor is the same primitive used by
 * "View execution tree" and the prompt-compression comparison view, so
 * the rendering cost is one offscreen buffer and keybindings come for
 * free (Esc/Enter to close).
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { t } from "../i18n.js";
import type { AgentManager } from "../agent-manager.js";
import {
  buildHealthReport,
  formatHealthReport,
  type BashAccelerationObservation,
  type BashBackgroundObservation,
  type BashHealthObservation,
  type HealthReport,
} from "../health-report.js";
import { permissionOwnerFromContext, resolveOwnerPermission, toolProvenance } from "../forge/permission-gate.js";
import { isFullYolo } from "../forge/permission-mode.js";
import { forgeSearchEnabled } from "../forge/tools/index.js";
import { listBackgroundTasks } from "../forge/shell/background.js";
import { isWebProjectEnvHost } from "../forge/shell/tool.js";
import type { SubagentScheduler } from "../schedule.js";
import type { SettingsGetters } from "../settings.js";
import type { SwarmCoordinator } from "../swarm-join.js";

export interface HealthViewDeps {
  manager: AgentManager;
  scheduler: SubagentScheduler;
  swarmJoin?: SwarmCoordinator | null;
  getters: SettingsGetters;
  /**
   * Optional host extension API. When provided, the report reads the live
   * `bash` tool definition/source and active selection from the host tool
   * registry. Without it (or an explicit `bash` observation) source ownership
   * is reported as unknown with the reason, never inferred.
   */
  pi?: ExtensionAPI;
  /** Optional explicit Bash observation (tests / host adapters). */
  bash?: BashHealthObservation;
}

function safeActiveToolsFromPrompt(ctx: ExtensionCommandContext): boolean | undefined {
  try {
    const options = ctx.getSystemPromptOptions?.();
    const selected = options?.selectedTools;
    return Array.isArray(selected) ? selected.includes("bash") : undefined;
  } catch {
    return undefined;
  }
}

function safeActiveToolsFromHost(pi: ExtensionAPI, fallback: boolean | undefined): boolean | undefined {
  try {
    const active = pi.getActiveTools?.();
    return Array.isArray(active) ? active.includes("bash") : fallback;
  } catch {
    return fallback;
  }
}

function observeShellSettingsBlocked(pi: ExtensionAPI | undefined): boolean | undefined {
  if (!pi) return undefined;
  try {
    const settings = pi.getSettings?.() as { shellPath?: unknown; shellCommandPrefix?: unknown } | undefined;
    if (!settings) return undefined;
    const hasPath = typeof settings.shellPath === "string" && settings.shellPath.length > 0;
    const hasPrefix = typeof settings.shellCommandPrefix === "string" && settings.shellCommandPrefix.length > 0;
    return hasPath || hasPrefix;
  } catch {
    return undefined;
  }
}

function observeBackground(
  ctx: ExtensionCommandContext,
  manager: AgentManager,
): BashBackgroundObservation {
  let approval: BashBackgroundObservation["approval"] = "unknown";
  let permissionMode: string | undefined;
  let permissionSource: string | undefined;
  try {
    const permission = resolveOwnerPermission(permissionOwnerFromContext(ctx));
    approval = isFullYolo(permission) ? "full-yolo" : "explicit";
    permissionMode = permission.mode;
    permissionSource = permission.source;
  } catch {
    // Permission resolution stays unknown; the report states that explicitly.
  }
  const interactiveConfirm = (() => {
    try { return ctx.hasUI === true && typeof ctx.ui?.confirm === "function"; } catch { return null; }
  })();
  let tasks: ReadonlyArray<{ status: string }> | undefined;
  try {
    tasks = listBackgroundTasks(ctx, manager).map(task => ({ status: task.status }));
  } catch {
    tasks = undefined;
  }
  return {
    approval,
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(permissionSource !== undefined ? { permissionSource } : {}),
    interactiveConfirm,
    ...(tasks !== undefined ? { tasks } : {}),
  };
}

function sourceObservation(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI | undefined,
  promptEnabled: boolean | undefined,
): BashHealthObservation {
  if (pi) {
    let tools: Array<{ name?: unknown; sourceInfo?: { source?: unknown; path?: unknown } }> | undefined;
    try {
      const all = pi.getAllTools?.();
      tools = Array.isArray(all) ? all : undefined;
    } catch {
      tools = undefined;
    }
    const enabled = safeActiveToolsFromHost(pi, promptEnabled) ?? null;
    if (!tools) {
      return {
        source: "unknown",
        registrar: "unknown",
        enabled,
        failureReasons: ["host tool registry is unavailable; bash source is unknown"],
      };
    }
    const bash = tools.find(tool => tool?.name === "bash");
    if (!bash) {
      return {
        source: "absent",
        registrar: "unknown",
        enabled: false,
        failureReasons: ["bash is not present in the host tool registry"],
      };
    }
    const info = bash.sourceInfo && typeof bash.sourceInfo === "object" ? bash.sourceInfo : {};
    const sourcePath = typeof info.path === "string" && info.path ? info.path : undefined;
    const provenance = toolProvenance(pi, "bash", "main");
    if (provenance === "forge") {
      const failureReasons: string[] = [];
      if (enabled === false) {
        failureReasons.push("Forge Bash is registered but not active in the host tool selection");
      }
      return {
        source: "forge",
        ...(sourcePath !== undefined ? { sourcePath } : {}),
        registrar: "forge",
        enabled,
        ...(isWebProjectEnvHost(pi) ? { webProjectEnv: true } : {}),
        ...(failureReasons.length > 0 ? { failureReasons } : {}),
      };
    }
    if (provenance === "builtin") {
      const failureReasons = ["Forge Bash takeover is not active; Pi builtin bash remains in place"];
      if (enabled === false) failureReasons.push("bash is not active in the host tool selection");
      return {
        source: "builtin",
        ...(sourcePath !== undefined ? { sourcePath } : {}),
        registrar: "other",
        enabled,
        failureReasons,
      };
    }
    const rawSource = typeof info.source === "string" && info.source ? info.source : "other";
    const piWebProject = rawSource === "inline" && sourcePath === "<inline:pi-web-project-command-environment>";
    const failureReasons = [
      piWebProject
        ? "Forge Bash takeover did not engage; Pi Web project-command bash remains active"
        : "bash is owned by another source; Forge does not preempt third-party tools",
    ];
    if (enabled === false) failureReasons.push("bash is not active in the host tool selection");
    return {
      source: piWebProject ? "pi-web-project" : rawSource,
      ...(sourcePath !== undefined ? { sourcePath } : {}),
      registrar: "other",
      enabled,
      failureReasons,
    };
  }
  return {
    source: "unknown",
    registrar: "unknown",
    enabled: promptEnabled ?? null,
    failureReasons: ["host tool registry is unavailable to the health view; bash source is unknown"],
  };
}

function observeBash(
  ctx: ExtensionCommandContext,
  deps: HealthViewDeps,
): BashHealthObservation {
  const promptEnabled = safeActiveToolsFromPrompt(ctx);
  const host = sourceObservation(ctx, deps.pi, promptEnabled);
  const shellSettingsBlocked = observeShellSettingsBlocked(deps.pi);
  const acceleration: BashAccelerationObservation = {
    searchEnabled: forgeSearchEnabled(),
    ...(shellSettingsBlocked !== undefined ? { blockedByShellSettings: shellSettingsBlocked } : {}),
  };
  const background = observeBackground(ctx, deps.manager);
  const explicit = deps.bash;
  const explicitSourceFields = explicit !== undefined && (
    explicit.source !== undefined ||
    explicit.registrar !== undefined ||
    explicit.enabled !== undefined ||
    explicit.enabled === null
  );
  const mergedFailureReasons = explicit?.failureReasons
    ?? (explicitSourceFields ? undefined : host.failureReasons);
  const merged: BashHealthObservation = {
    ...(explicitSourceFields ? {} : host),
    ...(explicit ?? {}),
    ...(mergedFailureReasons !== undefined ? { failureReasons: mergedFailureReasons } : {}),
    background: {
      ...background,
      ...(explicit?.background ?? {}),
    },
    acceleration: {
      ...acceleration,
      ...(explicit?.acceleration ?? {}),
    },
    cwd: explicit?.cwd ?? ctx.cwd,
  };
  return merged;
}

/**
 * Open the health-check overlay. Builds a fresh report (cheap) and
 * surfaces it as a read-only editor buffer. When the editor closes the
 * caller is free to re-open the menu.
 */
export async function showHealth(
  ctx: ExtensionCommandContext,
  deps: HealthViewDeps,
): Promise<HealthReport> {
  const report = buildHealthReport({
    manager: deps.manager,
    scheduler: deps.scheduler,
    swarmJoin: deps.swarmJoin ?? null,
    getters: deps.getters,
    bash: observeBash(ctx, deps),
  });
  const text = formatHealthReport(report);
  await ctx.ui.editor(t("Health check", "健康检查"), text);
  return report;
}
