/**
 * agent-registry.ts — Agent type definitions, configuration, and registry helpers.
 *
 * Provides functions for:
 * - Reloading custom agents from .pi/agents/*.md files
 * - Building type lists for tool descriptions
 * - Join mode and scheduling configuration
 */
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getAgentConfig, getDefaultAgentNames, getUserAgentNames, registerAgents } from "./agent-types.js";
import { loadCustomAgents } from "./custom-agents.js";
import { isProjectRootTrusted } from "./project-trust.js";
import { DEFAULT_DASHBOARD_KEYBINDINGS, resolveDashboardKeybindings, } from "./ui/dashboard-keybindings.js";
import { DEFAULT_FOOTER_STATUS_CONFIG, resolveFooterStatusConfig, } from "./ui/footer-status-config.js";
// ---- Join mode configuration ----
let defaultJoinMode = "smart";
/** Get the default join mode for background agents. */
export function getDefaultJoinMode() {
    return defaultJoinMode;
}
/** Set the default join mode for background agents. */
export function setDefaultJoinMode(mode) {
    defaultJoinMode = mode;
}
// One Agent tool call should create one agent unless the user explicitly
// opts into automatic or multi-agent dispatch in project settings.
let defaultOrchestrationMode = "single";
/** Get the default orchestration mode for agent execution. */
export function getOrchestrationMode() {
    return defaultOrchestrationMode;
}
/** Set the default orchestration mode for agent execution. */
export function setOrchestrationMode(mode) {
    defaultOrchestrationMode = mode;
}
// ---- Dashboard refresh interval configuration ----
let dashboardRefreshInterval = 750;
/** Get the dashboard refresh interval in milliseconds. */
export function getDashboardRefreshInterval() {
    return dashboardRefreshInterval;
}
/** Set the dashboard refresh interval in milliseconds. */
export function setDashboardRefreshInterval(interval) {
    dashboardRefreshInterval = interval;
}
// ---- Scheduling switch ----
/**
 * Master switch for the schedule subagent feature. Defaults to enabled.
 * Read once at extension init (before tool registration) so the Agent tool's
 * param schema reflects the persisted setting. Runtime toggles via /agents
 * → Settings short-circuit the menu entry + the execute-time addJob path
 * immediately, but the schema-level removal only takes effect on next
 * extension load (next pi session).
 */
let schedulingEnabled = true;
/** Check if scheduling is enabled. */
export function isSchedulingEnabled() {
    // Independent operator kill switch; persisted UI setting can only narrow this.
    return schedulingEnabled && process.env.PI_FORGE_SCHEDULE_ENABLED !== "0";
}
/** Enable or disable scheduling. */
export function setSchedulingEnabled(enabled) {
    schedulingEnabled = enabled;
}
// ---- Computer use switch ----
/**
 * Global computer-use feature switch persisted in the global settings file.
 * Defaults to disabled; when enabled, sessions may use desktop tools without
 * per-session or per-action authorization dialogs.
 */
let computerUseEnabled = false;
/** Check whether desktop computer use is enabled in settings. */
export function isComputerUseEnabled() {
    return computerUseEnabled;
}
/** Enable or disable the global computer-use feature switch. */
export function setComputerUseEnabled(enabled) {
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
export function isFreeModelsOnly() {
    return freeModelsOnly;
}
/** Enable or disable free-models-only mode (session-only). */
export function setFreeModelsOnly(enabled) {
    freeModelsOnly = enabled;
}
let activeUiStyle = "premium";
let animationStyle = "orchestrator";
// ---- Display settings ----
let showActivityStream = true;
let showTokenUsage = true;
let showTurnProgress = true;
/** Persistent AGENT TOP strip above the editor (not a fullscreen overlay). */
let showAgentTopWidget = true;
export function getAnimationStyle() {
    return animationStyle;
}
export function setAnimationStyle(style) {
    animationStyle = style;
}
export function getUiStyle() {
    return activeUiStyle;
}
export function setUiStyle(style) {
    activeUiStyle = style;
}
export function isShowActivityStream() {
    return showActivityStream;
}
export function setShowActivityStream(enabled) {
    showActivityStream = enabled;
}
export function isShowTokenUsage() {
    return showTokenUsage;
}
export function setShowTokenUsage(enabled) {
    showTokenUsage = enabled;
}
export function isShowTurnProgress() {
    return showTurnProgress;
}
export function setShowTurnProgress(enabled) {
    showTurnProgress = enabled;
}
export function isShowAgentTopWidget() {
    return showAgentTopWidget;
}
export function setShowAgentTopWidget(enabled) {
    showAgentTopWidget = enabled;
}
// ---- Prompt compression level ----
let promptCompressionLevel = "balanced";
/** Get the current prompt compression level. */
export function getPromptCompressionLevel() {
    return promptCompressionLevel;
}
/** Set the current prompt compression level. */
export function setPromptCompressionLevel(level) {
    promptCompressionLevel = level;
}
// ---- Debug-capture switch + path overrides ----
let debugCaptureEnabled = false;
export function isDebugCaptureEnabled() {
    return debugCaptureEnabled;
}
export function setDebugCapture(enabled) {
    debugCaptureEnabled = enabled;
}
let debugCapturePathOverrides = {};
export function setDebugCapturePaths(paths) {
    debugCapturePathOverrides = {
        ...(paths?.project !== undefined ? { project: paths.project } : {}),
        ...(paths?.personal !== undefined ? { personal: paths.personal } : {}),
    };
}
export function getDebugCapturePaths() {
    return {
        project: debugCapturePathOverrides.project ?? join(process.cwd(), ".pi", "subagent-debug"),
        personal: debugCapturePathOverrides.personal ?? join(getAgentDir(), "subagent-debug"),
    };
}
// ---- Dashboard keybindings ----
let dashboardKeybindings = DEFAULT_DASHBOARD_KEYBINDINGS;
export function getDashboardKeybindings() {
    return dashboardKeybindings;
}
export function setDashboardKeybindings(override) {
    dashboardKeybindings = resolveDashboardKeybindings(override);
}
// ---- Footer status bar ----
let footerStatusConfig = DEFAULT_FOOTER_STATUS_CONFIG;
export function getFooterStatusConfig() {
    return footerStatusConfig;
}
export function setFooterStatusConfig(override) {
    footerStatusConfig = resolveFooterStatusConfig(override);
}
// ---- Custom agent reloading ----
export async function reloadCustomAgents(cwd = process.cwd(), options = {}) {
    const projectTrusted = options.projectTrusted ?? isProjectRootTrusted(cwd);
    const userAgents = await loadCustomAgents(cwd, {
        projectTrusted,
        ...(options.agentDir ? { agentDir: options.agentDir } : {}),
    });
    registerAgents(userAgents);
}
// ---- Type list building ----
export function getModelLabelFromConfig(model) {
    const name = model.includes("/") ? (model.split("/").pop() ?? model) : model;
    return name.replace(/-\d{8}$/, "");
}
export function buildTypeListText() {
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
