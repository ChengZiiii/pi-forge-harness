/**
 * agent-registry.ts — Agent type definitions, configuration, and registry helpers.
 *
 * Provides functions for:
 * - Reloading custom agents from .pi/agents/*.md files
 * - Building type lists for tool descriptions
 * - Join mode and scheduling configuration
 */

import { SETTINGS_DEFAULTS, defaultDebugProjectPath } from "./settings-defaults.js";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getAgentConfig, getDefaultAgentNames, getUserAgentNames, registerAgents } from "./agent-types.js";
import { loadCustomAgents } from "./custom-agents.js";
import { isProjectRootTrusted } from "./project-trust.js";
import type { JoinMode, PromptCompressionLevel } from "./types.js";
import type { DashboardKeybindings, DashboardKeybindingsOverride } from "./ui/dashboard-keybindings.js";
import {
  DEFAULT_DASHBOARD_KEYBINDINGS,
  resolveDashboardKeybindings,
} from "./ui/dashboard-keybindings.js";
import type { FooterStatusConfig } from "./ui/footer-status-config.js";
import {
  DEFAULT_FOOTER_STATUS_CONFIG,
  resolveFooterStatusConfig,
} from "./ui/footer-status-config.js";

// ---- Join mode configuration ----

let defaultJoinMode: JoinMode = SETTINGS_DEFAULTS.defaultJoinMode;

/** Get the default join mode for background agents. */
export function getDefaultJoinMode(): JoinMode {
  return defaultJoinMode;
}

/** Set the default join mode for background agents. */
export function setDefaultJoinMode(mode: JoinMode): void {
  defaultJoinMode = mode;
}

// ---- Orchestration mode configuration ----

export type OrchestrationMode = "auto" | "single" | "swarm" | "crew";

// One Agent tool call should create one agent unless the user explicitly
// opts into automatic or multi-agent dispatch in project settings.
let defaultOrchestrationMode: OrchestrationMode = SETTINGS_DEFAULTS.orchestrationMode;

/** Get the default orchestration mode for agent execution. */
export function getOrchestrationMode(): OrchestrationMode {
  return defaultOrchestrationMode;
}

/** Set the default orchestration mode for agent execution. */
export function setOrchestrationMode(mode: OrchestrationMode): void {
  defaultOrchestrationMode = mode;
}

// ---- Dashboard refresh interval configuration ----

let dashboardRefreshInterval: number = SETTINGS_DEFAULTS.dashboardRefreshInterval;

/** Get the dashboard refresh interval in milliseconds. */
export function getDashboardRefreshInterval(): number {
  return dashboardRefreshInterval;
}

/** Set the dashboard refresh interval in milliseconds. */
export function setDashboardRefreshInterval(interval: number): void {
  dashboardRefreshInterval = interval;
}

// ---- Scheduling switch ----

// Store intent separately: the operator override is never a persistence value.
let schedulingEnabled: boolean = SETTINGS_DEFAULTS.schedulingEnabled;

export function getSchedulingPreference(): boolean {
  return schedulingEnabled;
}

export function isSchedulingBlocked(): boolean {
  return process.env.PI_FORGE_SCHEDULE_ENABLED === "0";
}

export function isSchedulingEnabled(): boolean {
  return schedulingEnabled && !isSchedulingBlocked();
}

/** Enable or disable scheduling. */
export function setSchedulingEnabled(enabled: boolean): void {
  schedulingEnabled = enabled;
}

// ---- Computer use switch ----

/**
 * Global computer-use feature switch persisted in the global settings file.
 * Defaults to disabled; when enabled, sessions may use desktop tools without
 * per-session or per-action authorization dialogs.
 */
let computerUseEnabled: boolean = SETTINGS_DEFAULTS.computerUse;

/** Check whether desktop computer use is enabled in settings. */
export function isComputerUseEnabled(): boolean {
  return computerUseEnabled;
}

/** Enable or disable the global computer-use feature switch. */
export function setComputerUseEnabled(enabled: boolean): void {
  computerUseEnabled = enabled;
}

// ---- Free-models-only switch (session-only, not persisted) ----

/**
 * Session-only flag: when true, subagents only use free (zero-cost) models.
 * Never persisted to disk — resets on process restart. Lets a session ride
 * out rate-limit/paid-model hiccups on free models without touching settings files.
 */
let freeModelsOnly = false;

/** Check if only free models should be used (session-only). */
export function isFreeModelsOnly(): boolean {
  return freeModelsOnly;
}

/** Enable or disable free-models-only mode (session-only). */
export function setFreeModelsOnly(enabled: boolean): void {
  freeModelsOnly = enabled;
}

/**
 * Motion profiles are backwards compatible with the original single-spinner
 * choices. Pack profiles select deterministic per-agent motion; `reduced`
 * freezes semantic glyphs while preserving state communication; `none` removes
 * motion glyphs entirely.
 */
export type AnimationStyle =
  | "orchestrator"
  | "signals"
  | "minimal"
  | "reduced"
  | "braille"
  | "dots"
  | "lines"
  | "classic"
  | "none";

export type UiStyle = "premium" | "retro" | "plain";

let activeUiStyle: UiStyle = SETTINGS_DEFAULTS.uiStyle;
let animationStyle: AnimationStyle = SETTINGS_DEFAULTS.animationStyle;

// ---- Display settings ----

let showActivityStream: boolean = SETTINGS_DEFAULTS.showActivityStream;
let showTokenUsage: boolean = SETTINGS_DEFAULTS.showTokenUsage;
let showTurnProgress: boolean = SETTINGS_DEFAULTS.showTurnProgress;
/** Persistent AGENT TOP strip above the editor (not a fullscreen overlay). */
let showAgentTopWidget: boolean = SETTINGS_DEFAULTS.showAgentTopWidget;

export function getAnimationStyle(): AnimationStyle {
  return animationStyle;
}

export function setAnimationStyle(style: AnimationStyle): void {
  animationStyle = style;
}

export function getUiStyle(): UiStyle {
  return activeUiStyle;
}

export function setUiStyle(style: UiStyle): void {
  activeUiStyle = style;
}

export function isShowActivityStream(): boolean {
  return showActivityStream;
}

export function setShowActivityStream(enabled: boolean): void {
  showActivityStream = enabled;
}

export function isShowTokenUsage(): boolean {
  return showTokenUsage;
}

export function setShowTokenUsage(enabled: boolean): void {
  showTokenUsage = enabled;
}

export function isShowTurnProgress(): boolean {
  return showTurnProgress;
}

export function setShowTurnProgress(enabled: boolean): void {
  showTurnProgress = enabled;
}

export function isShowAgentTopWidget(): boolean {
  return showAgentTopWidget;
}

export function setShowAgentTopWidget(enabled: boolean): void {
  showAgentTopWidget = enabled;
}

// ---- Prompt compression level ----

let promptCompressionLevel: PromptCompressionLevel = SETTINGS_DEFAULTS.promptCompressionLevel;

/** Get the current prompt compression level. */
export function getPromptCompressionLevel(): PromptCompressionLevel {
  return promptCompressionLevel;
}

/** Set the current prompt compression level. */
export function setPromptCompressionLevel(level: PromptCompressionLevel): void {
  promptCompressionLevel = level;
}

// ---- Debug-capture switch + path overrides ----

let debugCaptureEnabled: boolean = SETTINGS_DEFAULTS.debugCapture;

export function isDebugCaptureEnabled(): boolean {
  return debugCaptureEnabled;
}

export function setDebugCapture(enabled: boolean): void {
  debugCaptureEnabled = enabled;
}

let debugCapturePathOverrides: { project?: string; personal?: string } = {};

export function setDebugCapturePaths(paths: { project?: string; personal?: string }): void {
  debugCapturePathOverrides = {
    ...(paths?.project !== undefined ? { project: paths.project } : {}),
    ...(paths?.personal !== undefined ? { personal: paths.personal } : {}),
  };
}

export function getDebugCapturePaths(): { project: string; personal: string } {
  return {
    project: debugCapturePathOverrides.project ?? defaultDebugProjectPath(process.cwd()),
    personal: debugCapturePathOverrides.personal ?? join(getAgentDir(), "subagent-debug"),
  };
}

// ---- Dashboard keybindings ----

let dashboardKeybindings: DashboardKeybindings = DEFAULT_DASHBOARD_KEYBINDINGS;

export function getDashboardKeybindings(): DashboardKeybindings {
  return dashboardKeybindings;
}

export function setDashboardKeybindings(override?: DashboardKeybindingsOverride): void {
  dashboardKeybindings = resolveDashboardKeybindings(override);
}

// ---- Footer status bar ----

let footerStatusConfig: FooterStatusConfig = DEFAULT_FOOTER_STATUS_CONFIG;

export function getFooterStatusConfig(): FooterStatusConfig {
  return footerStatusConfig;
}

export function setFooterStatusConfig(override?: Partial<FooterStatusConfig>): void {
  footerStatusConfig = resolveFooterStatusConfig(override);
}

// ---- Custom agent reloading ----

export async function reloadCustomAgents(
  cwd: string = process.cwd(),
  options: { projectTrusted?: boolean; agentDir?: string } = {},
): Promise<void> {
  const projectTrusted = options.projectTrusted ?? isProjectRootTrusted(cwd);
  const userAgents = await loadCustomAgents(cwd, {
    projectTrusted,
    ...(options.agentDir ? { agentDir: options.agentDir } : {}),
  });
  registerAgents(userAgents);
}

// ---- Type list building ----

export function getModelLabelFromConfig(model: string): string {
  const name = model.includes("/") ? (model.split("/").pop() ?? model) : model;
  return name.replace(/-\d{8}$/, "");
}

export function buildTypeListText(): string {
  const defaultNames = getDefaultAgentNames();
  const userNames = getUserAgentNames();

  const defaultDescs = defaultNames.map((name) => {
    const config = getAgentConfig(name);
    const modelSuffix = config?.model ? ` (${getModelLabelFromConfig(config.model)})` : "";
    return `- ${name}: ${config?.description ?? name}${modelSuffix}`;
  });

  const customDescs = userNames.map((name) => {
    const config = getAgentConfig(name);
    return `- ${name}: ${config?.description ?? name}`;
  });

  return [
    "Default agents:",
    ...defaultDescs,
    ...(customDescs.length > 0 ? ["", "Custom agents:", ...customDescs] : []),
    "",
    `Custom agents can be defined in .pi/agents/<name>.md (project) or ${getAgentDir()}/agents/<name>.md (global) — they are picked up automatically. Project-level agents override global ones. Creating a .md file with the same name as a default agent overrides it.`,
  ].join("\n");
}
