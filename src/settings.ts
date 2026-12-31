import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  rmdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { parseSettingsJson } from "./settings-json.js";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { AnimationStyle, OrchestrationMode } from "./agent-registry.js";
import { normalizeLanguage, setLanguage, t, type Language } from "./i18n.js";
import { defaultDebugProjectPath, SETTINGS_DEFAULTS } from "./settings-defaults.js";
import { logger } from "./logger.js";
import { isProjectRootTrusted } from "./project-trust.js";
import type { JoinMode, PromptCompressionLevel } from "./types.js";
import type { DashboardKeybindingsOverride } from "./ui/dashboard-keybindings.js";
import { sanitizeDashboardKeybindings } from "./ui/dashboard-keybindings.js";
import type { FooterStatusConfig } from "./ui/footer-status-config.js";
import { sanitizeFooterStatusConfig } from "./ui/footer-status-config.js";
import type { PermissionMode } from "./forge/permission-mode.js";
import { canonicalClaimPath } from "./forge/ledger.js";
import { isConcurrencyLimit, resolvePreference, type ConcurrencyKind, type ConcurrencyLimit, type PreferenceLayer } from "./execution-preferences.js";

/** Persisted permission section (redesign-permission-modes). Global-only. */
export interface ForgePermissionSection {
  version: 2;
  /** Global default; omitted = built-in standard. */
  global?: PermissionMode;
  /** Canonical project path -> explicit trusted-project override. */
  projects?: Record<string, { mode: PermissionMode }>;
}

/** Optional override roots for local offline debug captures. */
export interface DebugCapturePathOverrides {
  project?: string;
  personal?: string;
}

export type { PromptCompressionLevel } from "./types.js";

export interface SubagentsSettings {
  maxConcurrent?: number;
  /** Warning-only per-agent token threshold; 0/omitted = off. */
  perAgentTokenLimit?: number;
  /**
   * Positive per-session limit, `0` = explicit unlimited override (overrides
   * an inherited/global limit), absent = inherit from the global scope.
   */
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
   * - `"inherit"`: use the session-default (parent) model.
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
  /** Global computer-use feature switch (default false). */
  computerUse?: boolean;
  /** Global preference only; currently no safe progressive-disclosure adapter is available. */
  progressiveToolDisclosure?: boolean;
  workflowAutoStart?: boolean;
  /** Global-only preferences controlling whether new workflows may start from chat. */
  allowCrewFromChat?: boolean;
  allowSwarmFromChat?: boolean;
  allowDynamicFromChat?: boolean;
  /** Global management UI language (default en). */
  language?: Language;
  /** Global Forge permission section (v2). Global-only: project files can never
   * grant a mode, and untrusted projects never read or write project settings. */
  permission?: ForgePermissionSection;
  /**
   * Legacy (pre-0.7) flat global permission mode. Read for compatibility only;
   * new code never writes this key (see forge/permission-mode.ts).
   */
  permissionMode?: "standard" | "session" | "readOnly" | "yolo";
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
  setComputerUseEnabled: (enabled: boolean) => void;
  setLanguage: (language: Language) => void;
}

export interface SettingsGetters {
  getDefaultMaxTurns: () => number | undefined;
  getGraceTurns: () => number;
  getMaxEndHookRevisions: () => number;
  getDefaultJoinMode: () => JoinMode;
  isSchedulingEnabled: () => boolean;
  isComputerUseEnabled: () => boolean;
  getLanguage: () => Language;
}

export interface SettingsSetters {
  setDefaultMaxTurns: (value: number | undefined) => void;
  setGraceTurns: (value: number) => void;
  setMaxEndHookRevisions: (value: number) => void;
  setDefaultJoinMode: (mode: JoinMode) => void;
  setSchedulingEnabled: (enabled: boolean) => void;
  setComputerUseEnabled: (enabled: boolean) => void;
  setLanguage: (language: Language) => void;
}

export type SettingsEmit = (event: string, payload: unknown) => void;
export type GlobalSettingKey = "computerUse" | "progressiveToolDisclosure" | "workflowAutoStart" | "allowCrewFromChat" | "allowSwarmFromChat" | "allowDynamicFromChat" | "language";

const VALID_JOIN_MODES = ["async", "group", "smart", "swarm"] as const;
const VALID_ORCHESTRATION_MODES = ["auto", "single", "swarm", "crew"] as const;
const VALID_PERMISSION_MODES = ["standard", "session", "readOnly", "yolo"] as const;
const NEW_PERMISSION_MODES = ["standard", "readOnly", "yolo"] as const;

function isPermissionModeValue(value: unknown): value is "standard" | "session" | "readOnly" | "yolo" {
  return typeof value === "string" && (VALID_PERMISSION_MODES as readonly string[]).includes(value);
}

function isNewPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === "string" && (NEW_PERMISSION_MODES as readonly string[]).includes(value);
}

/** Fail-closed sanitizer for the v2 permission section; invalid values drop. */
function sanitizePermissionSection(raw: unknown): ForgePermissionSection | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  if (source.version !== 2) return undefined;
  const section: ForgePermissionSection = { version: 2 };
  if (isNewPermissionMode(source.global)) section.global = source.global;
  const projects = source.projects;
  if (projects && typeof projects === "object" && !Array.isArray(projects)) {
    const clean: Record<string, { mode: PermissionMode }> = {};
    for (const [key, value] of Object.entries(projects as Record<string, unknown>)) {
      if (!key || key.length > 1024 || /[\x00-\x1f]/.test(key)) continue;
      const mode = (value as Record<string, unknown> | null | undefined)?.mode;
      if (isNewPermissionMode(mode)) clean[key] = { mode };
    }
    if (Object.keys(clean).length > 0) section.projects = clean;
  }
  return section;
}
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

const GLOBAL_FILE_NAME = "forgeharness.json";
const LEGACY_FILE_NAME = "subagents.json";
const WORKFLOW_CHAT_KEYS = ["allowCrewFromChat", "allowSwarmFromChat", "allowDynamicFromChat"] as const;
const GLOBAL_ONLY_KEYS = ["computerUse", "progressiveToolDisclosure", "workflowAutoStart", ...WORKFLOW_CHAT_KEYS, "language", "permissionMode", "permission"] as const;
/** Global keys that generic snapshot saves may write; permission uses its v2 section writer. */
const GLOBAL_WRITABLE_KEYS = ["computerUse", "language"] as const;
const EDITABLE_KEYS = [
  "maxConcurrent",
  "perAgentTokenLimit",
  "maxAgentsPerSession",
  "maxTotalTurnsPerSession",
  "defaultMaxTurns",
  "graceTurns",
  "maxEndHookRevisions",
  "defaultJoinMode",
  "schedulingEnabled",
  "animationStyle",
  "uiStyle",
  "showActivityStream",
  "showTokenUsage",
  "showTurnProgress",
  "showAgentTopWidget",
  "dashboardRefreshInterval",
  "promptCompressionLevel",
  "computerUse",
  "progressiveToolDisclosure",
  "workflowAutoStart",
  ...WORKFLOW_CHAT_KEYS,
  "language",
] as const;

export type SettingsScope = "global" | "project";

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
 * A `subagentModel` override must be either the literal `"inherit"` or a
 * syntactically valid `"<provider>/<modelId>"` pin with a non-empty provider
 * and modelId. Malformed values are dropped so they cannot silently degrade to
 * the parent-model fallback.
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
    ["maxAgentsPerSession", 0, MAX_AGENTS_PER_SESSION_CEILING],
    ["maxTotalTurnsPerSession", 0, MAX_TOTAL_TURNS_PER_SESSION_CEILING],
    ["graceTurns", 1, GRACE_TURNS_CEILING],
    ["dashboardRefreshInterval", 100, 60_000],
  ] as const;

  for (const [key, min, max] of integerFields) {
    const value = validateInt(source, key, min, max, -1);
    if (value >= min) (settings as Record<string, unknown>)[key] = value;
  }

  // Migrate deprecated aliases whenever the canonical value is absent OR
  // invalid. Invalid canonical data must not mask a valid compatible alias.
  if (settings.maxAgentsPerSession === undefined) {
    const legacy = validateInt(source, "sessionMaxSpawns", 1, MAX_AGENTS_PER_SESSION_CEILING, -1);
    if (legacy > 0) settings.maxAgentsPerSession = legacy;
  }
  if (settings.maxTotalTurnsPerSession === undefined) {
    const legacy = validateInt(source, "sessionMaxTurns", 1, MAX_TOTAL_TURNS_PER_SESSION_CEILING, -1);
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
    "computerUse",
    "progressiveToolDisclosure",
    "workflowAutoStart",
    ...WORKFLOW_CHAT_KEYS,
  ] as const;
  for (const key of booleanFields) {
    if (typeof source[key] === "boolean") settings[key] = source[key];
  }

  if (source.language === "en" || source.language === "zh") {
    settings.language = source.language;
  }

  if (isPermissionModeValue(source.permissionMode)) {
    settings.permissionMode = source.permissionMode;
  }

  const permission = sanitizePermissionSection(source.permission);
  if (permission) settings.permission = permission;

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

function globalPaths(): { canonical: string; legacy: string } {
  const dir = getAgentDir();
  return {
    canonical: join(dir, GLOBAL_FILE_NAME),
    legacy: join(dir, LEGACY_FILE_NAME),
  };
}

function projectPaths(cwd: string): { canonical: string; legacy: string } {
  const dir = join(cwd, ".pi");
  return {
    canonical: join(dir, GLOBAL_FILE_NAME),
    legacy: join(dir, LEGACY_FILE_NAME),
  };
}

type RawReadResult =
  | { status: "missing" }
  | {
      status: "valid";
      path: string;
      raw: Record<string, unknown>;
      bytes: Buffer;
      isSymlink: boolean;
    }
  | { status: "corrupt"; path: string; reason: string }
  | { status: "unreadable"; path: string; reason: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissingError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function warnMalformed(path: string, reason: string): void {
  logger.warn(`Ignoring malformed settings at ${path}: ${reason}`);
}

function readSource(path: string): RawReadResult {
  let lstat;
  try {
    lstat = lstatSync(path);
  } catch (error) {
    if (isMissingError(error)) return { status: "missing" };
    const reason = errorMessage(error);
    logger.warn(`Unable to read settings at ${path}: ${reason}`);
    return { status: "unreadable", path, reason };
  }

  const isSymlink = lstat.isSymbolicLink();
  let targetStat = lstat;
  if (isSymlink) {
    try {
      targetStat = statSync(path);
    } catch (error) {
      const reason = errorMessage(error);
      logger.warn(`Unable to read settings at ${path}: ${reason}`);
      return { status: "unreadable", path, reason };
    }
  }
  if (!targetStat.isFile()) {
    const reason = "not a regular file";
    logger.warn(`Unable to read settings at ${path}: ${reason}`);
    return { status: "unreadable", path, reason };
  }

  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const reason = errorMessage(error);
    logger.warn(`Unable to read settings at ${path}: ${reason}`);
    return { status: "unreadable", path, reason };
  }

  let parsed: unknown;
  try {
    parsed = parseSettingsJson(path, bytes);
  } catch (error) {
    const reason = errorMessage(error);
    warnMalformed(path, reason);
    return { status: "corrupt", path, reason };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const reason = "settings root must be a JSON object";
    warnMalformed(path, reason);
    return { status: "corrupt", path, reason };
  }
  return {
    status: "valid",
    path,
    raw: parsed as Record<string, unknown>,
    bytes,
    isSymlink,
  };
}

function cloneRaw(raw: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(raw);
}

/** Remove keys that may only come from the global settings file. */
function filterProjectRaw(raw: Record<string, unknown>): Record<string, unknown> {
  const copy = cloneRaw(raw);
  for (const key of GLOBAL_ONLY_KEYS) delete copy[key];
  const paths = copy.debugCapturePaths;
  if (paths && typeof paths === "object" && !Array.isArray(paths)) {
    const pathRecord = paths as Record<string, unknown>;
    delete pathRecord.personal;
    if (pathRecord.project === undefined) delete copy.debugCapturePaths;
  }
  return copy;
}

function normalizeDeprecatedAliases(
  raw: Record<string, unknown>,
  removeAliases = true,
): Record<string, unknown> {
  // A malformed canonical value is not authoritative: retain a valid legacy
  // alias fallback before removing the deprecated key during unrelated saves.
  const canonicalAgents = validateInt(raw, "maxAgentsPerSession", 0, MAX_AGENTS_PER_SESSION_CEILING, -1);
  if (canonicalAgents < 0) {
    const legacy = validateInt(raw, "sessionMaxSpawns", 1, MAX_AGENTS_PER_SESSION_CEILING, -1);
    if (legacy > 0) raw.maxAgentsPerSession = legacy;
  }
  const canonicalTurns = validateInt(raw, "maxTotalTurnsPerSession", 0, MAX_TOTAL_TURNS_PER_SESSION_CEILING, -1);
  if (canonicalTurns < 0) {
    const legacy = validateInt(raw, "sessionMaxTurns", 1, MAX_TOTAL_TURNS_PER_SESSION_CEILING, -1);
    if (legacy > 0) raw.maxTotalTurnsPerSession = legacy;
  }
  if (removeAliases) {
    for (const key of DEPRECATED_SESSION_LIMIT_ALIASES) delete raw[key];
  }
  return raw;
}

function tempName(target: string): string {
  const suffix = `${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
  const base = target.split(/[\\/]/).pop() ?? "settings";
  return join(dirname(target), `.${base}.${suffix}`);
}

function writeTempSameDirectory(target: string, bytes: Buffer): string {
  mkdirSync(dirname(target), { recursive: true });
  const temp = tempName(target);
  let fd: number | undefined;
  try {
    fd = openSync(temp, "wx", 0o600);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    return temp;
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(temp); } catch { /* ignore */ }
    throw error;
  }
}

type PublishResult = "created" | "exists";

/** Atomic create that never overwrites an existing target. */
function atomicCreate(target: string, bytes: Buffer): PublishResult {
  const temp = writeTempSameDirectory(target, bytes);
  try {
    try {
      linkSync(temp, target);
      return "created";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST") return "exists";
      if (code !== "EPERM" && code !== "ENOSYS" && code !== "EXDEV" && code !== "EACCES") throw error;
    }
    try {
      copyFileSync(temp, target, fsConstants.COPYFILE_EXCL);
      return "created";
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") return "exists";
      throw error;
    }
  } finally {
    try { unlinkSync(temp); } catch { /* ignore */ }
  }
}

/** Atomic replace for an existing canonical file. */
function atomicReplace(target: string, bytes: Buffer): void {
  const temp = writeTempSameDirectory(target, bytes);
  try {
    renameSync(temp, target);
  } finally {
    try { unlinkSync(temp); } catch { /* ignore */ }
  }
}

function migrateLegacyFile(legacyPath: string, canonicalPath: string, bytes: Buffer): "created" | "exists" | "failed" {
  try {
    return atomicCreate(canonicalPath, bytes);
  } catch (error) {
    logger.warn(
      `Failed to migrate legacy settings at ${legacyPath} to ${canonicalPath}: ${errorMessage(error)}; using legacy settings read-only`,
    );
    return "failed";
  }
}

interface LoadedScope {
  settings: SubagentsSettings;
  raw: Record<string, unknown>;
}

function loadGlobalScope(): LoadedScope {
  const paths = globalPaths();
  const canonical = readSource(paths.canonical);
  if (canonical.status === "valid") {
    return { settings: sanitize(canonical.raw), raw: canonical.raw };
  }
  if (canonical.status === "corrupt" || canonical.status === "unreadable") {
    // Selected source is corrupt: never fall back to same-domain legacy.
    return { settings: {}, raw: {} };
  }

  const legacy = readSource(paths.legacy);
  if (legacy.status !== "valid") {
    return { settings: {}, raw: {} };
  }

  let effectiveRaw = legacy.raw;
  if (!legacy.isSymlink) {
    const migrated = migrateLegacyFile(paths.legacy, paths.canonical, legacy.bytes);
    if (migrated === "exists") {
      const winner = readSource(paths.canonical);
      if (winner.status === "valid") effectiveRaw = winner.raw;
      else return { settings: {}, raw: {} };
    }
  }
  return { settings: sanitize(effectiveRaw), raw: effectiveRaw };
}

function loadProjectScope(cwd: string): LoadedScope {
  const paths = projectPaths(cwd);
  const canonical = readSource(paths.canonical);
  if (canonical.status === "valid") {
    const raw = filterProjectRaw(canonical.raw);
    return { settings: sanitize(raw), raw };
  }
  if (canonical.status === "corrupt" || canonical.status === "unreadable") {
    return { settings: {}, raw: {} };
  }

  // Trusted project first read may fall back to legacy without copying.
  const legacy = readSource(paths.legacy);
  if (legacy.status === "valid") {
    const raw = filterProjectRaw(legacy.raw);
    return { settings: sanitize(raw), raw };
  }
  return { settings: {}, raw: {} };
}

function mergeTrustedProjectSettings(
  global: SubagentsSettings,
  project: SubagentsSettings,
): SubagentsSettings {
  const merged: SubagentsSettings = { ...global, ...project };
  if (project.debugCapturePaths) {
    const paths: DebugCapturePathOverrides = {};
    if (project.debugCapturePaths.project !== undefined) paths.project = project.debugCapturePaths.project;
    if (global.debugCapturePaths?.personal !== undefined) paths.personal = global.debugCapturePaths.personal;
    if (paths.project !== undefined || paths.personal !== undefined) merged.debugCapturePaths = paths;
    else delete merged.debugCapturePaths;
  }
  // Global-only keys always come from the global scope.
  if (typeof global.computerUse === "boolean") merged.computerUse = global.computerUse;
  else delete merged.computerUse;
  // Persisted only for explicit UI selection; never project or activate it.
  if (typeof global.progressiveToolDisclosure === "boolean") merged.progressiveToolDisclosure = global.progressiveToolDisclosure;
  else delete merged.progressiveToolDisclosure;
  if (typeof global.workflowAutoStart === "boolean") merged.workflowAutoStart = global.workflowAutoStart;
  else delete merged.workflowAutoStart;
  if (global.language !== undefined) merged.language = global.language;
  else delete merged.language;
  if (global.permissionMode !== undefined) merged.permissionMode = global.permissionMode;
  else delete merged.permissionMode;
  if (global.permission !== undefined) merged.permission = global.permission;
  else delete merged.permission;
  return merged;
}

/**
 * Read the global v2 permission section (sanitized view). Project files can
 * never supply this section.
 */
export function readGlobalPermissionSection(): ForgePermissionSection | undefined {
  return loadGlobalScope().settings.permission;
}

/**
 * Persist the global v2 permission section, preserving every unrelated field
 * in the global settings file atomically. Returns false when the value is
 * invalid or the write fails.
 */
export function saveGlobalPermissionSection(section: ForgePermissionSection, projectKey?: string): boolean {
  const clean = sanitizePermissionSection(section);
  if (!clean || (projectKey && section.projects?.[projectKey] && !clean.projects?.[projectKey])) return false;
  // Patch just the edited layer over the latest raw file, including on a
  // concurrent first-create retry. Do not serialize the sanitized view over
  // another project's settings or future fields within the permission section.
  return saveScopePatch("global", process.cwd(), { permission: clean }, {
    replaceEditable: false, permissionEdit: { projectKey },
  }).ok;
}

function patchPermissionLayer(base: Record<string, unknown>, clean: ForgePermissionSection, key?: string): boolean {
  const old = base.permission;
  if (old !== undefined && !sanitizePermissionSection(old)) return false;
  const next: Record<string, unknown> = { ...(old as Record<string, unknown>), version: 2 };
  if (!key) {
    next.global = clean.global;
    // An explicit global edit (including clear) retires the legacy value.
    if (clean.global === undefined) next.globalMigrated = true;
  } else {
    if (next.projects !== undefined && (!next.projects || typeof next.projects !== "object" || Array.isArray(next.projects))) return false;
    const projects = { ...(next.projects as Record<string, Record<string, unknown>>) };
    if (clean.projects?.[key]) projects[key] = { ...projects[key], mode: clean.projects[key].mode };
    else delete projects[key];
    if (Object.keys(projects).length) next.projects = projects;
    else delete next.projects;
  }
  base.permission = next;
  return true;
}

type ConcurrencyRecord = Record<string, unknown>;
function objectRecord(value: unknown): ConcurrencyRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ConcurrencyRecord : undefined;
}

/** Resolve one independent class. Callers provide the built-in policy, not a guessed default. */
export function resolveConcurrencyPreference(input: {
  cwd: string; kind: ConcurrencyKind; defaultValue: ConcurrencyLimit;
  session?: ConcurrencyLimit; run?: ConcurrencyLimit; projectTrusted?: boolean;
}) {
  return concurrencyResolver(input.cwd, input.projectTrusted)(input);
}

function concurrencyResolver(cwd: string, projectTrusted?: boolean) {
  const trusted = projectTrusted ?? isProjectRootTrusted(cwd);
  const global = loadGlobalScope();
  const project = trusted ? loadProjectScope(cwd) : undefined;
  const section = objectRecord(global.raw.concurrency);
  const globalLayer = objectRecord(section?.global);
  const key = trusted ? canonicalClaimPath(cwd) : undefined;
  const projects = objectRecord(section?.projects);
  const projectLayer = key ? objectRecord(projects?.[key]) : undefined;
  const retired = key ? objectRecord(objectRecord(section?.projectMigrations)?.[key]) : undefined;
  return (input: { kind: ConcurrencyKind; defaultValue: ConcurrencyLimit; session?: ConcurrencyLimit; run?: ConcurrencyLimit }) => {
  const makeLayer = (raw: ConcurrencyRecord | undefined, legacy: unknown): PreferenceLayer<ConcurrencyLimit> => ({
    value: isConcurrencyLimit(raw?.[input.kind]) ? raw[input.kind] as ConcurrencyLimit : undefined,
    legacy: isConcurrencyLimit(legacy) ? legacy : undefined,
    migrated: objectRecord(raw?.migrated)?.[input.kind] === true,
  });
  return resolvePreference({ defaultValue: input.defaultValue, validate: isConcurrencyLimit, layers: {
    global: makeLayer(globalLayer, global.settings.maxConcurrent),
    project: trusted ? makeLayer(retired ? { ...projectLayer, migrated: {
      ...objectRecord(projectLayer?.migrated), ...retired,
    } } : projectLayer, project?.settings.maxConcurrent) : undefined,
    session: { value: input.session }, run: { value: input.run },
  } });
  };
}

export function resolveConcurrencyPreferences(input: {
  cwd: string; projectTrusted?: boolean; defaultValue: ConcurrencyLimit;
  session?: Partial<Record<ConcurrencyKind, ConcurrencyLimit>>;
}) {
  const resolve = concurrencyResolver(input.cwd, input.projectTrusted);
  return Object.fromEntries((["agent", "crew", "swarm", "dynamic"] as const).map(kind => [
    kind, resolve({ kind, defaultValue: input.defaultValue, session: input.session?.[kind] }),
  ])) as Record<ConcurrencyKind, ReturnType<typeof resolve>>;
}

/** Persist only one concurrency choice in the user file; undefined explicitly clears it. */
export function saveConcurrencyPreference(input: {
  cwd: string; kind: ConcurrencyKind; value?: ConcurrencyLimit; scope: "global" | "project"; projectTrusted?: boolean;
}): { ok: boolean; reason?: string } {
  if (input.value !== undefined && !isConcurrencyLimit(input.value)) return { ok: false, reason: "invalid concurrency limit" };
  if (input.scope === "project" && !(input.projectTrusted ?? isProjectRootTrusted(input.cwd))) return { ok: false, reason: "project is not trusted" };
  let key: string | undefined;
  try { if (input.scope === "project") key = canonicalClaimPath(input.cwd); }
  catch { return { ok: false, reason: "invalid project path" }; }
  return saveScopePatch("global", input.cwd, {}, { replaceEditable: false, concurrencyEdit: { kind: input.kind, value: input.value, key } });
}

export interface LoadSettingsOptions {
  /**
   * Whether the project directory is trusted. Defaults to the trust state
   * recorded at session start; when unknown this is false (fail-closed).
   */
  projectTrusted?: boolean;
}

/** Load merged settings: global provides defaults, trusted project overrides. */
export function loadSettings(
  cwd: string = process.cwd(),
  options: LoadSettingsOptions = {},
): SubagentsSettings {
  const globalScope = loadGlobalScope();
  const projectTrusted = options.projectTrusted ?? isProjectRootTrusted(cwd);
  const projectScope = projectTrusted ? loadProjectScope(cwd) : { settings: {}, raw: {} };
  return mergeTrustedProjectSettings(globalScope.settings, projectScope.settings);
}

/** Whether chat may originate a new workflow of this kind; only explicit global false disables it. */
export function workflowChatAllowed(kind: "crew" | "swarm" | "dynamic"): boolean {
  const key = kind === "crew" ? "allowCrewFromChat"
    : kind === "swarm" ? "allowSwarmFromChat"
    : "allowDynamicFromChat";
  return loadGlobalScope().settings[key] !== false;
}

/**
 * Load the project-scope settings only (sanitized, never merged with global).
 * Used by the menu to distinguish an explicit project override from an
 * inherited value; untrusted projects never read project files.
 */
export function loadProjectSettings(
  cwd: string = process.cwd(),
  options: LoadSettingsOptions = {},
): SubagentsSettings {
  const projectTrusted = options.projectTrusted ?? isProjectRootTrusted(cwd);
  if (!projectTrusted) return {};
  return loadProjectScope(cwd).settings;
}

type BaseReadResult =
  | { ok: true; raw: Record<string, unknown>; canonicalExists: boolean }
  | { ok: false; reason: string };

function readWriteBase(scope: SettingsScope, cwd: string, permissionEdit = false): BaseReadResult {
  const paths = scope === "global" ? globalPaths() : projectPaths(cwd);
  let canonicalLstat;
  try {
    canonicalLstat = lstatSync(paths.canonical);
  } catch (error) {
    if (!isMissingError(error)) {
      const reason = errorMessage(error);
      logger.warn(`Unable to inspect settings file at ${paths.canonical}: ${reason}`);
      return { ok: false, reason };
    }
    canonicalLstat = undefined;
  }

  if (canonicalLstat) {
    if (!canonicalLstat.isFile() || canonicalLstat.isSymbolicLink()) {
      const reason = "canonical settings path is not a regular file";
      logger.warn(`Refusing to save settings at ${paths.canonical}: ${reason}`);
      return { ok: false, reason };
    }
    if (permissionEdit && canonicalLstat.nlink !== 1) {
      return { ok: false, reason: "unsafe permission settings file" };
    }
    const canonical = readSource(paths.canonical);
    if (canonical.status !== "valid") {
      const reason = canonical.status === "missing" ? "canonical file disappeared" : canonical.reason;
      logger.warn(`Refusing to overwrite settings at ${paths.canonical}: ${reason}`);
      return { ok: false, reason };
    }
    const raw = scope === "project" ? filterProjectRaw(canonical.raw) : cloneRaw(canonical.raw);
    return {
      ok: true,
      raw: permissionEdit ? raw : normalizeDeprecatedAliases(raw, false),
      canonicalExists: true,
    };
  }

  const legacy = readSource(paths.legacy);
  if (legacy.status === "missing") {
    return { ok: true, raw: {}, canonicalExists: false };
  }
  if (legacy.status !== "valid") {
    const reason = legacy.reason;
    logger.warn(`Refusing to create settings at ${paths.canonical}: ${reason}`);
    return { ok: false, reason };
  }
  const raw = scope === "project" ? filterProjectRaw(legacy.raw) : cloneRaw(legacy.raw);
  return { ok: true, raw: permissionEdit ? raw : normalizeDeprecatedAliases(raw), canonicalExists: false };
}

function mergeSettingsPatch(
  scope: SettingsScope,
  baseRaw: Record<string, unknown>,
  patch: SubagentsSettings,
  replaceEditable: boolean,
): Record<string, unknown> {
  const raw = cloneRaw(baseRaw);
  const incoming = patch as Record<string, unknown>;
  const clean = sanitize(patch) as Record<string, unknown>;

  if (replaceEditable) {
    // Full settings saves replace menu/editable keys while preserving
    // file-only/expert fields such as subagentModel, dashboardKeybindings,
    // footerStatus, debugCapture settings and legacy orchestrationMode.
    for (const key of EDITABLE_KEYS) delete raw[key];
    // Full snapshots intentionally replace session limits; do not let an old
    // deprecated alias repopulate a key that the current snapshot omitted.
    for (const key of DEPRECATED_SESSION_LIMIT_ALIASES) delete raw[key];
  }
  // Explicit undefined clears a previously persisted optional setting.
  for (const key of Object.keys(incoming)) {
    if (incoming[key] === undefined) delete raw[key];
  }
  for (const [key, value] of Object.entries(clean)) {
    raw[key] = value;
  }
  normalizeDeprecatedAliases(raw, true);

  if (scope === "project") {
    for (const key of GLOBAL_ONLY_KEYS) delete raw[key];
    const paths = raw.debugCapturePaths;
    if (paths && typeof paths === "object" && !Array.isArray(paths)) {
      const pathRecord = paths as Record<string, unknown>;
      delete pathRecord.personal;
      if (pathRecord.project === undefined) delete raw.debugCapturePaths;
    }
  }
  return raw;
}

function patchConcurrencyLayer(base: Record<string, unknown>, edit: { kind: ConcurrencyKind; value?: ConcurrencyLimit; key?: string }): boolean {
  if (base.concurrency !== undefined && !objectRecord(base.concurrency)) return false;
  const section = { ...objectRecord(base.concurrency) };
  if (section.global !== undefined && !objectRecord(section.global)) return false;
  if (section.projects !== undefined && !objectRecord(section.projects)) return false;
  const projects = { ...objectRecord(section.projects) };
  const existing = edit.key ? projects[edit.key] : section.global;
  if (existing !== undefined && !objectRecord(existing)) return false;
  const layer = { ...objectRecord(existing) };
  if (layer.migrated !== undefined && !objectRecord(layer.migrated)) return false;
  const migrated = { ...objectRecord(layer.migrated), [edit.kind]: true };
  layer.migrated = migrated;
  if (edit.value === undefined) delete layer[edit.kind];
  else layer[edit.kind] = edit.value;
  if (edit.key) {
    // A cleared preference is not a project override. Keep only the migration
    // metadata separately so a temporarily missing legacy file cannot revive it.
    if (section.projectMigrations !== undefined && !objectRecord(section.projectMigrations)) return false;
    const migrations = { ...objectRecord(section.projectMigrations) };
    const prior = migrations[edit.key];
    if (prior !== undefined && !objectRecord(prior)) return false;
    migrations[edit.key] = { ...objectRecord(prior), ...migrated };
    section.projectMigrations = migrations;
    delete layer.migrated;
    if (Object.keys(layer).length) projects[edit.key] = layer;
    else delete projects[edit.key];
    if (Object.keys(projects).length) section.projects = projects;
    else delete section.projects;
  } else section.global = layer;
  base.concurrency = section;
  return true;
}

interface ScopeSaveResult {
  ok: boolean;
  written?: Record<string, unknown>;
  reason?: string;
}

function saveScopePatch(
  scope: SettingsScope,
  cwd: string,
  patch: SubagentsSettings,
  options: LoadSettingsOptions & { replaceEditable?: boolean; permissionEdit?: { projectKey?: string }; concurrencyEdit?: { kind: ConcurrencyKind; value?: ConcurrencyLimit; key?: string } } = {},
): ScopeSaveResult {
  if (scope === "project") {
    const trusted = options.projectTrusted ?? isProjectRootTrusted(cwd);
    if (!trusted) return { ok: false, reason: "project is not trusted" };
  }
  const paths = scope === "global" ? globalPaths() : projectPaths(cwd);

  const lockPath = paths.canonical + ".writer";
  try {
    mkdirSync(dirname(paths.canonical), { recursive: true });
    mkdirSync(lockPath, { mode: 0o700 });
  } catch (error) {
    const recovery = (error as NodeJS.ErrnoException).code === "EEXIST"
      ? " If no settings writer is active, remove the stale .writer directory and retry." : "";
    return { ok: false, reason: `settings writer unavailable at ${lockPath}: ${errorMessage(error)}.${recovery}` };
  }
  try {
  for (let attempt = 0; attempt < 3; attempt++) {
    const baseResult = readWriteBase(scope, cwd, !!options.permissionEdit);
    if (!baseResult.ok) return { ok: false, reason: baseResult.reason };
    const merged = options.permissionEdit || options.concurrencyEdit ? baseResult.raw
      : mergeSettingsPatch(scope, baseResult.raw, patch, options.replaceEditable !== false);
    if (options.concurrencyEdit && !patchConcurrencyLayer(merged, options.concurrencyEdit)) {
      return { ok: false, reason: "invalid concurrency section" };
    }
    if (options.permissionEdit && (!patch.permission || !patchPermissionLayer(merged, patch.permission, options.permissionEdit.projectKey))) {
      return { ok: false, reason: "invalid permission section" };
    }
    const bytes = Buffer.from(JSON.stringify(merged, null, 2), "utf8");

    try {
      if (baseResult.canonicalExists) {
        atomicReplace(paths.canonical, bytes);
        return { ok: true, written: merged };
      }
      const created = atomicCreate(paths.canonical, bytes);
      if (created === "created") return { ok: true, written: merged };
      // Concurrent first creator: re-read the winner and remix this edit over it.
    } catch (error) {
      const reason = errorMessage(error);
      logger.warn(`Failed to save settings at ${paths.canonical}: ${reason}`);
      return { ok: false, reason };
    }
  }
  const reason = "concurrent settings creation kept winning";
  logger.warn(`Failed to save settings at ${paths.canonical}: ${reason}`);
  return { ok: false, reason };
  } finally {
    try { rmdirSync(lockPath); } catch (error) { logger.warn(`Settings writer cleanup failed: ${errorMessage(error)}`); }
  }
}

/**
 * Persist one writable global setting without touching project files.
 * The legacy flat `permissionMode` is read-only compatibility input; new
 * permission writes must use saveGlobalPermissionSection()/the permission
 * menu and can never be routed through this generic setter.
 */
export function saveGlobalSetting(
  key: GlobalSettingKey,
  value: boolean | Language,
): boolean {
  if (key !== "computerUse" && key !== "progressiveToolDisclosure" && key !== "workflowAutoStart" && !WORKFLOW_CHAT_KEYS.includes(key as typeof WORKFLOW_CHAT_KEYS[number]) && key !== "language") return false;
  if ((key === "computerUse" || key === "progressiveToolDisclosure" || key === "workflowAutoStart" || WORKFLOW_CHAT_KEYS.includes(key as typeof WORKFLOW_CHAT_KEYS[number])) && typeof value !== "boolean") return false;
  if (key === "language" && value !== "en" && value !== "zh") return false;
  const patch: SubagentsSettings = key === "computerUse"
    ? { computerUse: value as boolean }
    : key === "workflowAutoStart" ? { workflowAutoStart: value as boolean }
    : key === "progressiveToolDisclosure" ? { progressiveToolDisclosure: value as boolean }
    : key === "allowCrewFromChat" ? { allowCrewFromChat: value as boolean }
    : key === "allowSwarmFromChat" ? { allowSwarmFromChat: value as boolean }
    : key === "allowDynamicFromChat" ? { allowDynamicFromChat: value as boolean }
    : { language: value as Language };
  return saveScopePatch("global", process.cwd(), patch, { replaceEditable: false }).ok;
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
  return {
    ...(typeof maxAgentsPerSession === "number" ? { maxAgentsPerSession } : {}),
    ...(typeof maxTotalTurnsPerSession === "number" ? { maxTotalTurnsPerSession } : {}),
  };
}

/** Prepare settings for persistence with canonical session-limit keys only. */
export function prepareSettingsForSave(settings: SubagentsSettings): SubagentsSettings {
  const limits = resolveSessionLimits(settings);
  const canonical = limits ? { ...settings, ...limits } : { ...settings };
  return stripDeprecatedSessionLimitAliases(canonical);
}

/** Persist project-local settings. Global defaults are never mutated. */
export function saveSettings(
  settings: SubagentsSettings,
  cwd: string = process.cwd(),
  options: LoadSettingsOptions = {},
): boolean {
  return saveScopePatch("project", cwd, settings, options).ok;
}

/** Drop deprecated session-limit aliases before persisting canonical keys. */
export function stripDeprecatedSessionLimitAliases(settings: SubagentsSettings): SubagentsSettings {
  const copy = { ...settings };
  for (const key of DEPRECATED_SESSION_LIMIT_ALIASES) {
    delete (copy as Record<string, unknown>)[key];
  }
  return copy;
}

/** Apply a patch without touching unrelated settings. */
export function applySettings(settings: SubagentsSettings, appliers: SettingsAppliers): void {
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
  if (typeof settings.computerUse === "boolean") appliers.setComputerUseEnabled(settings.computerUse);
  if (settings.language !== undefined) {
    appliers.setLanguage(normalizeLanguage(settings.language));
    setLanguage(settings.language);
  }
  // Setting concurrency can synchronously drain the queue. Publish it only
  // once, after all other consumers see the final configuration.
  if (typeof settings.maxConcurrent === "number") appliers.setMaxConcurrent(settings.maxConcurrent);
}

export function persistToastFor(
  successMessage: string,
  persisted: boolean,
): { message: string; level: "info" | "warning" } {
  return persisted
    ? { message: successMessage, level: "info" }
    : {
        message: t(
          `${successMessage} (session only; failed to persist)`,
          `${successMessage}（仅本会话生效；持久化失败）`,
        ),
        level: "warning",
      };
}

// ---- R2: dispatch-captured limits and one-time change notices ----

/** Settings values that are captured at dispatch rather than read live. */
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
 * Returns at most one notice per changed value.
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
      message: t(
        `Default max turns changed from ${from} to ${to}: the new value applies to agents ` +
          `dispatched from now on (next dispatch) — running agents keep the turn budget they were dispatched with.`,
        `默认最大轮次已从 ${from} 改为 ${to}：新值仅对之后派发的代理生效（下一次派发）— 运行中的代理保留派发时的轮次预算。`,
      ),
    });
  }
  return notices;
}

export interface CapturedLimitNoticeTracker {
  /** Reset the comparison baseline when a full load/session switch applies settings. */
  syncBaseline(settings: SubagentsSettings | undefined): void;
  /** Handle one `subagents:settings_changed` payload; notify only on real turn changes. */
  onSettingsChanged(payload: unknown): void;
  /** Current captured baseline (for diagnostics/tests). */
  baseline(): CapturedDispatchLimits;
}

export function createCapturedLimitNoticeTracker(sink: {
  emitEvent: (event: string, payload: unknown) => void;
  sendMessage: (message: string) => void;
}): CapturedLimitNoticeTracker {
  let captured = extractCapturedDispatchLimits(undefined);
  return {
    syncBaseline(settings) {
      captured = extractCapturedDispatchLimits(settings);
    },
    onSettingsChanged(payload) {
      const settingsPayload = (payload as { settings?: SubagentsSettings } | undefined)?.settings;
      if (!settingsPayload || !Object.prototype.hasOwnProperty.call(settingsPayload, "defaultMaxTurns")) return;
      const next = extractCapturedDispatchLimits(settingsPayload);
      for (const notice of capturedDispatchNotices(captured, next)) {
        sink.emitEvent("subagents:limit_change_notice", notice);
        sink.sendMessage(notice.message);
      }
      captured = next;
    },
    baseline() {
      return captured;
    },
  };
}

export function applyAndEmitLoaded(
  appliers: SettingsAppliers,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
  options: LoadSettingsOptions = {},
): SubagentsSettings {
  const settings = loadSettings(cwd, options);
  // Keep the event/return value sparse: only runtime consumers get defaults.
  // Empty overrides delegate to the dashboard/footer resolvers. The project
  // root is the session's cwd, not necessarily the extension process's cwd.
  applySettings({
    ...(SETTINGS_DEFAULTS satisfies SubagentsSettings),
    dashboardKeybindings: {},
    footerStatus: {},
    ...settings,
    language: normalizeLanguage(settings.language),
    debugCapturePaths: { project: defaultDebugProjectPath(cwd), ...settings.debugCapturePaths },
  }, appliers);
  emit("subagents:settings_loaded", { settings });
  return settings;
}

export interface SaveAndEmitOptions extends LoadSettingsOptions {
  scope?: SettingsScope;
  /** Stable edited-entry id; routes global-only edits to the global file. */
  settingId?: string;
  /**
   * Explicit narrow project patch for one edit. Only own keys are touched:
   * a number (including 0) is written, an own `undefined` deletes the key,
   * and omitted keys leave the persisted value untouched. Used where the
   * runtime effective snapshot cannot distinguish inheritance from an
   * explicit unlimited override (session limits).
   */
  projectPatch?: SubagentsSettings;
  /** Explicit global preference value; never inferred from the runtime snapshot. */
  globalPatch?: Partial<Pick<SubagentsSettings, "progressiveToolDisclosure" | "workflowAutoStart" | "allowCrewFromChat" | "allowSwarmFromChat" | "allowDynamicFromChat">>;
}

/**
 * Project keys owned by each menu-editable setting id. Project saves routed by
 * settingId patch ONLY these keys into the persisted project raw file, so
 * unrelated fields and global-inherited values (for example an inherited
 * defaultJoinMode) are never materialized into the project file and legacy
 * values such as orchestrationMode / defaultJoinMode "group" stay untouched.
 */
const PROJECT_SETTING_KEYS: Record<string, readonly (keyof SubagentsSettings)[]> = {
  maxConcurrent: ["maxConcurrent"],
  sessionLimits: ["maxAgentsPerSession", "maxTotalTurnsPerSession"],
  defaultMaxTurns: ["defaultMaxTurns"],
  graceTurns: ["graceTurns"],
  endHookRevisions: ["maxEndHookRevisions"],
  coordination: ["defaultJoinMode"],
  perAgentTokenLimit: ["perAgentTokenLimit"],
  scheduling: ["schedulingEnabled"],
  motionProfile: ["animationStyle"],
  uiStyle: ["uiStyle"],
  showActivityStream: ["showActivityStream"],
  showTokenUsage: ["showTokenUsage"],
  showTurnProgress: ["showTurnProgress"],
  showAgentTopWidget: ["showAgentTopWidget"],
  dashboardRefresh: ["dashboardRefreshInterval"],
  promptCompression: ["promptCompressionLevel"],
};

/** Build a narrow project patch for the keys present (own properties) in one setting id. */
function pickProjectSettingPatch(
  snapshot: SubagentsSettings,
  settingId: string,
): SubagentsSettings | undefined {
  const keys = PROJECT_SETTING_KEYS[settingId];
  if (!keys) return undefined;
  const source = snapshot as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(source, key)) {
      patch[key] = source[key];
    }
  }
  return patch as SubagentsSettings;
}

export interface ProjectSettingPatchResult {
  ok: boolean;
  /** Merged project view after a successful save (sanitized). */
  settings?: SubagentsSettings;
  reason?: string;
}

/**
 * Persist exactly one menu-owned project setting without rewriting unrelated
 * project keys or copying inherited global values into the project file.
 * Project files remain filtered for global-only keys (including the permission
 * section) by the shared saveScopePatch() path.
 */
export function saveProjectSettingPatch(
  settingId: string,
  snapshot: SubagentsSettings,
  cwd: string = process.cwd(),
  options: LoadSettingsOptions = {},
): ProjectSettingPatchResult {
  const patch = pickProjectSettingPatch(snapshot, settingId);
  if (!patch) return { ok: false, reason: "unknown project setting" };
  const result = saveScopePatch("project", cwd, patch, {
    projectTrusted: options.projectTrusted,
    replaceEditable: false,
  });
  return result.ok
    ? { ok: true, settings: sanitize(result.written) }
    : { ok: false, reason: result.reason };
}

export function saveAndEmitChanged(
  snapshot: SubagentsSettings,
  successMessage: string,
  emit: SettingsEmit,
  cwd: string = process.cwd(),
  options: SaveAndEmitOptions = {},
): { message: string; level: "info" | "warning"; error?: string } {
  // Legacy flat permissionMode is never written by new code. Reject this id
  // explicitly (no legacy key, and no fall-through to project files) while
  // keeping the permission menu's v2 section writer separate.
  if (options.settingId === "permissionMode" ||
      ((options.settingId === "progressiveToolDisclosure" || options.settingId === "workflowAutoStart" || WORKFLOW_CHAT_KEYS.includes(options.settingId as typeof WORKFLOW_CHAT_KEYS[number])) && options.scope === "project")) {
    emit("subagents:settings_changed", { settings: {}, persisted: false });
    return persistToastFor(successMessage, false);
  }
  const scope: SettingsScope = options.scope
    ?? (options.settingId === "computerUse" || options.settingId === "workflowAutoStart" || options.settingId === "progressiveToolDisclosure" || WORKFLOW_CHAT_KEYS.includes(options.settingId as typeof WORKFLOW_CHAT_KEYS[number]) || options.settingId === "language"
      ? "global"
      : "project");

  if (scope === "global") {
    const patch: SubagentsSettings = {};
    const keys = options.settingId === "computerUse"
      ? (["computerUse"] as const)
      : options.settingId === "workflowAutoStart" ? (["workflowAutoStart"] as const)
      : options.settingId === "progressiveToolDisclosure"
        ? (typeof options.globalPatch?.progressiveToolDisclosure === "boolean"
            ? (["progressiveToolDisclosure"] as const)
            : ([] as const))
        : WORKFLOW_CHAT_KEYS.includes(options.settingId as typeof WORKFLOW_CHAT_KEYS[number])
          ? (WORKFLOW_CHAT_KEYS.filter((key) => key === options.settingId && typeof options.globalPatch?.[key] === "boolean"))
        : options.settingId === "language"
          ? (["language"] as const)
          : GLOBAL_WRITABLE_KEYS.filter((key) => snapshot[key] !== undefined);
    for (const key of keys) {
      if (key === "computerUse" && typeof snapshot.computerUse === "boolean") {
        patch.computerUse = snapshot.computerUse;
      } else if (key === "workflowAutoStart" && typeof options.globalPatch?.workflowAutoStart === "boolean") {
        patch.workflowAutoStart = options.globalPatch.workflowAutoStart;
      } else if (key === "progressiveToolDisclosure" && typeof options.globalPatch?.progressiveToolDisclosure === "boolean") {
        patch.progressiveToolDisclosure = options.globalPatch.progressiveToolDisclosure;
      } else if (WORKFLOW_CHAT_KEYS.includes(key as typeof WORKFLOW_CHAT_KEYS[number]) && typeof options.globalPatch?.[key as typeof WORKFLOW_CHAT_KEYS[number]] === "boolean") {
        Object.assign(patch, { [key]: options.globalPatch[key as typeof WORKFLOW_CHAT_KEYS[number]] });
      } else if (key === "language" && (snapshot.language === "en" || snapshot.language === "zh")) {
        patch.language = snapshot.language;
      }
    }
    let persisted = false;
    let error: string | undefined;
    if (Object.keys(patch).length > 0) {
      const result = saveScopePatch("global", cwd, patch, { replaceEditable: false });
      persisted = result.ok;
      if (!result.ok) error = result.reason;
    }
    emit("subagents:settings_changed", { settings: persisted ? { ...patch } : {}, persisted });
    if (!persisted && options.globalPatch) {
      return { message: t("Not saved; current preference unchanged.", "未保存，当前偏好未变。"), level: "warning", ...(error ? { error } : {}) };
    }
    return { ...persistToastFor(successMessage, persisted), ...(error ? { error } : {}) };
  }

  const narrowPatch = options.projectPatch
    ?? (options.settingId
      ? pickProjectSettingPatch(snapshot, options.settingId)
      : undefined);
  const result = narrowPatch
    ? saveScopePatch("project", cwd, narrowPatch, {
        projectTrusted: options.projectTrusted,
        replaceEditable: false,
      })
    : saveScopePatch("project", cwd, snapshot, {
        projectTrusted: options.projectTrusted,
      });
  const persisted = result.ok;
  // Stable-id writes are narrow edits. Emit only their edited values so a
  // stale whole-disk snapshot cannot masquerade as a user turn-limit change.
  const effective = persisted
    ? narrowPatch
      ? sanitize(narrowPatch)
      : sanitize(result.written)
    : narrowPatch
      ? sanitize(narrowPatch)
      : {};
  emit("subagents:settings_changed", { settings: effective, persisted });
  return persistToastFor(successMessage, persisted);
}

/** Invalidate pending confirmations on any global settings rewrite, including off/on. */
export function workflowAutoStartRevision(): string | undefined {
  try {
    const file = globalPaths().canonical;
    const stamp = lstatSync(file, { bigint: true });
    if (!stamp.isFile() || (parseSettingsJson(file, readFileSync(file)) as Record<string, unknown> | null)?.workflowAutoStart !== true) return undefined;
    const after = lstatSync(file, { bigint: true });
    if (after.dev !== stamp.dev || after.ino !== stamp.ino || after.ctimeNs !== stamp.ctimeNs || after.mtimeNs !== stamp.mtimeNs) return undefined;
    return `${stamp.dev}:${stamp.ino}:${stamp.ctimeNs}:${stamp.mtimeNs}`;
  } catch { return undefined; }
}
