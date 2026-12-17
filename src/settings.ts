import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AnimationStyle, OrchestrationMode } from "./agent-registry.js";
import { logger } from "./logger.js";
import { isProjectRootTrusted } from "./project-trust.js";
import type { JoinMode, PromptCompressionLevel } from "./types.js";
import type { DashboardKeybindingsOverride } from "./ui/dashboard-keybindings.js";
import { sanitizeDashboardKeybindings } from "./ui/dashboard-keybindings.js";
import type { FooterStatusConfig } from "./ui/footer-status-config.js";
import { sanitizeFooterStatusConfig } from "./ui/footer-status-config.js";

/** Optional override roots for local offline debug captures. */
export interface DebugCapturePathOverrides {
  project?: string;
  personal?: string;
}

export type { PromptCompressionLevel } from "./types.js";

export interface SubagentsSettings {
  maxConcurrent?: number;
  /** Persisted per-agent token cap for spend warnings; 0/omitted = off. */
  perAgentTokenLimit?: number;
  maxAgentsPerSession?: number;
  maxTotalTurnsPerSession?: number;
  /** 0 is the explicit unlimited marker. */
  defaultMaxTurns?: number;
  graceTurns?: number;
  /**
   * Max revision turns after a blocking `subagent:end` hook.
   * `0` (default) = fail closed on block with no revision attempt.
   */
  maxEndHookRevisions?: number;
  defaultJoinMode?: JoinMode;
  schedulingEnabled?: boolean;
  /**
   * Override the model used by spawned subagents.
   * - `"inherit"`: use the session-default (parent) model — useful when a
   *   built-in read-only agent's configured model (e.g. Explore's pinned
   *   `anthropic/claude-haiku-4-5`) is unreachable in this install.
   * - `"<provider>/<modelId>"`: pin a specific model.
   * - `undefined` (default): each agent uses its own configured model.
   */
  subagentModel?: string;
  /** Persisted motion profile; legacy single-spinner values remain valid. */
  animationStyle?: AnimationStyle;
  uiStyle?: "premium" | "retro" | "plain";
  showActivityStream?: boolean;
  showTokenUsage?: boolean;
  showTurnProgress?: boolean;
  /** Persistent AGENT TOP strip above the editor when agents are active (default: true). */
  showAgentTopWidget?: boolean;
  orchestrationMode?: OrchestrationMode;
  dashboardRefreshInterval?: number;
  promptCompressionLevel?: PromptCompressionLevel;
  debugCapture?: boolean;
  debugCapturePaths?: DebugCapturePathOverrides;
  /** Per-action key lists for the interactive dashboard and top view. */
  dashboardKeybindings?: DashboardKeybindingsOverride;
  /** Pi footer status slot configuration (the `subagents` bar). */
  footerStatus?: Partial<FooterStatusConfig>;
}

export interface SettingsAppliers {
  setMaxConcurrent: (value: number) => void;
  setPerAgentTokenLimit: (value: number) => void;
  setSessionLimits: (limits: { maxAgentsPerSession?: number; maxTotalTurnsPerSession?: number }) => void;
  setDefaultMaxTurns: (value: number) => void;
  setGraceTurns: (value: number) => void;
  setMaxEndHookRevisions: (value: number) => void;
  setDefaultJoinMode: (mode: JoinMode) => void;
  setSchedulingEnabled: (enabled: boolean) => void;
  setAnimationStyle: (style: AnimationStyle) => void;
  setUiStyle: (style: "premium" | "retro" | "plain") => void;
  setShowActivityStream: (enabled: boolean) => void;
  setShowTokenUsage: (enabled: boolean) => void;
  setShowTurnProgress: (enabled: boolean) => void;
  setShowAgentTopWidget: (enabled: boolean) => void;
  setOrchestrationMode: (mode: OrchestrationMode) => void;
  setDashboardRefreshInterval: (interval: number) => void;
  setPromptCompressionLevel: (level: PromptCompressionLevel) => void;
  setDebugCapture: (enabled: boolean) => void;
  setDebugCapturePaths: (paths: DebugCapturePathOverrides) => void;
  setDashboardKeybindings: (bindings?: DashboardKeybindingsOverride) => void;
  setFooterStatusConfig: (config?: Partial<FooterStatusConfig>) => void;
}

export interface SettingsGetters {
  getDefaultMaxTurns: () => number | undefined;
  getGraceTurns: () => number;
  getMaxEndHookRevisions: () => number;
  getDefaultJoinMode: () => JoinMode;
  isSchedulingEnabled: () => boolean;
}

export interface SettingsSetters {
  setDefaultMaxTurns: (value: number | undefined) => void;
  setGraceTurns: (value: number) => void;
  setMaxEndHookRevisions: (value: number) => void;
  setDefaultJoinMode: (mode: JoinMode) => void;
  setSchedulingEnabled: (enabled: boolean) => void;
}

export type SettingsEmit = (event: string, payload: unknown) => void;

const VALID_JOIN_MODES = ["async", "group", "smart", "swarm"] as const;
const VALID_ORCHESTRATION_MODES = ["auto", "single", "swarm", "crew"] as const;
export const VALID_ANIMATION_STYLES = [
  "orchestrator",
  "signals",
  "minimal",
  "reduced",
  "braille",
  "dots",
  "lines",
  "classic",
  "none",
] as const satisfies readonly AnimationStyle[];
const VALID_UI_STYLES = ["premium", "retro", "plain"] as const;
const VALID_COMPRESSION_LEVELS = ["minimal", "balanced", "aggressive"] as const;

const MAX_CONCURRENT_CEILING = 1024;
const MAX_AGENTS_PER_SESSION_CEILING = 10_000;
const MAX_TURNS_CEILING = 10_000;
const MAX_TOTAL_TURNS_PER_SESSION_CEILING = 100_000;
const GRACE_TURNS_CEILING = 1_000;
const MAX_END_HOOK_REVISIONS_CEILING = 10;
const DEPRECATED_SESSION_LIMIT_ALIASES = ["sessionMaxSpawns", "sessionMaxTurns"] as const;

function validateInt(
  raw: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const value = raw[key];
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

function validateEnum<T extends string>(
  raw: Record<string, unknown>,
  key: string,
  valid: readonly T[],
): T | undefined {
  const value = raw[key];
  return typeof value === "string" && (valid as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

/**
 * A `subagentModel` override must be either the literal `"inherit"` (fall back
 * to the session-default model) or a syntactically valid `"<provider>/<modelId>"`
 * pin with a non-empty provider and a non-empty modelId. Malformed values such
 * as `"provider"`, `"/model"`, or `"provider/"` are rejected here so they cannot
 * silently degrade to the parent-model fallback inside `resolveConfiguredModel` /
 * `resolveDefaultModel` (which would look like a broken pin, not an intentional
 * inherit). `modelId` may itself contain slashes, so only the first `/` splits.
 */
function isValidSubagentModel(value: string): boolean {
  if (value === "inherit") return true;
  const slashIdx = value.indexOf("/");
  return slashIdx > 0 && slashIdx < value.length - 1;
}

/** Drop fields that do not match the expected shape. */
function sanitize(raw: unknown): SubagentsSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const source = raw as Record<string, unknown>;
  const settings: SubagentsSettings = {};

  const integerFields = [
    ["maxConcurrent", 1, MAX_CONCURRENT_CEILING],
    ["perAgentTokenLimit", 0, 10_000_000],
    ["maxAgentsPerSession", 1, MAX_AGENTS_PER_SESSION_CEILING],
    ["maxTotalTurnsPerSession", 1, MAX_TOTAL_TURNS_PER_SESSION_CEILING],
    ["graceTurns", 1, GRACE_TURNS_CEILING],
    ["dashboardRefreshInterval", 100, 60_000],
  ] as const;

  for (const [key, min, max] of integerFields) {
    const value = validateInt(source, key, min, max, -1);
    if (value >= min) (settings as Record<string, unknown>)[key] = value;
  }

  // Migrate deprecated aliases into canonical keys without retaining duplicate state.
  if (settings.maxAgentsPerSession === undefined) {
    const legacy = validateInt(source, "sessionMaxSpawns", 1, MAX_AGENTS_PER_SESSION_CEILING, 0);
    if (legacy > 0) settings.maxAgentsPerSession = legacy;
  }
  if (settings.maxTotalTurnsPerSession === undefined) {
    const legacy = validateInt(source, "sessionMaxTurns", 1, MAX_TOTAL_TURNS_PER_SESSION_CEILING, 0);
    if (legacy > 0) settings.maxTotalTurnsPerSession = legacy;
  }

  const defaultMaxTurns = validateInt(source, "defaultMaxTurns", 0, MAX_TURNS_CEILING, -1);
  if (defaultMaxTurns >= 0) settings.defaultMaxTurns = defaultMaxTurns;

  // 0 is a valid explicit value (no revisions / fail-closed on block).
  const maxEndHookRevisions = validateInt(source, "maxEndHookRevisions", 0, MAX_END_HOOK_REVISIONS_CEILING, -1);
  if (maxEndHookRevisions >= 0) settings.maxEndHookRevisions = maxEndHookRevisions;

  const defaultJoinMode = validateEnum(source, "defaultJoinMode", VALID_JOIN_MODES);
  if (defaultJoinMode) settings.defaultJoinMode = defaultJoinMode;

  const animationStyle = validateEnum(source, "animationStyle", VALID_ANIMATION_STYLES);
  if (animationStyle) settings.animationStyle = animationStyle;

  const uiStyle = validateEnum(source, "uiStyle", VALID_UI_STYLES);
  if (uiStyle) settings.uiStyle = uiStyle;

  const orchestrationMode = validateEnum(source, "orchestrationMode", VALID_ORCHESTRATION_MODES);
  if (orchestrationMode) settings.orchestrationMode = orchestrationMode;

  const compression = validateEnum(source, "promptCompressionLevel", VALID_COMPRESSION_LEVELS);
  if (compression) settings.promptCompressionLevel = compression;

  // subagentModel override: accept only the documented shapes — "inherit"
  // (session-default fallback) or a syntactically valid "provider/modelId" pin.
  // Everything else (empty, malformed pins, non-strings) is dropped so each
  // agent keeps its own configured model (resolveConfiguredModel contract).
  if (typeof source.subagentModel === "string" && isValidSubagentModel(source.subagentModel)) {
    settings.subagentModel = source.subagentModel;
  }

  const booleanFields = [
    "schedulingEnabled",
    "showActivityStream",
    "showTokenUsage",
    "showTurnProgress",
    "showAgentTopWidget",
    "debugCapture",
  ] as const;
  for (const key of booleanFields) {
    if (typeof source[key] === "boolean") settings[key] = source[key];
  }

  const rawPaths = source.debugCapturePaths;
  if (rawPaths && typeof rawPaths === "object" && !Array.isArray(rawPaths)) {
    const pathSource = rawPaths as Record<string, unknown>;
    const paths: DebugCapturePathOverrides = {};
    if (typeof pathSource.project === "string" && pathSource.project) paths.project = pathSource.project;
    if (typeof pathSource.personal === "string" && pathSource.personal) paths.personal = pathSource.personal;
    if (paths.project !== undefined || paths.personal !== undefined) settings.debugCapturePaths = paths;
  }

  const dashboardKeybindings = sanitizeDashboardKeybindings(source.dashboardKeybindings);
  if (dashboardKeybindings) settings.dashboardKeybindings = dashboardKeybindings;

  const footerStatus = sanitizeFooterStatusConfig(source.footerStatus);
  if (footerStatus) settings.footerStatus = footerStatus;

  return settings;
}

function globalPath(): string {
  return join(getAgentDir(), "subagents.json");
}

function projectPath(cwd: string): string {
  return join(cwd, ".pi", "subagents.json");
}

function readSettingsFile(path: string): SubagentsSettings {
  if (!existsSync(path)) return {};
  try {
    return sanitize(JSON.parse(readFileSync(path, "utf-8")));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn(`Ignoring malformed settings at ${path}: ${reason}`);
    return {};
  }
}

export interface LoadSettingsOptions {
  /**
   * Whether the project directory is trusted. Defaults to the trust state
   * recorded at session start; when unknown this is false (fail-closed).
   */
  projectTrusted?: boolean;
}

function mergeTrustedProjectSettings(
  global: SubagentsSettings,
  project: SubagentsSettings,
): SubagentsSettings {
  const merged: SubagentsSettings = { ...global, ...project };
  if (project.debugCapturePaths) {
    // Personal capture roots are user-owned and may never be redirected by a
    // project file, even a trusted one.
    const paths: DebugCapturePathOverrides = {};
    if (project.debugCapturePaths.project !== undefined) paths.project = project.debugCapturePaths.project;
    if (global.debugCapturePaths?.personal !== undefined) paths.personal = global.debugCapturePaths.personal;
    if (paths.project !== undefined || paths.personal !== undefined) merged.debugCapturePaths = paths;
    else delete merged.debugCapturePaths;
  }
  return merged;
}

/** Load merged settings: global provides defaults, trusted project overrides. */
export function loadSettings(
  cwd: string = process.cwd(),
  options: LoadSettingsOptions = {},
): SubagentsSettings {
  const global = readSettingsFile(globalPath());
  const projectTrusted = options.projectTrusted ?? isProjectRootTrusted(cwd);
  if (!projectTrusted) return global;
  const project = readSettingsFile(projectPath(cwd));
  return mergeTrustedProjectSettings(global, project);
}

/** Resolve canonical session limits. */
export function resolveSessionLimits(settings: SubagentsSettings): {
  maxAgentsPerSession?: number;
  maxTotalTurnsPerSession?: number;
} | undefined {
  const { maxAgentsPerSession, maxTotalTurnsPerSession } = settings;
  if (typeof maxAgentsPerSession !== "number" && typeof maxTotalTurnsPerSession !== "number") {
    return undefined;
  }
  return { maxAgentsPerSession, maxTotalTurnsPerSession };
}

/** Prepare settings for persistence with canonical session-limit keys only. */
export function prepareSettingsForSave(settings: SubagentsSettings): SubagentsSettings {
  const limits = resolveSessionLimits(settings);
  const canonical = limits ? { ...settings, ...limits } : { ...settings };
  return stripDeprecatedSessionLimitAliases(canonical);
}

/** Persist project-local settings. Global defaults are never mutated. */
export function saveSettings(settings: SubagentsSettings, cwd: string = process.cwd()): boolean {
  const path = projectPath(cwd);
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(prepareSettingsForSave(settings), null, 2), "utf-8");
    return true;
  } catch {
    return false;
  }
}

/** Drop deprecated session-limit aliases before persisting canonical keys. */
export function stripDeprecatedSessionLimitAliases(settings: SubagentsSettings): SubagentsSettings {
  const copy = { ...settings };
  for (const key of DEPRECATED_SESSION_LIMIT_ALIASES) {
    delete (copy as Record<string, unknown>)[key];
  }
  return copy;
}

/** Apply persisted settings to in-memory state. */
export function applySettings(settings: SubagentsSettings, appliers: SettingsAppliers): void {
  if (typeof settings.maxConcurrent === "number") appliers.setMaxConcurrent(settings.maxConcurrent);
  if (typeof settings.perAgentTokenLimit === "number") appliers.setPerAgentTokenLimit(settings.perAgentTokenLimit);
  const sessionLimits = resolveSessionLimits(settings);
  if (sessionLimits) appliers.setSessionLimits(sessionLimits);
  if (typeof settings.defaultMaxTurns === "number") appliers.setDefaultMaxTurns(settings.defaultMaxTurns);
  if (typeof settings.graceTurns === "number") appliers.setGraceTurns(settings.graceTurns);
  if (typeof settings.maxEndHookRevisions === "number") {
    appliers.setMaxEndHookRevisions(settings.maxEndHookRevisions);
  }
  if (settings.defaultJoinMode) appliers.setDefaultJoinMode(settings.defaultJoinMode);
  if (typeof settings.schedulingEnabled === "boolean") appliers.setSchedulingEnabled(settings.schedulingEnabled);
  if (settings.animationStyle) appliers.setAnimationStyle(settings.animationStyle);
  if (settings.uiStyle) appliers.setUiStyle(settings.uiStyle);
  if (typeof settings.showActivityStream === "boolean") appliers.setShowActivityStream(settings.showActivityStream);
  if (typeof settings.showTokenUsage === "boolean") appliers.setShowTokenUsage(settings.showTokenUsage);
  if (typeof settings.showTurnProgress === "boolean") appliers.setShowTurnProgress(settings.showTurnProgress);
  if (typeof settings.showAgentTopWidget === "boolean") appliers.setShowAgentTopWidget(settings.showAgentTopWidget);
  if (settings.orchestrationMode) appliers.setOrchestrationMode(settings.orchestrationMode);
  if (typeof settings.dashboardRefreshInterval === "number") {
    appliers.setDashboardRefreshInterval(settings.dashboardRefreshInterval);
  }
  if (settings.promptCompressionLevel) appliers.setPromptCompressionLevel(settings.promptCompressionLevel);
  if (typeof settings.debugCapture === "boolean") appliers.setDebugCapture(settings.debugCapture);
  if (settings.debugCapturePaths !== undefined) appliers.setDebugCapturePaths(settings.debugCapturePaths);
  if (settings.dashboardKeybindings !== undefined) {
    appliers.setDashboardKeybindings(settings.dashboardKeybindings);
  }
  if (settings.footerStatus !== undefined) appliers.setFooterStatusConfig(settings.footerStatus);
}

export function persistToastFor(
  successMessage: string,
  persisted: boolean,
): { message: string; level: "info" | "warning" } {
  return persisted
    ? { message: successMessage, level: "info" }
    : { message: `${successMessage} (session only; failed to persist)`, level: "warning" };
}

// ---- R2: dispatch-captured limits and one-time change notices ----

/**
 * Settings values that are provably CAPTURED at dispatch rather than read
 * live at enforcement: `tools/agent.ts` bakes the effective max turns into
 * every spawn and the runner resolves it once per run, so a change reaches
 * only the NEXT dispatch. Live-enforced limits (maxAgentsPerSession at the
 * spawn gate, maxTotalTurnsPerSession at the turn gate, perAgentTokenLimit in
 * the spend check) are deliberately absent — they already apply to the
 * running session at the next enforcement point and never emit a notice.
 */
export interface CapturedDispatchLimits {
  /** Effective per-agent max turns; `undefined` = unlimited. */
  defaultMaxTurns?: number;
}

/** One-time notice that a dispatch-captured limit changed (R2). */
export interface CapturedLimitNotice {
  setting: "defaultMaxTurns";
  previous: number | undefined;
  next: number | undefined;
  /** Operator-facing message stating when the new value takes effect. */
  message: string;
}

/** Extract the dispatch-captured limits from a settings object (0 = unlimited). */
export function extractCapturedDispatchLimits(
  settings: SubagentsSettings | undefined,
): CapturedDispatchLimits {
  return {
    defaultMaxTurns:
      typeof settings?.defaultMaxTurns === "number" && settings.defaultMaxTurns > 0
        ? settings.defaultMaxTurns
        : undefined,
  };
}

/**
 * Diff previously-applied vs newly-applied dispatch-captured limits (R2).
 * Returns at most one notice per changed value. The caller feeds it once per
 * `subagents:settings_changed` event — which fires exactly once per accepted
 * settings change — so notices are once-per-change, never per turn. Returns
 * `[]` when nothing captured changed, including changes that only touch
 * live-enforced limits.
 */
export function capturedDispatchNotices(
  previous: CapturedDispatchLimits,
  next: CapturedDispatchLimits,
): CapturedLimitNotice[] {
  const notices: CapturedLimitNotice[] = [];
  if (previous.defaultMaxTurns !== next.defaultMaxTurns) {
    const from = previous.defaultMaxTurns ?? "unlimited";
    const to = next.defaultMaxTurns ?? "unlimited";
    notices.push({
      setting: "defaultMaxTurns",
      previous: previous.defaultMaxTurns,
      next: next.defaultMaxTurns,
      message:
        `Default max turns changed from ${from} to ${to}: the new value applies to agents ` +
        `dispatched from now on (next dispatch) — running agents keep the turn budget they were dispatched with.`,
    });
  }
  return notices;
}

export function applyAndEmitLoaded(
  appliers: SettingsAppliers,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
  options: LoadSettingsOptions = {},
): SubagentsSettings {
  const settings = loadSettings(cwd, options);
  applySettings(settings, appliers);
  emit("subagents:settings_loaded", { settings });
  return settings;
}

export function saveAndEmitChanged(
  snapshot: SubagentsSettings,
  successMessage: string,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
): { message: string; level: "info" | "warning" } {
  // Preserve file-only/expert settings (e.g. `subagentModel`) that
  // are not surfaced through the in-memory snapshot. They are consumed via
  // loadSettings() at spawn time and must survive a menu save round-trip; a
  // bare saveSettings(snapshot) would overwrite the project file and silently
  // wipe them. Merge the snapshot over the persisted project file first, so
  // any field absent from the snapshot is carried through unchanged.
  const persistedFile = readSettingsFile(projectPath(cwd));
  // A project save can never embed a personal capture path.
  const safeSnapshot = { ...snapshot };
  if (safeSnapshot.debugCapturePaths?.personal !== undefined) {
    const nextPaths = { ...safeSnapshot.debugCapturePaths };
    delete nextPaths.personal;
    safeSnapshot.debugCapturePaths = nextPaths;
  }
  const merged = prepareSettingsForSave({ ...persistedFile, ...safeSnapshot });
  const persisted = saveSettings(merged, cwd);
  emit("subagents:settings_changed", { settings: merged, persisted });
  return persistToastFor(successMessage, persisted);
}
