import type { AnimationStyle, OrchestrationMode } from "./agent-registry.js";
import { type Language } from "./i18n.js";
import type { JoinMode, PromptCompressionLevel } from "./types.js";
import type { DashboardKeybindingsOverride } from "./ui/dashboard-keybindings.js";
import type { FooterStatusConfig } from "./ui/footer-status-config.js";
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
    /** Global management UI language (default en). */
    language?: Language;
    /**
     * Global Forge permission mode (default "standard"). Global-only: project
     * files and model input can never override it; invalid values are dropped
     * here and read back as standard (see forge/permission-mode.ts).
     */
    permissionMode?: "standard" | "session" | "readOnly" | "yolo";
}
export interface SettingsAppliers {
    setMaxConcurrent: (value: number) => void;
    setPerAgentTokenLimit: (value: number) => void;
    setSessionLimits: (limits: {
        maxAgentsPerSession?: number;
        maxTotalTurnsPerSession?: number;
    }) => void;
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
export type GlobalSettingKey = "computerUse" | "language" | "permissionMode";
export declare const VALID_ANIMATION_STYLES: readonly ["orchestrator", "signals", "minimal", "reduced", "braille", "dots", "lines", "classic", "none"];
export type SettingsScope = "global" | "project";
export interface LoadSettingsOptions {
    /**
     * Whether the project directory is trusted. Defaults to the trust state
     * recorded at session start; when unknown this is false (fail-closed).
     */
    projectTrusted?: boolean;
}
/** Load merged settings: global provides defaults, trusted project overrides. */
export declare function loadSettings(cwd?: string, options?: LoadSettingsOptions): SubagentsSettings;
/** Persist one setting in the global settings file without touching project files. */
export declare function saveGlobalSetting(key: GlobalSettingKey, value: boolean | Language | "standard" | "session" | "readOnly" | "yolo"): boolean;
/** Resolve canonical session limits. */
export declare function resolveSessionLimits(settings: SubagentsSettings): {
    maxAgentsPerSession?: number;
    maxTotalTurnsPerSession?: number;
} | undefined;
/** Prepare settings for persistence with canonical session-limit keys only. */
export declare function prepareSettingsForSave(settings: SubagentsSettings): SubagentsSettings;
/** Persist project-local settings. Global defaults are never mutated. */
export declare function saveSettings(settings: SubagentsSettings, cwd?: string, options?: LoadSettingsOptions): boolean;
/** Drop deprecated session-limit aliases before persisting canonical keys. */
export declare function stripDeprecatedSessionLimitAliases(settings: SubagentsSettings): SubagentsSettings;
/** Apply persisted settings to in-memory state. */
export declare function applySettings(settings: SubagentsSettings, appliers: SettingsAppliers): void;
export declare function persistToastFor(successMessage: string, persisted: boolean): {
    message: string;
    level: "info" | "warning";
};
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
export declare function extractCapturedDispatchLimits(settings: SubagentsSettings | undefined): CapturedDispatchLimits;
/**
 * Diff previously-applied vs newly-applied dispatch-captured limits (R2).
 * Returns at most one notice per changed value.
 */
export declare function capturedDispatchNotices(previous: CapturedDispatchLimits, next: CapturedDispatchLimits): CapturedLimitNotice[];
export interface CapturedLimitNoticeTracker {
    /** Reset the comparison baseline when a full load/session switch applies settings. */
    syncBaseline(settings: SubagentsSettings | undefined): void;
    /** Handle one `subagents:settings_changed` payload; notify only on real turn changes. */
    onSettingsChanged(payload: unknown): void;
    /** Current captured baseline (for diagnostics/tests). */
    baseline(): CapturedDispatchLimits;
}
export declare function createCapturedLimitNoticeTracker(sink: {
    emitEvent: (event: string, payload: unknown) => void;
    sendMessage: (message: string) => void;
}): CapturedLimitNoticeTracker;
export declare function applyAndEmitLoaded(appliers: SettingsAppliers, emit: SettingsEmit, cwd?: string, options?: LoadSettingsOptions): SubagentsSettings;
export interface SaveAndEmitOptions extends LoadSettingsOptions {
    scope?: SettingsScope;
    /** Stable edited-entry id; routes global-only edits to the global file. */
    settingId?: string;
}
export declare function saveAndEmitChanged(snapshot: SubagentsSettings, successMessage: string, emit: SettingsEmit, cwd?: string, options?: SaveAndEmitOptions): {
    message: string;
    level: "info" | "warning";
};
