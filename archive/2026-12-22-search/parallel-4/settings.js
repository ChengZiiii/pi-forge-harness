import { closeSync, constants as fsConstants, copyFileSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, } from "node:fs";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { normalizeLanguage, setLanguage, t } from "./i18n.js";
import { logger } from "./logger.js";
import { isProjectRootTrusted } from "./project-trust.js";
import { sanitizeDashboardKeybindings } from "./ui/dashboard-keybindings.js";
import { sanitizeFooterStatusConfig } from "./ui/footer-status-config.js";
const VALID_JOIN_MODES = ["async", "group", "smart", "swarm"];
const VALID_ORCHESTRATION_MODES = ["auto", "single", "swarm", "crew"];
const VALID_PERMISSION_MODES = ["standard", "session", "readOnly", "yolo"];
function isPermissionModeValue(value) {
    return typeof value === "string" && VALID_PERMISSION_MODES.includes(value);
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
];
const VALID_UI_STYLES = ["premium", "retro", "plain"];
const VALID_COMPRESSION_LEVELS = ["minimal", "balanced", "aggressive"];
const MAX_CONCURRENT_CEILING = 1024;
const MAX_AGENTS_PER_SESSION_CEILING = 10_000;
const MAX_TURNS_CEILING = 10_000;
const MAX_TOTAL_TURNS_PER_SESSION_CEILING = 100_000;
const GRACE_TURNS_CEILING = 1_000;
const MAX_END_HOOK_REVISIONS_CEILING = 10;
const DEPRECATED_SESSION_LIMIT_ALIASES = ["sessionMaxSpawns", "sessionMaxTurns"];
const GLOBAL_FILE_NAME = "forgeharness.json";
const LEGACY_FILE_NAME = "subagents.json";
const GLOBAL_ONLY_KEYS = ["computerUse", "language", "permissionMode"];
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
    "language",
    "permissionMode",
];
function validateInt(raw, key, min, max, fallback) {
    const value = raw[key];
    return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
        ? value
        : fallback;
}
function validateEnum(raw, key, valid) {
    const value = raw[key];
    return typeof value === "string" && valid.includes(value)
        ? value
        : undefined;
}
/**
 * A `subagentModel` override must be either the literal `"inherit"` or a
 * syntactically valid `"<provider>/<modelId>"` pin with a non-empty provider
 * and modelId. Malformed values are dropped so they cannot silently degrade to
 * the parent-model fallback.
 */
function isValidSubagentModel(value) {
    if (value === "inherit")
        return true;
    const slashIdx = value.indexOf("/");
    return slashIdx > 0 && slashIdx < value.length - 1;
}
/** Drop fields that do not match the expected shape. */
function sanitize(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return {};
    const source = raw;
    const settings = {};
    const integerFields = [
        ["maxConcurrent", 1, MAX_CONCURRENT_CEILING],
        ["perAgentTokenLimit", 0, 10_000_000],
        ["maxAgentsPerSession", 1, MAX_AGENTS_PER_SESSION_CEILING],
        ["maxTotalTurnsPerSession", 1, MAX_TOTAL_TURNS_PER_SESSION_CEILING],
        ["graceTurns", 1, GRACE_TURNS_CEILING],
        ["dashboardRefreshInterval", 100, 60_000],
    ];
    for (const [key, min, max] of integerFields) {
        const value = validateInt(source, key, min, max, -1);
        if (value >= min)
            settings[key] = value;
    }
    // Migrate deprecated aliases into canonical keys without retaining duplicate state.
    if (settings.maxAgentsPerSession === undefined) {
        const legacy = validateInt(source, "sessionMaxSpawns", 1, MAX_AGENTS_PER_SESSION_CEILING, -1);
        if (legacy > 0)
            settings.maxAgentsPerSession = legacy;
    }
    if (settings.maxTotalTurnsPerSession === undefined) {
        const legacy = validateInt(source, "sessionMaxTurns", 1, MAX_TOTAL_TURNS_PER_SESSION_CEILING, -1);
        if (legacy > 0)
            settings.maxTotalTurnsPerSession = legacy;
    }
    const defaultMaxTurns = validateInt(source, "defaultMaxTurns", 0, MAX_TURNS_CEILING, -1);
    if (defaultMaxTurns >= 0)
        settings.defaultMaxTurns = defaultMaxTurns;
    // 0 is a valid explicit value (no revisions / fail-closed on block).
    const maxEndHookRevisions = validateInt(source, "maxEndHookRevisions", 0, MAX_END_HOOK_REVISIONS_CEILING, -1);
    if (maxEndHookRevisions >= 0)
        settings.maxEndHookRevisions = maxEndHookRevisions;
    const defaultJoinMode = validateEnum(source, "defaultJoinMode", VALID_JOIN_MODES);
    if (defaultJoinMode)
        settings.defaultJoinMode = defaultJoinMode;
    const animationStyle = validateEnum(source, "animationStyle", VALID_ANIMATION_STYLES);
    if (animationStyle)
        settings.animationStyle = animationStyle;
    const uiStyle = validateEnum(source, "uiStyle", VALID_UI_STYLES);
    if (uiStyle)
        settings.uiStyle = uiStyle;
    const orchestrationMode = validateEnum(source, "orchestrationMode", VALID_ORCHESTRATION_MODES);
    if (orchestrationMode)
        settings.orchestrationMode = orchestrationMode;
    const compression = validateEnum(source, "promptCompressionLevel", VALID_COMPRESSION_LEVELS);
    if (compression)
        settings.promptCompressionLevel = compression;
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
    ];
    for (const key of booleanFields) {
        if (typeof source[key] === "boolean")
            settings[key] = source[key];
    }
    if (source.language === "en" || source.language === "zh") {
        settings.language = source.language;
    }
    if (source.permissionMode === "standard" ||
        source.permissionMode === "session" ||
        source.permissionMode === "readOnly" ||
        source.permissionMode === "yolo") {
        settings.permissionMode = source.permissionMode;
    }
    const rawPaths = source.debugCapturePaths;
    if (rawPaths && typeof rawPaths === "object" && !Array.isArray(rawPaths)) {
        const pathSource = rawPaths;
        const paths = {};
        if (typeof pathSource.project === "string" && pathSource.project)
            paths.project = pathSource.project;
        if (typeof pathSource.personal === "string" && pathSource.personal)
            paths.personal = pathSource.personal;
        if (paths.project !== undefined || paths.personal !== undefined)
            settings.debugCapturePaths = paths;
    }
    const dashboardKeybindings = sanitizeDashboardKeybindings(source.dashboardKeybindings);
    if (dashboardKeybindings)
        settings.dashboardKeybindings = dashboardKeybindings;
    const footerStatus = sanitizeFooterStatusConfig(source.footerStatus);
    if (footerStatus)
        settings.footerStatus = footerStatus;
    return settings;
}
function globalPaths() {
    const dir = getAgentDir();
    return {
        canonical: join(dir, GLOBAL_FILE_NAME),
        legacy: join(dir, LEGACY_FILE_NAME),
    };
}
function projectPaths(cwd) {
    const dir = join(cwd, ".pi");
    return {
        canonical: join(dir, GLOBAL_FILE_NAME),
        legacy: join(dir, LEGACY_FILE_NAME),
    };
}
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}
function isMissingError(error) {
    return error?.code === "ENOENT";
}
function warnMalformed(path, reason) {
    logger.warn(`Ignoring malformed settings at ${path}: ${reason}`);
}
function readSource(path) {
    let lstat;
    try {
        lstat = lstatSync(path);
    }
    catch (error) {
        if (isMissingError(error))
            return { status: "missing" };
        const reason = errorMessage(error);
        logger.warn(`Unable to read settings at ${path}: ${reason}`);
        return { status: "unreadable", path, reason };
    }
    const isSymlink = lstat.isSymbolicLink();
    let targetStat = lstat;
    if (isSymlink) {
        try {
            targetStat = statSync(path);
        }
        catch (error) {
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
    let bytes;
    try {
        bytes = readFileSync(path);
    }
    catch (error) {
        const reason = errorMessage(error);
        logger.warn(`Unable to read settings at ${path}: ${reason}`);
        return { status: "unreadable", path, reason };
    }
    let parsed;
    try {
        parsed = JSON.parse(bytes.toString("utf8"));
    }
    catch (error) {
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
        raw: parsed,
        bytes,
        isSymlink,
    };
}
function cloneRaw(raw) {
    return JSON.parse(JSON.stringify(raw));
}
/** Remove keys that may only come from the global settings file. */
function filterProjectRaw(raw) {
    const copy = cloneRaw(raw);
    for (const key of GLOBAL_ONLY_KEYS)
        delete copy[key];
    const paths = copy.debugCapturePaths;
    if (paths && typeof paths === "object" && !Array.isArray(paths)) {
        const pathRecord = paths;
        delete pathRecord.personal;
        if (pathRecord.project === undefined)
            delete copy.debugCapturePaths;
    }
    return copy;
}
function normalizeDeprecatedAliases(raw) {
    if (raw.maxAgentsPerSession === undefined) {
        const legacy = validateInt(raw, "sessionMaxSpawns", 1, MAX_AGENTS_PER_SESSION_CEILING, -1);
        if (legacy > 0)
            raw.maxAgentsPerSession = legacy;
    }
    if (raw.maxTotalTurnsPerSession === undefined) {
        const legacy = validateInt(raw, "sessionMaxTurns", 1, MAX_TOTAL_TURNS_PER_SESSION_CEILING, -1);
        if (legacy > 0)
            raw.maxTotalTurnsPerSession = legacy;
    }
    for (const key of DEPRECATED_SESSION_LIMIT_ALIASES)
        delete raw[key];
    return raw;
}
function tempName(target) {
    const suffix = `${process.pid}.${Date.now()}.${randomBytes(6).toString("hex")}.tmp`;
    const base = target.split(/[\\/]/).pop() ?? "settings";
    return join(dirname(target), `.${base}.${suffix}`);
}
function writeTempSameDirectory(target, bytes) {
    mkdirSync(dirname(target), { recursive: true });
    const temp = tempName(target);
    let fd;
    try {
        fd = openSync(temp, "wx", 0o600);
        writeFileSync(fd, bytes);
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        return temp;
    }
    catch (error) {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { /* ignore */ }
        }
        try {
            unlinkSync(temp);
        }
        catch { /* ignore */ }
        throw error;
    }
}
/** Atomic create that never overwrites an existing target. */
function atomicCreate(target, bytes) {
    const temp = writeTempSameDirectory(target, bytes);
    try {
        try {
            linkSync(temp, target);
            return "created";
        }
        catch (error) {
            const code = error?.code;
            if (code === "EEXIST")
                return "exists";
            if (code !== "EPERM" && code !== "ENOSYS" && code !== "EXDEV" && code !== "EACCES")
                throw error;
        }
        try {
            copyFileSync(temp, target, fsConstants.COPYFILE_EXCL);
            return "created";
        }
        catch (error) {
            if (error?.code === "EEXIST")
                return "exists";
            throw error;
        }
    }
    finally {
        try {
            unlinkSync(temp);
        }
        catch { /* ignore */ }
    }
}
/** Atomic replace for an existing canonical file. */
function atomicReplace(target, bytes) {
    const temp = writeTempSameDirectory(target, bytes);
    try {
        renameSync(temp, target);
    }
    finally {
        try {
            unlinkSync(temp);
        }
        catch { /* ignore */ }
    }
}
function migrateLegacyFile(legacyPath, canonicalPath, bytes) {
    try {
        return atomicCreate(canonicalPath, bytes);
    }
    catch (error) {
        logger.warn(`Failed to migrate legacy settings at ${legacyPath} to ${canonicalPath}: ${errorMessage(error)}; using legacy settings read-only`);
        return "failed";
    }
}
function loadGlobalScope() {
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
            if (winner.status === "valid")
                effectiveRaw = winner.raw;
            else
                return { settings: {}, raw: {} };
        }
    }
    return { settings: sanitize(effectiveRaw), raw: effectiveRaw };
}
function loadProjectScope(cwd) {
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
function mergeTrustedProjectSettings(global, project) {
    const merged = { ...global, ...project };
    if (project.debugCapturePaths) {
        const paths = {};
        if (project.debugCapturePaths.project !== undefined)
            paths.project = project.debugCapturePaths.project;
        if (global.debugCapturePaths?.personal !== undefined)
            paths.personal = global.debugCapturePaths.personal;
        if (paths.project !== undefined || paths.personal !== undefined)
            merged.debugCapturePaths = paths;
        else
            delete merged.debugCapturePaths;
    }
    // Global-only keys always come from the global scope.
    if (typeof global.computerUse === "boolean")
        merged.computerUse = global.computerUse;
    else
        delete merged.computerUse;
    if (global.language !== undefined)
        merged.language = global.language;
    else
        delete merged.language;
    return merged;
}
/** Load merged settings: global provides defaults, trusted project overrides. */
export function loadSettings(cwd = process.cwd(), options = {}) {
    const globalScope = loadGlobalScope();
    const projectTrusted = options.projectTrusted ?? isProjectRootTrusted(cwd);
    const projectScope = projectTrusted ? loadProjectScope(cwd) : { settings: {}, raw: {} };
    return mergeTrustedProjectSettings(globalScope.settings, projectScope.settings);
}
function readWriteBase(scope, cwd) {
    const paths = scope === "global" ? globalPaths() : projectPaths(cwd);
    let canonicalLstat;
    try {
        canonicalLstat = lstatSync(paths.canonical);
    }
    catch (error) {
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
        const canonical = readSource(paths.canonical);
        if (canonical.status !== "valid") {
            const reason = canonical.status === "missing" ? "canonical file disappeared" : canonical.reason;
            logger.warn(`Refusing to overwrite settings at ${paths.canonical}: ${reason}`);
            return { ok: false, reason };
        }
        const raw = scope === "project" ? filterProjectRaw(canonical.raw) : cloneRaw(canonical.raw);
        return { ok: true, raw: normalizeDeprecatedAliases(raw), canonicalExists: true };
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
    return { ok: true, raw: normalizeDeprecatedAliases(raw), canonicalExists: false };
}
function mergeSettingsPatch(scope, baseRaw, patch, replaceEditable) {
    const raw = cloneRaw(baseRaw);
    const incoming = patch;
    const clean = sanitize(patch);
    if (replaceEditable) {
        // Full settings saves replace menu/editable keys while preserving
        // file-only/expert fields such as subagentModel, dashboardKeybindings,
        // footerStatus, debugCapture settings and legacy orchestrationMode.
        for (const key of EDITABLE_KEYS)
            delete raw[key];
    }
    // Explicit undefined clears a previously persisted optional setting.
    for (const key of Object.keys(incoming)) {
        if (incoming[key] === undefined)
            delete raw[key];
    }
    for (const [key, value] of Object.entries(clean)) {
        raw[key] = value;
    }
    normalizeDeprecatedAliases(raw);
    if (scope === "project") {
        for (const key of GLOBAL_ONLY_KEYS)
            delete raw[key];
        const paths = raw.debugCapturePaths;
        if (paths && typeof paths === "object" && !Array.isArray(paths)) {
            const pathRecord = paths;
            delete pathRecord.personal;
            if (pathRecord.project === undefined)
                delete raw.debugCapturePaths;
        }
    }
    return raw;
}
function saveScopePatch(scope, cwd, patch, options = {}) {
    if (scope === "project") {
        const trusted = options.projectTrusted ?? isProjectRootTrusted(cwd);
        if (!trusted)
            return { ok: false, reason: "project is not trusted" };
    }
    const paths = scope === "global" ? globalPaths() : projectPaths(cwd);
    for (let attempt = 0; attempt < 3; attempt++) {
        const baseResult = readWriteBase(scope, cwd);
        if (!baseResult.ok)
            return { ok: false, reason: baseResult.reason };
        const merged = mergeSettingsPatch(scope, baseResult.raw, patch, options.replaceEditable !== false);
        const bytes = Buffer.from(JSON.stringify(merged, null, 2), "utf8");
        try {
            if (baseResult.canonicalExists) {
                atomicReplace(paths.canonical, bytes);
                return { ok: true, written: merged };
            }
            const created = atomicCreate(paths.canonical, bytes);
            if (created === "created")
                return { ok: true, written: merged };
            // Concurrent first creator: re-read the winner and remix this edit over it.
        }
        catch (error) {
            const reason = errorMessage(error);
            logger.warn(`Failed to save settings at ${paths.canonical}: ${reason}`);
            return { ok: false, reason };
        }
    }
    const reason = "concurrent settings creation kept winning";
    logger.warn(`Failed to save settings at ${paths.canonical}: ${reason}`);
    return { ok: false, reason };
}
/** Persist one setting in the global settings file without touching project files. */
export function saveGlobalSetting(key, value) {
    if (key === "computerUse" && typeof value !== "boolean")
        return false;
    if (key === "language" && value !== "en" && value !== "zh")
        return false;
    if (key === "permissionMode" && value !== "standard" && value !== "session" && value !== "readOnly" && value !== "yolo") {
        return false;
    }
    const patch = key === "computerUse"
        ? { computerUse: value }
        : key === "permissionMode"
            ? { permissionMode: value }
            : { language: value };
    return saveScopePatch("global", process.cwd(), patch, { replaceEditable: false }).ok;
}
/** Resolve canonical session limits. */
export function resolveSessionLimits(settings) {
    const { maxAgentsPerSession, maxTotalTurnsPerSession } = settings;
    if (typeof maxAgentsPerSession !== "number" && typeof maxTotalTurnsPerSession !== "number") {
        return undefined;
    }
    return { maxAgentsPerSession, maxTotalTurnsPerSession };
}
/** Prepare settings for persistence with canonical session-limit keys only. */
export function prepareSettingsForSave(settings) {
    const limits = resolveSessionLimits(settings);
    const canonical = limits ? { ...settings, ...limits } : { ...settings };
    return stripDeprecatedSessionLimitAliases(canonical);
}
/** Persist project-local settings. Global defaults are never mutated. */
export function saveSettings(settings, cwd = process.cwd(), options = {}) {
    return saveScopePatch("project", cwd, settings, options).ok;
}
/** Drop deprecated session-limit aliases before persisting canonical keys. */
export function stripDeprecatedSessionLimitAliases(settings) {
    const copy = { ...settings };
    for (const key of DEPRECATED_SESSION_LIMIT_ALIASES) {
        delete copy[key];
    }
    return copy;
}
/** Apply persisted settings to in-memory state. */
export function applySettings(settings, appliers) {
    if (typeof settings.maxConcurrent === "number")
        appliers.setMaxConcurrent(settings.maxConcurrent);
    if (typeof settings.perAgentTokenLimit === "number")
        appliers.setPerAgentTokenLimit(settings.perAgentTokenLimit);
    const sessionLimits = resolveSessionLimits(settings);
    if (sessionLimits)
        appliers.setSessionLimits(sessionLimits);
    if (typeof settings.defaultMaxTurns === "number")
        appliers.setDefaultMaxTurns(settings.defaultMaxTurns);
    if (typeof settings.graceTurns === "number")
        appliers.setGraceTurns(settings.graceTurns);
    if (typeof settings.maxEndHookRevisions === "number") {
        appliers.setMaxEndHookRevisions(settings.maxEndHookRevisions);
    }
    if (settings.defaultJoinMode)
        appliers.setDefaultJoinMode(settings.defaultJoinMode);
    if (typeof settings.schedulingEnabled === "boolean")
        appliers.setSchedulingEnabled(settings.schedulingEnabled);
    if (settings.animationStyle)
        appliers.setAnimationStyle(settings.animationStyle);
    if (settings.uiStyle)
        appliers.setUiStyle(settings.uiStyle);
    if (typeof settings.showActivityStream === "boolean")
        appliers.setShowActivityStream(settings.showActivityStream);
    if (typeof settings.showTokenUsage === "boolean")
        appliers.setShowTokenUsage(settings.showTokenUsage);
    if (typeof settings.showTurnProgress === "boolean")
        appliers.setShowTurnProgress(settings.showTurnProgress);
    if (typeof settings.showAgentTopWidget === "boolean")
        appliers.setShowAgentTopWidget(settings.showAgentTopWidget);
    if (settings.orchestrationMode)
        appliers.setOrchestrationMode(settings.orchestrationMode);
    if (typeof settings.dashboardRefreshInterval === "number") {
        appliers.setDashboardRefreshInterval(settings.dashboardRefreshInterval);
    }
    if (settings.promptCompressionLevel)
        appliers.setPromptCompressionLevel(settings.promptCompressionLevel);
    if (typeof settings.debugCapture === "boolean")
        appliers.setDebugCapture(settings.debugCapture);
    if (settings.debugCapturePaths !== undefined)
        appliers.setDebugCapturePaths(settings.debugCapturePaths);
    if (settings.dashboardKeybindings !== undefined) {
        appliers.setDashboardKeybindings(settings.dashboardKeybindings);
    }
    if (settings.footerStatus !== undefined)
        appliers.setFooterStatusConfig(settings.footerStatus);
    appliers.setComputerUseEnabled(settings.computerUse === true);
    appliers.setLanguage(normalizeLanguage(settings.language));
    setLanguage(settings.language);
}
export function persistToastFor(successMessage, persisted) {
    return persisted
        ? { message: successMessage, level: "info" }
        : {
            message: t(`${successMessage} (session only; failed to persist)`, `${successMessage}（仅本会话生效；持久化失败）`),
            level: "warning",
        };
}
/** Extract the dispatch-captured limits from a settings object (0 = unlimited). */
export function extractCapturedDispatchLimits(settings) {
    return {
        defaultMaxTurns: typeof settings?.defaultMaxTurns === "number" && settings.defaultMaxTurns > 0
            ? settings.defaultMaxTurns
            : undefined,
    };
}
/**
 * Diff previously-applied vs newly-applied dispatch-captured limits (R2).
 * Returns at most one notice per changed value.
 */
export function capturedDispatchNotices(previous, next) {
    const notices = [];
    if (previous.defaultMaxTurns !== next.defaultMaxTurns) {
        const from = previous.defaultMaxTurns ?? "unlimited";
        const to = next.defaultMaxTurns ?? "unlimited";
        notices.push({
            setting: "defaultMaxTurns",
            previous: previous.defaultMaxTurns,
            next: next.defaultMaxTurns,
            message: t(`Default max turns changed from ${from} to ${to}: the new value applies to agents ` +
                `dispatched from now on (next dispatch) — running agents keep the turn budget they were dispatched with.`, `默认最大轮次已从 ${from} 改为 ${to}：新值仅对之后派发的代理生效（下一次派发）— 运行中的代理保留派发时的轮次预算。`),
        });
    }
    return notices;
}
export function createCapturedLimitNoticeTracker(sink) {
    let captured = extractCapturedDispatchLimits(undefined);
    return {
        syncBaseline(settings) {
            captured = extractCapturedDispatchLimits(settings);
        },
        onSettingsChanged(payload) {
            const settingsPayload = payload?.settings;
            if (!settingsPayload || !Object.prototype.hasOwnProperty.call(settingsPayload, "defaultMaxTurns"))
                return;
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
export function applyAndEmitLoaded(appliers, emit, cwd = process.cwd(), options = {}) {
    const settings = loadSettings(cwd, options);
    applySettings(settings, appliers);
    emit("subagents:settings_loaded", { settings });
    return settings;
}
export function saveAndEmitChanged(snapshot, successMessage, emit, cwd = process.cwd(), options = {}) {
    const scope = options.scope
        ?? (options.settingId === "computerUse" || options.settingId === "language" || options.settingId === "permissionMode"
            ? "global"
            : "project");
    if (scope === "global") {
        const patch = {};
        const keys = options.settingId === "computerUse"
            ? ["computerUse"]
            : options.settingId === "language"
                ? ["language"]
                : options.settingId === "permissionMode"
                    ? ["permissionMode"]
                    : GLOBAL_ONLY_KEYS.filter((key) => snapshot[key] !== undefined);
        for (const key of keys) {
            if (key === "computerUse" && typeof snapshot.computerUse === "boolean") {
                patch.computerUse = snapshot.computerUse;
            }
            else if (key === "language" && (snapshot.language === "en" || snapshot.language === "zh")) {
                patch.language = snapshot.language;
            }
            else if (key === "permissionMode" && isPermissionModeValue(snapshot.permissionMode)) {
                patch.permissionMode = snapshot.permissionMode;
            }
        }
        let persisted = false;
        if (Object.keys(patch).length > 0) {
            const result = saveScopePatch("global", cwd, patch, { replaceEditable: false });
            persisted = result.ok;
        }
        emit("subagents:settings_changed", { settings: { ...patch }, persisted });
        return persistToastFor(successMessage, persisted);
    }
    const result = saveScopePatch("project", cwd, snapshot, {
        projectTrusted: options.projectTrusted,
    });
    const effective = result.ok ? sanitize(result.written) : sanitize(snapshot);
    const persisted = result.ok;
    emit("subagents:settings_changed", { settings: effective, persisted });
    return persistToastFor(successMessage, persisted);
}
