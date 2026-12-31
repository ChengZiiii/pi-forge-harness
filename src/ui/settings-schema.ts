/**
 * settings-schema.ts — Single source of truth for the /agents → Settings menu.
 *
 * Every menu-editable setting is ONE descriptor entry here: stable `id`,
 * live `label()` (rendered into the picker), and an `edit()` flow. The menu
 * dispatches on the descriptor, never on label text, so labels can change
 * freely and a new setting is a new entry instead of edits in five files.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { progressiveDisclosureCapability } from "../forge/context-loading/index.js";
import type { AgentManager } from "../agent-manager.js";
import {
  type AnimationStyle,
  getAnimationStyle,
  getSchedulingPreference,
  isSchedulingBlocked,
  getDashboardRefreshInterval,
  getPromptCompressionLevel,
  getUiStyle,
  isShowActivityStream,
  isShowTokenUsage,
  isShowTurnProgress,
  setAnimationStyle,
  setDashboardRefreshInterval,
  setShowActivityStream,
  setShowTokenUsage,
  setShowTurnProgress,
  setUiStyle,
} from "../agent-registry.js";
import { format, getLanguage, languageMenuLabel, t, type Language } from "../i18n.js";
import { currentTrust } from "../current-trust.js";
import { resolvePermission, type PermissionMode, type ResolvedPermission } from "../forge/permission-mode.js";
import type { SubagentScheduler } from "../schedule.js";
import {
  loadProjectSettings,
  loadSettings,
  type SettingsGetters,
  type SettingsSetters,
  type SubagentsSettings,
} from "../settings.js";
import type { JoinMode } from "../types.js";
import { setSpinnerStyle } from "./animation.js";

type Ctx = ExtensionCommandContext;

/** Optional explicit project patch attached to a save notification. */
export interface SettingsSaveOptions {
  projectPatch?: SubagentsSettings;
  globalPatch?: Partial<Pick<SubagentsSettings, "progressiveToolDisclosure" | "workflowAutoStart" | "allowCrewFromChat" | "allowSwarmFromChat" | "allowDynamicFromChat">>;
  persistedOnlyFailure?: string;
}

/** Dependency bag threaded through every settings editor. */
export interface SettingsUiDeps {
  pi: ExtensionAPI;
  manager: AgentManager;
  scheduler: SubagentScheduler;
  concurrency?: ConcurrencySettingsAdapter;
  pageSettings?: SubagentsSettings;
  pageConcurrency?: Partial<Record<ConcurrencyKind, ConcurrencyPreferenceView>>;
  getters: SettingsGetters;
  setters: SettingsSetters;
  /** False once the originating session/snapshot/menu is stale. */
  isCurrent: () => boolean;
  /** Persist snapshot + notify after an accepted change, routed by stable id. */
  notifyApplied: (
    ctx: Ctx,
    message: string,
    settingId?: string,
    options?: SettingsSaveOptions,
  ) => void;
}

export interface SettingEntry {
  /** Stable dispatch id — routing never matches on label text. */
  id: string;
  /** Picker label including the live current value. */
  label: (deps: SettingsUiDeps, ctx?: Ctx) => string;
  /** Editor flow for the selected entry. */
  edit: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
  /** Purpose group this entry belongs to (drives the grouped navigation). */
  group: SettingsGroupId;
}

/**
 * Purpose groups for the settings menu. Order is the display order. Groups
 * with more than one entry open a select page; single-entry groups (General =
 * language, Context compaction = its atomic menu) are direct entries so no
 * group degenerates into an empty one-item sub-menu.
 */
export const SETTINGS_GROUPS = [
  "general",
  "permissionsDesktop",
  "concurrency",
  "contextCompression",
  "subagentRuns",
  "interfaceDisplay",
  "advanced",
] as const;

export type SettingsGroupId = (typeof SETTINGS_GROUPS)[number];

/** Bilingual group titles shown in the category picker and page titles. */
export const SETTINGS_GROUP_LABELS: Record<SettingsGroupId, { en: string; zh: string }> = {
  general: { en: "General", zh: "通用" },
  permissionsDesktop: { en: "Permissions & access control", zh: "权限与访问控制" },
  concurrency: { en: "Concurrency control", zh: "并发控制" },
  contextCompression: { en: "Context compaction", zh: "上下文压缩" },
  subagentRuns: { en: "Subagent runs", zh: "子代理运行" },
  interfaceDisplay: { en: "Interface & display", zh: "界面与显示" },
  advanced: { en: "Advanced", zh: "高级设置" },
};

export type SettingsScope = "global" | "project";

/** Permission mode has three scopes; Computer use remains global. */
export const SETTINGS_GROUP_SCOPES: Record<SettingsGroupId, SettingsScope | "layered"> = {
  general: "global",
  permissionsDesktop: "layered",
  concurrency: "layered",
  contextCompression: "global",
  subagentRuns: "project",
  interfaceDisplay: "project",
  advanced: "project",
};

/** Bilingual scope tag shown next to group/page titles. */
export function scopeTag(scope: SettingsScope | "layered"): string {
  if (scope === "layered") return t("session / trusted project / global", "会话 / 可信项目 / 全局");
  return scope === "global" ? t("global", "全局") : t("project", "项目");
}

/** Category and page title with its save scope, e.g. "General (global)" / "通用（全局）". */
export function groupMenuLabel(group: SettingsGroupId): string {
  const info = SETTINGS_GROUP_LABELS[group];
  const scope = scopeTag(SETTINGS_GROUP_SCOPES[group]);
  return t(`${info.en} (${scope})`, `${info.zh}（${scope}）`);
}

/**
 * Background agent result reporting. Legacy persisted value "group" keeps
 * loading via settings.ts but is only ever DISPLAYED as "smart"; it is never
 * offered, never written back, and never migrated.
 */
export const JOIN_REPORT_OPTIONS: ReadonlyArray<{
  mode: JoinMode;
  en: string;
  zh: string;
}> = [
  { mode: "smart", en: "Automatic grouping", zh: "自动汇总" },
  { mode: "async", en: "Individual notifications", zh: "逐个通知" },
  { mode: "swarm", en: "Dynamic group", zh: "动态协作组" },
];

/** Display value for a stored JOIN mode: legacy "group" renders as "smart". */
export function displayJoinMode(mode: JoinMode): JoinMode {
  return mode === "group" ? "smart" : mode;
}

// ── Shared editor helpers ────────────────────────────────────────────────

/** Session id for session-scoped display/state; absent in some host contexts. */
function sessionIdOf(ctx: Ctx | undefined): string | undefined {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

/** Strict decimal integer parser: rejects signs, decimals, exponents and trailing junk. */
function parseStrictInteger(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : undefined;
}

type ParsedLimitInput =
  | { ok: true; kind: "inherit" }
  | { ok: true; kind: "limit"; value: number }
  | { ok: false };

const MAX_AGENTS_PER_SESSION_CEILING = 10_000;
const MAX_TOTAL_TURNS_PER_SESSION_CEILING = 100_000;
const MAX_DEFAULT_TURNS_CEILING = 10_000;

function parseSessionLimitInput(raw: string, max: number): ParsedLimitInput {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "inherit" || trimmed === "继承") {
    return { ok: true, kind: "inherit" };
  }
  const value = parseStrictInteger(trimmed);
  if (value === undefined || value > max) return { ok: false };
  return { ok: true, kind: "limit", value };
}

function normalizeRuntimeLimit(value: number | undefined): number | undefined {
  return typeof value === "number" && value > 0 ? value : undefined;
}

function sameLimitAsInherited(
  desired: ParsedLimitInput,
  inherited: number | undefined,
): boolean {
  if (!desired.ok) return false;
  if (desired.kind === "inherit") return true;
  const inheritedValue = normalizeRuntimeLimit(inherited) ?? 0;
  return desired.value === inheritedValue;
}

function sameLimitAsOverride(
  desired: ParsedLimitInput,
  override: number | undefined,
): boolean {
  if (!desired.ok || desired.kind === "inherit") return false;
  return override === desired.value;
}

async function askInt(
  ctx: Ctx,
  prompt: string,
  current: number,
  min: number,
  max: number,
): Promise<number | undefined> {
  const value = await ctx.ui.input(prompt, String(current));
  if (!value) return undefined;
  const parsed = parseStrictInteger(value);
  if (parsed === undefined || parsed < min || parsed > max) {
    ctx.ui.notify(
      t(
        `Must be an integer from ${min} to ${max}.`,
        `必须是 ${min} 到 ${max} 之间的整数。`,
      ),
      "warning",
    );
    return undefined;
  }
  return parsed;
}

function schedulingRestriction(): string {
  return t("Inactive: PI_FORGE_SCHEDULE_ENABLED=0; reload after removing it", "实际关闭：PI_FORGE_SCHEDULE_ENABLED=0，解除后重新加载");
}

/** Boolean toggle entry. Persists unless `persist: false`. */
function toggleEntry(config: {
  id: string;
  group: SettingsGroupId;
  name: (current: boolean, deps: SettingsUiDeps) => string;
  get: (deps: SettingsUiDeps) => boolean;
  set: (deps: SettingsUiDeps, v: boolean) => void;
  onLabel?: () => string;
  offLabel?: () => string;
  note?: () => string;
  scope?: () => string;
  persist?: boolean;
  saveOptions?: (next: boolean) => SettingsSaveOptions | undefined;
}): SettingEntry {
  const on = config.onLabel ?? (() => t("enabled", "开启"));
  const off = config.offLabel ?? (() => t("disabled", "关闭"));
  return {
    id: config.id,
    group: config.group,
    label: (deps) => {
      const current = config.get(deps);
      const scope = config.scope?.();
      return t(
        `${config.name(current, deps)} (current: ${current ? on() : off()}${scope ? ` · ${scope}` : ""}${config.persist === false ? " — session-only" : ""})`,
        `${config.name(current, deps)}（当前：${current ? on() : off()}${scope ? ` · ${scope}` : ""}${config.persist === false ? " — 仅本会话" : ""}）`,
      );
    },
    edit: async (ctx, deps) => {
      if (!deps.isCurrent()) return;
      const next = !config.get(deps);
      config.set(deps, next);
      if (config.persist === false) {
        ctx.ui.notify(
          t(
            `${config.name(next, deps)} ${next ? "enabled" : "disabled"} — session-only, not persisted.`,
            `${config.name(next, deps)} 已${next ? "开启" : "关闭"} — 仅本会话生效，未持久化。`,
          ),
          "info",
        );
        return;
      }
      const valueLabel = next ? on() : off();
      const note = config.note?.();
      deps.notifyApplied(
        ctx,
        t(
          `${config.name(next, deps)} ${valueLabel}${note ? `. ${note}` : ""}`,
          `${config.name(next, deps)} 已${next ? "开启" : "关闭"}${note ? `。${note}` : ""}`,
        ),
        config.id,
        config.saveOptions ? {
          ...config.saveOptions(next),
          persistedOnlyFailure: t(`Not saved. Current value: ${config.get(deps) ? on() : off()}`, `未保存。当前值：${config.get(deps) ? on() : off()}`),
        } : undefined,
      );
    },
  };
}

/** Integer input entry (min..max, persists). */
function intEntry(config: {
  id: string;
  group: SettingsGroupId;
  name: () => string;
  get: (deps: SettingsUiDeps) => number;
  set: (deps: SettingsUiDeps, v: number) => void;
  min: number;
  max: number;
  prompt?: () => string;
}): SettingEntry {
  return {
    id: config.id,
    group: config.group,
    label: (deps) => {
      const value = config.get(deps);
      return t(
        `${config.name()} (current: ${value})`,
        `${config.name()}（当前：${value}）`,
      );
    },
    edit: async (ctx, deps) => {
      if (!deps.isCurrent()) return;
      const value = await askInt(
        ctx,
        config.prompt?.() ?? config.name(),
        config.get(deps),
        config.min,
        config.max,
      );
      if (value === undefined || !deps.isCurrent()) return;
      config.set(deps, value);
      deps.notifyApplied(
        ctx,
        t(`${config.name()} set to ${value}`, `${config.name()} 已设为 ${value}`),
        config.id,
      );
    },
  };
}

// ── The table ────────────────────────────────────────────────────────────

/** Motion profile options shared between entry and editor. */
export const MOTION_PROFILE_OPTIONS: ReadonlyArray<{
  profile: AnimationStyle;
  preview: string;
  description: string;
}> = [
  { profile: "orchestrator", preview: "⊙ ▖ ⌜ ◆ △", description: "semantic identities for explore, plan, build, review and validation (default)" },
  { profile: "signals", preview: "▁ ▍ ⣤ ▚", description: "telemetry, scanline and data-flow motion" },
  { profile: "minimal", preview: "⠁ • ◇ ◑", description: "restrained low-noise geometric motion" },
  { profile: "reduced", preview: "⊙ ┈ ⠏", description: "static semantic glyphs; no frame animation" },
  { profile: "braille", preview: "⠋", description: "single consistent braille spinner" },
  { profile: "dots", preview: "⠁", description: "single consistent dots spinner" },
  { profile: "lines", preview: "-", description: "single consistent ASCII spinner" },
  { profile: "classic", preview: "*", description: "static asterisk" },
  { profile: "none", preview: "·", description: "disable motion glyphs" },
];

const MOTION_DESCRIPTIONS_ZH: Record<AnimationStyle, string> = {
  orchestrator: "探索、规划、构建、审查与验证的语义图标（默认）",
  signals: "遥测、扫描线与数据流动效",
  minimal: "克制的低噪声几何动效",
  reduced: "静态语义图标；无逐帧动画",
  braille: "单一一致的盲文点阵加载动画",
  dots: "单一一致的点状加载动画",
  lines: "单一一致的 ASCII 加载动画",
  classic: "静态星号",
  none: "关闭动态图标",
};

const UI_STYLE_OPTIONS = [
  { style: "premium" as const, en: "premium — truecolor gradients and rounded connectors (default)", zh: "premium — 真彩色渐变与圆角连接线（默认）" },
  { style: "retro" as const, en: "retro — 16-color fallback and straight box lines", zh: "retro — 16 色回退与直角框线" },
  { style: "plain" as const, en: "plain — minimal markers, plain text with no ANSI styles", zh: "plain — 极简标记、纯文本无 ANSI 样式" },
];

/** Adapter implemented by the shared preference/session layer and supplied by integration. */
export type ConcurrencyKind = "agent" | "crew" | "swarm" | "dynamic";
export type ConcurrencyScope = "global" | "project" | "session";
export type ConcurrencyValue = number | "unlimited";
export interface ConcurrencyPreferenceView {
  effective: ConcurrencyValue;
  source: "default" | ConcurrencyScope;
  explicit: Partial<Record<ConcurrencyScope, ConcurrencyValue>>;
  inherited: Record<ConcurrencyScope, ConcurrencyValue>;
}
export interface ConcurrencySettingsAdapter {
  readPage?(ctx: Ctx): Record<ConcurrencyKind, ConcurrencyPreferenceView>;
  read(ctx: Ctx, kind: ConcurrencyKind): ConcurrencyPreferenceView;
  write(ctx: Ctx, kind: ConcurrencyKind, scope: ConcurrencyScope, value: ConcurrencyValue | undefined): boolean | "temporary" | Promise<boolean | "temporary">;
}
const CONCURRENCY_KINDS: readonly ConcurrencyKind[] = ["agent", "crew", "swarm", "dynamic"];
const CONCURRENCY_SCOPES: readonly ConcurrencyScope[] = ["session", "project", "global"];
function concurrencyValue(value: ConcurrencyValue): string {
  return value === "unlimited" ? t("unlimited", "不限") : String(value);
}
function concurrencyScope(scope: ConcurrencyScope | "default"): string {
  switch (scope) {
    case "session": return t("session", "会话");
    case "project": return t("trusted project", "可信项目");
    case "global": return t("global", "全局");
    case "default": return t("built-in", "内置");
  }
}
function concurrencyEntry(kind: ConcurrencyKind): SettingEntry {
  const name = kind === "agent" ? "Agent" : kind[0].toUpperCase() + kind.slice(1);
  return {
    id: `concurrency.${kind}`,
    group: "concurrency",
    label: (deps, ctx) => {
      if (!ctx || !deps.concurrency) return t(`${name}: unavailable`, `${name}：不可用`);
      try {
        const view = deps.pageConcurrency ? deps.pageConcurrency[kind] : deps.concurrency.read(ctx, kind);
        if (!view) return t(`${name}: unavailable`, `${name}：不可用`);
        return t(`${name}: ${concurrencyValue(view.effective)} · from ${concurrencyScope(view.source)}`, `${name}：${concurrencyValue(view.effective)} · 来源：${concurrencyScope(view.source)}`);
      } catch { return t(`${name}: unavailable`, `${name}：不可用`); }
    },
    edit: async (ctx, deps) => {
      const adapter = deps.concurrency;
      if (!adapter) { ctx.ui.notify(t("Concurrency preferences are unavailable.", "并发偏好暂不可用。"), "warning"); return; }
      while (deps.isCurrent()) {
        let view: ConcurrencyPreferenceView;
        try { view = adapter.read(ctx, kind); } catch { ctx.ui.notify(t("Cannot read concurrency preferences.", "无法读取并发偏好。"), "error"); return; }
        const language = getLanguage();
        const labels = CONCURRENCY_SCOPES.map(scope => {
          const explicit = view.explicit[scope];
          const value = explicit === undefined ? t("inherit", "继承") : concurrencyValue(explicit);
          const place = scope === "session" ? t("session storage", "会话存储") : t("user settings file", "用户设置文件");
          return `${concurrencyScope(scope)} · ${value} · ${t("after clear", "清除后")}: ${concurrencyValue(view.inherited[scope])} · ${place}`;
        });
        const choice = await ctx.ui.select(t(`${name} concurrency · effective ${concurrencyValue(view.effective)} · from ${concurrencyScope(view.source)}`, `${name} 并发 · 生效 ${concurrencyValue(view.effective)} · 来源 ${concurrencyScope(view.source)}`), labels);
        if (!deps.isCurrent() || !choice) return;
        if (language !== getLanguage()) { ctx.ui.notify(t("Settings changed — please select again.", "设置已变化，请重新选择。"), "warning"); continue; }
        const index = labels.indexOf(choice);
        if (index < 0) { ctx.ui.notify(t("Invalid settings option.", "无效的设置选项。"), "warning"); continue; }
        const scope = CONCURRENCY_SCOPES[index];
        if (scope === "project" && !currentTrust(ctx)) { ctx.ui.notify(t("Project is not trusted.", "项目未受信。"), "warning"); continue; }
        const choices = [t("Restore inheritance", "恢复继承"), t("Unlimited", "不限制"), t("Custom positive integer", "自定义正整数")];
        const action = await ctx.ui.select(concurrencyScope(scope), choices);
        if (!deps.isCurrent() || !action) return;
        if (language !== getLanguage() || !choices.includes(action)) { ctx.ui.notify(t("Settings changed — please select again.", "设置已变化，请重新选择。"), "warning"); continue; }
        let value: ConcurrencyValue | undefined;
        if (action === choices[1]) value = "unlimited";
        if (action === choices[2]) {
          const input = await ctx.ui.input(t("Positive integer", "正整数"));
          if (!deps.isCurrent() || input === undefined) return;
          if (!/^[1-9]\d*$/.test(input) || !Number.isSafeInteger(Number(input))) { ctx.ui.notify(t("Enter a positive integer.", "请输入正整数。"), "warning"); continue; }
          value = Number(input);
        }
        if (!deps.isCurrent()) return;
        try {
          if (language !== getLanguage() || JSON.stringify(adapter.read(ctx, kind)) !== JSON.stringify(view)) {
            ctx.ui.notify(t("Settings changed — please select again.", "设置已变化，请重新选择。"), "warning");
            continue;
          }
          if (scope === "project" && !currentTrust(ctx)) {
            ctx.ui.notify(t("Project is not trusted.", "项目未受信。"), "warning");
            continue;
          }
          const result = await adapter.write(ctx, kind, scope, value);
          if (result === "temporary") ctx.ui.notify(t("Temporary session limit applied; not saved yet.", "会话并发仅临时生效，尚未保存。"), "warning");
          else if (result) ctx.ui.notify(t("Concurrency preference saved.", "并发偏好已保存。"), "info");
          else ctx.ui.notify(t("Could not save concurrency preference.", "并发偏好保存失败。"), "error");
        } catch { ctx.ui.notify(t("Could not save concurrency preference.", "并发偏好保存失败。"), "error"); }
      }
    },
  };
}

export function buildSettingEntries(submenus: {
  openCoordination: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
  openCompression: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
  openCompaction: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
  openPermissionMode: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
}): ReadonlyArray<SettingEntry> {
  return [
    {
      id: "language",
      group: "general",
      label: () => languageMenuLabel(),
      edit: async (ctx, deps) => {
        if (!deps.isCurrent()) return;
        const current = getLanguage();
        const options: Array<{ label: string; value: Language }> = [
          { label: "English", value: "en" },
          { label: "中文", value: "zh" },
        ];
        const labels = options.map((option) => option.label);
        const byLabel = new Map(options.map((option) => [option.label, option.value]));
        // General is a direct entry, so the picker title carries both the live
        // current value and the global save scope.
        const choice = await ctx.ui.select(`${languageMenuLabel()} · ${scopeTag("global")}`, labels);
        if (!deps.isCurrent()) return;
        if (!choice) return;
        if (getLanguage() !== current) {
          ctx.ui.notify(
            t("Language changed — please select again.", "语言已变化，请重新选择。"),
            "warning",
          );
          return;
        }
        const next = byLabel.get(choice);
        if (!next) {
          ctx.ui.notify(
            t("Invalid language option — please select again.", "无效的语言选项，请重新选择。"),
            "warning",
          );
          return;
        }
        if (next === current) {
          ctx.ui.notify(
            t(
              `Language already ${next === "zh" ? "Chinese" : "English"}.`,
              `语言已经是${next === "zh" ? "中文" : "English"}。`,
            ),
            "info",
          );
          return;
        }
        deps.setters.setLanguage(next);
        const display = next === "zh" ? "中文" : "English";
        deps.notifyApplied(
          ctx,
          t(`Language set to ${display}`, `语言已设为 ${display}`),
          "language",
        );
      },
    },
    {
      id: "contextCompaction",
      group: "contextCompression",
      label: () => t("Context compaction", "上下文压缩"),
      edit: (ctx, deps) => submenus.openCompaction(ctx, deps),
    },
    {
      id: "permissionMode",
      group: "permissionsDesktop",
      label: (_deps, ctx) => {
        const resolved: ResolvedPermission = resolvePermission({
          sessionId: sessionIdOf(ctx),
          project: typeof ctx?.cwd === "string" ? ctx.cwd : undefined,
          projectTrusted: ctx ? currentTrust(ctx) : false,
        });
        const modeText: Record<PermissionMode, { en: string; zh: string }> = {
          standard: { en: "standard", zh: "标准" },
          readOnly: { en: "auto-approve read-only", zh: "自动批准只读" },
          yolo: { en: "YOLO", zh: "YOLO" },
        };
        const sourceText: Record<string, { en: string; zh: string }> = {
          session: { en: "current session", zh: "当前会话" },
          project: { en: "trusted project", zh: "可信项目" },
          global: { en: "global default", zh: "全局默认" },
          default: { en: "built-in standard", zh: "内置标准" },
          runtime: { en: "headless runtime", zh: "无头运行时" },
        };
        const mode = modeText[resolved.mode];
        const source = sourceText[resolved.source];
        return t(
          `Permission mode (effective: ${mode.en} · from ${source.en}${resolved.legacy ? " · legacy value kept" : ""})`,
          `权限模式（当前生效：${mode.zh} · 来自${source.zh}${resolved.legacy ? " · 保留旧值" : ""}）`,
        );
      },
      edit: (ctx, deps) => submenus.openPermissionMode(ctx, deps),
    },
    toggleEntry({
      id: "computerUse",
      group: "permissionsDesktop",
      name: () => t("Computer use", "Computer use"),
      get: (deps) => deps.getters.isComputerUseEnabled(),
      set: (deps, v) => deps.setters.setComputerUseEnabled(v),
      onLabel: () => t("enabled", "开启"),
      offLabel: () => t("disabled", "关闭"),
      scope: () => scopeTag("global"),
      note: () => t(
        "Global setting. When enabled, desktop tools work in every session without per-session or per-action approval",
        "全局设置。开启后，桌面工具在每个会话中均可使用，无需按会话或按操作审批",
      ),
    }),
    toggleEntry({
      id: "progressiveToolDisclosure",
      group: "permissionsDesktop",
      name: (selected, { pi }) => {
        const current = progressiveDisclosureCapability(selected, pi);
        const state = current.effective ? t("active", "已生效")
          : !current.selected ? t("off", "关闭")
          : current.reason === "disabled" ? t("not effective: search disabled", "未生效：搜索已禁用")
          : t("not effective: native search unavailable", "未生效：原生搜索不可用");
        return t(`Progressive workflow disclosure · session: ${state}`, `工作流工具渐进披露 · 本会话：${state}`);
      },

      get: deps => (deps.pageSettings ?? loadSettings(process.cwd(), { projectTrusted: false })).progressiveToolDisclosure === true,
      set: () => {
        // Global persisted preference only: do not mutate the current session.
      },
      saveOptions: (next) => ({ globalPatch: { progressiveToolDisclosure: next } }),
      onLabel: () => t("preference on", "偏好开启"),
      offLabel: () => t("preference off", "偏好关闭"),
      scope: () => scopeTag("global"),
      note: () => t(
        "Experimental. Reload or restart for Forge workflows to use Pi tool_search. May activate native search for the session, add round trips or affect prompt caching.",
        "实验性全局设置。重载或重启后 Forge 工作流使用 Pi tool_search，可能在本会话启用原生搜索、增加工具往返或影响提示缓存。",
      ),
    }),
    toggleEntry({
      id: "workflowAutoStart",
      group: "permissionsDesktop",
      name: () => t("Allow one-shot workflow preconfirmation", "允许工作流单次预确认"),
      get: deps => (deps.pageSettings ?? loadSettings(process.cwd(), { projectTrusted: false })).workflowAutoStart === true,
      set: () => { /* Read the saved global value at consumption, not a session override. */ },
      saveOptions: next => ({ globalPatch: { workflowAutoStart: next } }),
      scope: () => scopeTag("global"),
      note: () => t("Only for a confirmed proposal in this session for five minutes. Not automatic wake or source approval.", "仅限本会话五分钟内已明确确认的提案，不是自动唤醒或来源批准。"),
    }),
    ...([
      { id: "allowCrewFromChat" as const, name: "Crew" },
      { id: "allowSwarmFromChat" as const, name: "Swarm" },
      { id: "allowDynamicFromChat" as const, name: "Dynamic" },
    ].map(({ id, name }) => toggleEntry({
      id,
      group: "permissionsDesktop",
      name: () => t(`${name} workflow origin`, `${name} 工作流发起方式`),
      get: deps => (deps.pageSettings ?? loadSettings(process.cwd(), { projectTrusted: false }))[id] !== false,
      set: () => { /* Persisted global value is read live by workflowChatAllowed(). */ },
      onLabel: () => t("allow chat initiation", "允许对话发起"),
      offLabel: () => t("commands only", "仅命令发起"),
      saveOptions: (next) => ({ globalPatch: { [id]: next } }),
      scope: () => scopeTag("global"),
      note: () => t("Controls only new workflow creation from ordinary chat; existing workflows and command launches are unaffected.", "仅控制普通对话能否新建工作流；不影响已有工作流和命令发起。"),
    }))),
    ...CONCURRENCY_KINDS.map(concurrencyEntry),
    {
      id: "sessionLimits",
      group: "subagentRuns",
      label: (deps, ctx) => {
        const limits = deps.manager.getSessionLimits();
        const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
        const trusted = ctx ? currentTrust(ctx) : false;
        const project = loadProjectSettings(cwd, { projectTrusted: trusted });
        const inherited = loadSettings(cwd, { projectTrusted: false });
        const hasAgentsOverride = Object.prototype.hasOwnProperty.call(project, "maxAgentsPerSession");
        const hasTurnsOverride = Object.prototype.hasOwnProperty.call(project, "maxTotalTurnsPerSession");
        const describe = (
          effective: number | undefined,
          hasOverride: boolean,
          override: number | undefined,
          inheritedValue: number | undefined,
        ): string => {
          if (hasOverride) {
            if (override === 0) return t("unlimited (project)", "不限（项目）");
            return t(`${override} (project)`, `${override}（项目）`);
          }
          const inheritedLimit = normalizeRuntimeLimit(inheritedValue);
          const effectiveLimit = normalizeRuntimeLimit(effective);
          if (effectiveLimit !== inheritedLimit) {
            const current = effectiveLimit ?? t("unlimited", "不限");
            const base = inheritedLimit ?? t("unlimited", "不限");
            return t(`${current} (session-only; inherit ${base})`, `${current}（仅本会话；继承值 ${base}）`);
          }
          if (inheritedLimit === undefined) return t("unlimited (inherited)", "不限（继承）");
          return t(`${inheritedLimit} (inherited)`, `${inheritedLimit}（继承）`);
        };
        const agents = describe(
          limits.maxAgentsPerSession,
          hasAgentsOverride,
          project.maxAgentsPerSession,
          inherited.maxAgentsPerSession,
        );
        const turns = describe(
          limits.maxTotalTurnsPerSession,
          hasTurnsOverride,
          project.maxTotalTurnsPerSession,
          inherited.maxTotalTurnsPerSession,
        );
        return t(
          `Session limits (agents: ${agents}, turns: ${turns})`,
          `会话上限（代理数：${agents}，轮次：${turns}）`,
        );
      },
      edit: async (ctx, deps) => {
        if (!deps.isCurrent()) return;
        const cwd = typeof ctx.cwd === "string" ? ctx.cwd : process.cwd();
        const projectLimits = loadProjectSettings(cwd, { projectTrusted: currentTrust(ctx) });
        const effective = deps.manager.getSessionLimits();
        const hasAgentsOverride = Object.prototype.hasOwnProperty.call(projectLimits, "maxAgentsPerSession");
        const hasTurnsOverride = Object.prototype.hasOwnProperty.call(projectLimits, "maxTotalTurnsPerSession");
        const agentsOverride = hasAgentsOverride ? projectLimits.maxAgentsPerSession : undefined;
        const turnsOverride = hasTurnsOverride ? projectLimits.maxTotalTurnsPerSession : undefined;
        const defaultAgents = hasAgentsOverride
          ? agentsOverride ?? 0
          : effective.maxAgentsPerSession ?? 0;
        const defaultTurns = hasTurnsOverride
          ? turnsOverride ?? 0
          : effective.maxTotalTurnsPerSession ?? 0;

        const agentValue = await ctx.ui.input(
          t(
            "Max agents per session (integer, 0 = unlimited, blank/inherit = use global)",
            "每会话最大代理数（整数，0 = 不限，留空/inherit = 继承全局）",
          ),
          String(defaultAgents),
        );
        if (agentValue === undefined || !deps.isCurrent()) return;
        const agentsParsed = parseSessionLimitInput(agentValue, MAX_AGENTS_PER_SESSION_CEILING);
        if (!agentsParsed.ok) {
          ctx.ui.notify(
            t(
              `Must be 0 (unlimited), a positive integer up to ${MAX_AGENTS_PER_SESSION_CEILING}, blank or "inherit".`,
              `必须是 0（不限）、不超过 ${MAX_AGENTS_PER_SESSION_CEILING} 的正整数、留空或 "inherit"（继承）。`,
            ),
            "warning",
          );
          return;
        }

        const turnValue = await ctx.ui.input(
          t(
            "Max total turns per session (integer, 0 = unlimited, blank/inherit = use global)",
            "每会话最大总轮次（整数，0 = 不限，留空/inherit = 继承全局）",
          ),
          String(defaultTurns),
        );
        if (turnValue === undefined || !deps.isCurrent()) return;
        const turnsParsed = parseSessionLimitInput(turnValue, MAX_TOTAL_TURNS_PER_SESSION_CEILING);
        if (!turnsParsed.ok) {
          ctx.ui.notify(
            t(
              `Must be 0 (unlimited), a positive integer up to ${MAX_TOTAL_TURNS_PER_SESSION_CEILING}, blank or "inherit".`,
              `必须是 0（不限）、不超过 ${MAX_TOTAL_TURNS_PER_SESSION_CEILING} 的正整数、留空或 "inherit"（继承）。`,
            ),
            "warning",
          );
          return;
        }

        const inherited = loadSettings(cwd, { projectTrusted: false });
        const patch: SubagentsSettings = {};
        if (hasAgentsOverride) {
          if (!sameLimitAsOverride(agentsParsed, agentsOverride)) {
            patch.maxAgentsPerSession = agentsParsed.kind === "inherit"
              ? undefined
              : agentsParsed.value;
          }
        } else if (agentsParsed.kind === "limit" && !sameLimitAsInherited(agentsParsed, inherited.maxAgentsPerSession)) {
          patch.maxAgentsPerSession = agentsParsed.value;
        }
        if (hasTurnsOverride) {
          if (!sameLimitAsOverride(turnsParsed, turnsOverride)) {
            patch.maxTotalTurnsPerSession = turnsParsed.kind === "inherit"
              ? undefined
              : turnsParsed.value;
          }
        } else if (turnsParsed.kind === "limit" && !sameLimitAsInherited(turnsParsed, inherited.maxTotalTurnsPerSession)) {
          patch.maxTotalTurnsPerSession = turnsParsed.value;
        }

        const nextRuntime = (
          key: "maxAgentsPerSession" | "maxTotalTurnsPerSession",
          desired: ParsedLimitInput,
          hasOverride: boolean,
        ): number | undefined => {
          if (Object.prototype.hasOwnProperty.call(patch, key)) {
            const value = patch[key];
            return normalizeRuntimeLimit(value === undefined ? inherited[key] : value);
          }
          if (
            desired.ok &&
            (desired.kind === "inherit" || (!hasOverride && sameLimitAsInherited(desired, inherited[key])))
          ) {
            return normalizeRuntimeLimit(inherited[key]);
          }
          return normalizeRuntimeLimit(effective[key]);
        };
        const nextAgents = nextRuntime("maxAgentsPerSession", agentsParsed, hasAgentsOverride);
        const nextTurns = nextRuntime("maxTotalTurnsPerSession", turnsParsed, hasTurnsOverride);
        const runtimeChanged = nextAgents !== normalizeRuntimeLimit(effective.maxAgentsPerSession)
          || nextTurns !== normalizeRuntimeLimit(effective.maxTotalTurnsPerSession);

        if (Object.keys(patch).length === 0 && !runtimeChanged) {
          ctx.ui.notify(t("Session limits unchanged.", "会话上限未改变。"), "info");
          return;
        }
        if (!deps.isCurrent()) return;
        deps.manager.setSessionLimits({
          maxAgentsPerSession: nextAgents,
          maxTotalTurnsPerSession: nextTurns,
        });
        if (Object.keys(patch).length === 0) {
          ctx.ui.notify(
            t("Session limits restored from inherited settings for this session; not persisted.", "本会话已恢复继承的上限；未持久化。"),
            "info",
          );
          return;
        }
        deps.notifyApplied(
          ctx,
          t("Session limits updated", "会话上限已更新"),
          "sessionLimits",
          { projectPatch: patch },
        );
      },
    },
    {
      id: "defaultMaxTurns",
      group: "subagentRuns",
      label: (deps) => {
        const value = deps.getters.getDefaultMaxTurns() ?? t("unlimited", "不限");
        return t(`Default max turns (current: ${value})`, `默认最大轮次（当前：${value}）`);
      },
      edit: async (ctx, deps) => {
        if (!deps.isCurrent()) return;
        const value = await ctx.ui.input(
          t("Default max turns before wrap-up (0 = unlimited)", "收尾前默认最大轮次（0 = 不限）"),
          String(deps.getters.getDefaultMaxTurns() ?? 0),
        );
        if (!deps.isCurrent()) return;
        if (!value) return;
        const parsed = parseStrictInteger(value);
        if (parsed === undefined || parsed > MAX_DEFAULT_TURNS_CEILING) {
          ctx.ui.notify(
            t(
              `Must be 0 (unlimited) or a positive integer up to ${MAX_DEFAULT_TURNS_CEILING}.`,
              `必须是 0（不限）或不超过 ${MAX_DEFAULT_TURNS_CEILING} 的正整数。`,
            ),
            "warning",
          );
          return;
        }
        if (parsed === 0) {
          deps.setters.setDefaultMaxTurns(undefined);
          deps.notifyApplied(
            ctx,
            t("Default max turns set to unlimited", "默认最大轮次已设为不限"),
            "defaultMaxTurns",
          );
        } else {
          deps.setters.setDefaultMaxTurns(parsed);
          deps.notifyApplied(
            ctx,
            t(`Default max turns set to ${parsed}`, `默认最大轮次已设为 ${parsed}`),
            "defaultMaxTurns",
          );
        }
      },
    },
    intEntry({
      id: "graceTurns",
      group: "subagentRuns",
      name: () => t("Grace turns", "宽限轮次"),
      get: (deps) => deps.getters.getGraceTurns(),
      set: (deps, v) => deps.setters.setGraceTurns(v),
      min: 1,
      max: 1000,
      prompt: () => t("Grace turns after wrap-up steer", "收尾引导后的宽限轮次"),
    }),
    {
      id: "coordination",
      group: "subagentRuns",
      label: (deps) => t(
        `Background agent reporting (current: ${displayJoinMode(deps.getters.getDefaultJoinMode())})`,
        `后台代理结果汇报方式（当前：${displayJoinMode(deps.getters.getDefaultJoinMode())}）`,
      ),
      edit: (ctx, deps) => submenus.openCoordination(ctx, deps),
    },
    intEntry({
      id: "perAgentTokenLimit",
      group: "subagentRuns",
      name: () => t("Per-agent token warning threshold", "单个子代理 token 预警阈值"),
      get: (deps) => deps.manager.getPerAgentTokenLimit(),
      set: (deps, v) => deps.manager.setPerAgentTokenLimit(v),
      min: 0,
      max: 10_000_000,
      prompt: () => t(
        "Per-subagent token warning threshold (0 = off; warnings do not stop the agent)",
        "单个子代理 token 预警阈值（0 = 关闭；预警不会停止代理）",
      ),
    }),
    toggleEntry({
      id: "scheduling",
      group: "subagentRuns",
      name: () => isSchedulingBlocked() ? t("Scheduling preference", "定时任务偏好") : t("Scheduling", "定时任务"),
      get: (deps) => isSchedulingBlocked() ? getSchedulingPreference() : deps.getters.isSchedulingEnabled(),
      scope: () => isSchedulingBlocked() ? schedulingRestriction() : "",
      set: (deps, v) => {
        deps.setters.setSchedulingEnabled(v);
        if (!v || isSchedulingBlocked()) deps.scheduler.stop();
      },
      note: () => isSchedulingBlocked() ? schedulingRestriction() : t("Tool spec change takes effect on next pi session", "工具描述变更将在下次 pi 会话生效"),
    }),
    {
      id: "motionProfile",
      group: "interfaceDisplay",
      label: () => t(
        `Motion profile (current: ${getAnimationStyle()})`,
        `动态效果配置（当前：${getAnimationStyle()}）`,
      ),
      edit: async (ctx, deps) => {
        if (!deps.isCurrent()) return;
        const current = getAnimationStyle();
        const promptLanguage = getLanguage();
        const options = MOTION_PROFILE_OPTIONS.map(({ profile, preview, description }) => ({
          profile,
          label: `${profile}  ${preview} — ${t(description, MOTION_DESCRIPTIONS_ZH[profile])}${profile === current ? t(" ◀ current", " ◀ 当前") : ""}`,
        }));
        const byLabel = new Map(options.map((option) => [option.label, option.profile]));
        const value = await ctx.ui.select(
          t("Motion profile", "动态效果配置"),
          options.map((option) => option.label),
        );
        if (!deps.isCurrent()) return;
        if (!value) return;
        if (getLanguage() !== promptLanguage) {
          ctx.ui.notify(t("Language changed — please select again.", "语言已变化，请重新选择。"), "warning");
          return;
        }
        const profile = byLabel.get(value);
        if (!profile) {
          ctx.ui.notify(t("Invalid motion profile option.", "无效的动态效果选项。"), "warning");
          return;
        }
        if (profile === current) {
          ctx.ui.notify(t(`Motion profile already ${profile}.`, `动态效果已经是 ${profile}。`), "info");
          return;
        }
        setAnimationStyle(profile);
        setSpinnerStyle(profile);
        deps.notifyApplied(
          ctx,
          t(`Motion profile set to ${profile}`, `动态效果已设为 ${profile}`),
          "motionProfile",
        );
      },
    },
    {
      id: "uiStyle",
      group: "interfaceDisplay",
      label: () => t(
        `UI/UX Style (current: ${getUiStyle()})`,
        `界面样式（当前：${getUiStyle()}）`,
      ),
      edit: async (ctx, deps) => {
        if (!deps.isCurrent()) return;
        const promptLanguage = getLanguage();
        const options = UI_STYLE_OPTIONS.map((option) => ({
          style: option.style,
          label: t(option.en, option.zh),
        }));
        const byLabel = new Map(options.map((option) => [option.label, option.style]));
        const value = await ctx.ui.select(t("UI/UX Style", "界面样式"), options.map((option) => option.label));
        if (!deps.isCurrent()) return;
        if (!value) return;
        if (getLanguage() !== promptLanguage) {
          ctx.ui.notify(t("Language changed — please select again.", "语言已变化，请重新选择。"), "warning");
          return;
        }
        const style = byLabel.get(value);
        if (!style) {
          ctx.ui.notify(t("Invalid UI/UX style option.", "无效的界面样式选项。"), "warning");
          return;
        }
        setUiStyle(style);
        deps.notifyApplied(
          ctx,
          t(`UI/UX style set to ${style}`, `界面样式已设为 ${style}`),
          "uiStyle",
        );
      },
    },
    toggleEntry({
      id: "showActivityStream",
      group: "interfaceDisplay",
      name: () => t("Activity stream", "活动流"),
      get: () => isShowActivityStream(),
      set: (_d, v) => setShowActivityStream(v),
    }),
    toggleEntry({
      id: "showTokenUsage",
      group: "interfaceDisplay",
      name: () => t("Token usage display", "token 用量显示"),
      get: () => isShowTokenUsage(),
      set: (_d, v) => setShowTokenUsage(v),
    }),
    toggleEntry({
      id: "showTurnProgress",
      group: "interfaceDisplay",
      name: () => t("Turn progress display", "轮次进度显示"),
      get: () => isShowTurnProgress(),
      set: (_d, v) => setShowTurnProgress(v),
    }),
    intEntry({
      id: "endHookRevisions",
      group: "advanced",
      name: () => t("End-hook revisions", "结束钩子修订轮次"),
      get: (deps) => deps.getters.getMaxEndHookRevisions(),
      set: (deps, v) => deps.setters.setMaxEndHookRevisions(v),
      min: 0,
      max: 10,
      prompt: () => t(
        "Max revision turns after a blocking subagent:end hook (0 = fail closed)",
        "阻塞的 subagent:end 钩子后的最大修订轮次（0 = 直接失败）",
      ),
    }),
    intEntry({
      id: "dashboardRefresh",
      group: "advanced",
      name: () => t("Dashboard refresh interval", "仪表盘空闲刷新间隔"),
      get: getDashboardRefreshInterval,
      set: (_deps, v) => setDashboardRefreshInterval(v),
      min: 100,
      max: 60_000,
      prompt: () => t(
        "Dashboard idle refresh interval in milliseconds (100-60000)",
        "仪表盘空闲刷新间隔（毫秒，100-60000）",
      ),
    }),
    {
      id: "promptCompression",
      group: "advanced",
      label: () => t(
        `Built-in agent instruction brevity (current: ${getPromptCompressionLevel()})`,
        `内置代理指令精简程度（当前：${getPromptCompressionLevel()}）`,
      ),
      edit: (ctx, deps) => submenus.openCompression(ctx, deps),
    },
  ];
}
