/**
 * settings-schema.ts — Single source of truth for the /agents → Settings menu.
 *
 * Every menu-editable setting is ONE descriptor entry here: stable `id`,
 * live `label()` (rendered into the picker), and an `edit()` flow. The menu
 * dispatches on the descriptor, never on label text, so labels can change
 * freely and a new setting is a new entry instead of edits in five files.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import {
  type AnimationStyle,
  getAnimationStyle,
  getDashboardRefreshInterval,
  getPromptCompressionLevel,
  getUiStyle,
  isFreeModelsOnly,
  isShowActivityStream,
  isShowTokenUsage,
  isShowTurnProgress,
  setAnimationStyle,
  setDashboardRefreshInterval,
  setFreeModelsOnly,
  setShowActivityStream,
  setShowTokenUsage,
  setShowTurnProgress,
  setUiStyle,
} from "../agent-registry.js";
import { format, getLanguage, languageMenuLabel, t, type Language } from "../i18n.js";
import { readPermissionMode } from "../forge/permission-settings.js";
import type { SubagentScheduler } from "../schedule.js";
import type { SettingsGetters, SettingsSetters } from "../settings.js";
import { setSpinnerStyle } from "./animation.js";

type Ctx = ExtensionCommandContext;

/** Dependency bag threaded through every settings editor. */
export interface SettingsUiDeps {
  pi: ExtensionAPI;
  manager: AgentManager;
  scheduler: SubagentScheduler;
  getters: SettingsGetters;
  setters: SettingsSetters;
  /** Persist snapshot + notify after an accepted change, routed by stable id. */
  notifyApplied: (ctx: Ctx, message: string, settingId?: string) => void;
}

export interface SettingEntry {
  /** Stable dispatch id — routing never matches on label text. */
  id: string;
  /** Picker label including the live current value. */
  label: (deps: SettingsUiDeps) => string;
  /** Editor flow for the selected entry. */
  edit: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
}

// ── Shared editor helpers ────────────────────────────────────────────────

async function askInt(
  ctx: Ctx,
  prompt: string,
  current: number,
  min: number,
  max: number,
): Promise<number | undefined> {
  const value = await ctx.ui.input(prompt, String(current));
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < min || parsed > max) {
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

/** Boolean toggle entry. Persists unless `persist: false`. */
function toggleEntry(config: {
  id: string;
  name: () => string;
  get: (deps: SettingsUiDeps) => boolean;
  set: (deps: SettingsUiDeps, v: boolean) => void;
  onLabel?: () => string;
  offLabel?: () => string;
  note?: () => string;
  persist?: boolean;
}): SettingEntry {
  const on = config.onLabel ?? (() => t("enabled", "开启"));
  const off = config.offLabel ?? (() => t("disabled", "关闭"));
  return {
    id: config.id,
    label: (deps) => {
      const current = config.get(deps);
      return t(
        `${config.name()} (current: ${current ? on() : off()}${config.persist === false ? " — session-only" : ""})`,
        `${config.name()}（当前：${current ? on() : off()}${config.persist === false ? " — 仅本会话" : ""}）`,
      );
    },
    edit: async (ctx, deps) => {
      const next = !config.get(deps);
      config.set(deps, next);
      if (config.persist === false) {
        ctx.ui.notify(
          t(
            `${config.name()} ${next ? "enabled" : "disabled"} — session-only, not persisted.`,
            `${config.name()} 已${next ? "开启" : "关闭"} — 仅本会话生效，未持久化。`,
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
          `${config.name()} ${valueLabel}${note ? `. ${note}` : ""}`,
          `${config.name()} 已${next ? "开启" : "关闭"}${note ? `。${note}` : ""}`,
        ),
        config.id,
      );
    },
  };
}

/** Integer input entry (min..max, persists). */
function intEntry(config: {
  id: string;
  name: () => string;
  get: (deps: SettingsUiDeps) => number;
  set: (deps: SettingsUiDeps, v: number) => void;
  min: number;
  max: number;
  prompt?: () => string;
}): SettingEntry {
  return {
    id: config.id,
    label: (deps) => {
      const value = config.get(deps);
      return t(
        `${config.name()} (current: ${value})`,
        `${config.name()}（当前：${value}）`,
      );
    },
    edit: async (ctx, deps) => {
      const value = await askInt(
        ctx,
        config.prompt?.() ?? config.name(),
        config.get(deps),
        config.min,
        config.max,
      );
      if (value === undefined) return;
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

export function buildSettingEntries(submenus: {
  openCoordination: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
  openCompression: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
  openCompaction: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
  openPermissionMode: (ctx: Ctx, deps: SettingsUiDeps) => Promise<void>;
}): ReadonlyArray<SettingEntry> {
  return [
    {
      id: "language",
      label: () => languageMenuLabel(),
      edit: async (ctx, deps) => {
        const current = getLanguage();
        const options: Array<{ label: string; value: Language }> = [
          { label: "English", value: "en" },
          { label: "中文", value: "zh" },
        ];
        const labels = options.map((option) => option.label);
        const byLabel = new Map(options.map((option) => [option.label, option.value]));
        const choice = await ctx.ui.select(t("Language", "语言"), labels);
        if (!choice) return;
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
      label: () => t("Context compaction", "上下文压缩"),
      edit: (ctx, deps) => submenus.openCompaction(ctx, deps),
    },
    {
      id: "permissionMode",
      label: () => t(
        `Permission mode (current: ${readPermissionMode()})`,
        `权限模式（当前：${readPermissionMode()}）`,
      ),
      edit: (ctx, deps) => submenus.openPermissionMode(ctx, deps),
    },
    toggleEntry({
      id: "computerUse",
      name: () => t("Computer use", "Computer use"),
      get: (deps) => deps.getters.isComputerUseEnabled(),
      set: (deps, v) => deps.setters.setComputerUseEnabled(v),
      onLabel: () => t("enabled", "开启"),
      offLabel: () => t("disabled", "关闭"),
      note: () => t(
        "When enabled, desktop tools work in every session without per-session or per-action approval",
        "开启后，桌面工具在每个会话中均可使用，无需按会话或按操作审批",
      ),
    }),
    intEntry({
      id: "maxConcurrent",
      name: () => t("Max concurrency", "最大并发数"),
      get: (deps) => deps.manager.getMaxConcurrent(),
      set: (deps, v) => deps.manager.setMaxConcurrent(v),
      min: 1,
      max: 1024,
      prompt: () => t("Max concurrent background agents", "后台子代理最大并发数"),
    }),
    {
      id: "sessionLimits",
      label: (deps) => {
        const limits = deps.manager.getSessionLimits();
        const agents = limits.maxAgentsPerSession ?? t("unlimited", "不限");
        const turns = limits.maxTotalTurnsPerSession ?? t("unlimited", "不限");
        return t(
          `Session limits (agents: ${agents}, turns: ${turns})`,
          `会话上限（代理数：${agents}，轮次：${turns}）`,
        );
      },
      edit: async (ctx, deps) => {
        const current = deps.manager.getSessionLimits();
        const agentValue = await ctx.ui.input(
          t("Max agents per session (0 = unlimited)", "每会话最大代理数（0 = 不限）"),
          String(current.maxAgentsPerSession ?? 0),
        );
        if (agentValue === undefined) return;
        const turnValue = await ctx.ui.input(
          t("Max total turns per session (0 = unlimited)", "每会话最大总轮次（0 = 不限）"),
          String(current.maxTotalTurnsPerSession ?? 0),
        );
        if (turnValue === undefined) return;
        const maxAgents = Number.parseInt(agentValue, 10);
        const maxTurns = Number.parseInt(turnValue, 10);
        if (Number.isNaN(maxAgents) || maxAgents < 0 || Number.isNaN(maxTurns) || maxTurns < 0) {
          ctx.ui.notify(
            t("Use 0 (unlimited) or a positive integer.", "请使用 0（不限）或正整数。"),
            "warning",
          );
          return;
        }
        deps.manager.setSessionLimits({
          maxAgentsPerSession: maxAgents === 0 ? undefined : maxAgents,
          maxTotalTurnsPerSession: maxTurns === 0 ? undefined : maxTurns,
        });
        deps.notifyApplied(
          ctx,
          t("Session limits updated", "会话上限已更新"),
          "sessionLimits",
        );
      },
    },
    {
      id: "defaultMaxTurns",
      label: (deps) => {
        const value = deps.getters.getDefaultMaxTurns() ?? t("unlimited", "不限");
        return t(`Default max turns (current: ${value})`, `默认最大轮次（当前：${value}）`);
      },
      edit: async (ctx, deps) => {
        const value = await ctx.ui.input(
          t("Default max turns before wrap-up (0 = unlimited)", "收尾前默认最大轮次（0 = 不限）"),
          String(deps.getters.getDefaultMaxTurns() ?? 0),
        );
        if (!value) return;
        const parsed = Number.parseInt(value, 10);
        if (parsed === 0) {
          deps.setters.setDefaultMaxTurns(undefined);
          deps.notifyApplied(
            ctx,
            t("Default max turns set to unlimited", "默认最大轮次已设为不限"),
            "defaultMaxTurns",
          );
        } else if (parsed >= 1) {
          deps.setters.setDefaultMaxTurns(parsed);
          deps.notifyApplied(
            ctx,
            t(`Default max turns set to ${parsed}`, `默认最大轮次已设为 ${parsed}`),
            "defaultMaxTurns",
          );
        } else {
          ctx.ui.notify(
            t("Must be 0 (unlimited) or a positive integer.", "必须是 0（不限）或正整数。"),
            "warning",
          );
        }
      },
    },
    intEntry({
      id: "graceTurns",
      name: () => t("Grace turns", "宽限轮次"),
      get: (deps) => deps.getters.getGraceTurns(),
      set: (deps, v) => deps.setters.setGraceTurns(v),
      min: 1,
      max: 1000,
      prompt: () => t("Grace turns after wrap-up steer", "收尾引导后的宽限轮次"),
    }),
    intEntry({
      id: "endHookRevisions",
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
    {
      id: "coordination",
      label: (deps) => t(
        `Coordination (join: ${deps.getters.getDefaultJoinMode()})`,
        `协作（汇合：${deps.getters.getDefaultJoinMode()}）`,
      ),
      edit: (ctx, deps) => submenus.openCoordination(ctx, deps),
    },
    toggleEntry({
      id: "scheduling",
      name: () => t("Scheduling", "定时任务"),
      get: (deps) => deps.getters.isSchedulingEnabled(),
      set: (deps, v) => {
        deps.setters.setSchedulingEnabled(v);
        if (!v) deps.scheduler.stop();
      },
      note: () => t("Tool spec change takes effect on next pi session", "工具描述变更将在下次 pi 会话生效"),
    }),
    toggleEntry({
      id: "freeModelsOnly",
      name: () => t("Free models only", "仅使用免费模型"),
      get: () => isFreeModelsOnly(),
      set: (_d, v) => setFreeModelsOnly(v),
      onLabel: () => t("free only", "仅免费"),
      offLabel: () => t("all (paid + free)", "全部（付费 + 免费）"),
      persist: false,
    }),
    {
      id: "motionProfile",
      label: () => t(
        `Motion profile (current: ${getAnimationStyle()})`,
        `动态效果配置（当前：${getAnimationStyle()}）`,
      ),
      edit: async (ctx, deps) => {
        const current = getAnimationStyle();
        const options = MOTION_PROFILE_OPTIONS.map(({ profile, preview, description }) => ({
          profile,
          label: `${profile}  ${preview} — ${t(description, MOTION_DESCRIPTIONS_ZH[profile])}${profile === current ? t(" ◀ current", " ◀ 当前") : ""}`,
        }));
        const byLabel = new Map(options.map((option) => [option.label, option.profile]));
        const value = await ctx.ui.select(
          t("Motion profile", "动态效果配置"),
          options.map((option) => option.label),
        );
        if (!value) return;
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
      label: () => t(
        `UI/UX Style (current: ${getUiStyle()})`,
        `界面样式（当前：${getUiStyle()}）`,
      ),
      edit: async (ctx, deps) => {
        const options = UI_STYLE_OPTIONS.map((option) => ({
          style: option.style,
          label: t(option.en, option.zh),
        }));
        const byLabel = new Map(options.map((option) => [option.label, option.style]));
        const value = await ctx.ui.select(t("UI/UX Style", "界面样式"), options.map((option) => option.label));
        if (!value) return;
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
    intEntry({
      id: "dashboardRefresh",
      name: () => t("Dashboard refresh interval", "仪表盘刷新间隔"),
      get: getDashboardRefreshInterval,
      set: (_deps, v) => setDashboardRefreshInterval(v),
      min: 100,
      max: 60_000,
      prompt: () => t(
        "Dashboard refresh interval in milliseconds (100-60000)",
        "仪表盘刷新间隔（毫秒，100-60000）",
      ),
    }),
    {
      id: "promptCompression",
      label: () => t(
        `Prompt compression (current: ${getPromptCompressionLevel()})`,
        `提示词压缩（当前：${getPromptCompressionLevel()}）`,
      ),
      edit: (ctx, deps) => submenus.openCompression(ctx, deps),
    },
    intEntry({
      id: "perAgentTokenLimit",
      name: () => t("Per-agent token cap", "单个子代理 token 上限"),
      get: (deps) => deps.manager.getPerAgentTokenLimit(),
      set: (deps, v) => deps.manager.setPerAgentTokenLimit(v),
      min: 0,
      max: 10_000_000,
      prompt: () => t(
        "Per-subagent token cap for spend warnings (0 = off)",
        "单个子代理用量预警的 token 上限（0 = 关闭）",
      ),
    }),
    toggleEntry({
      id: "showActivityStream",
      name: () => t("Activity stream", "活动流"),
      get: () => isShowActivityStream(),
      set: (_d, v) => setShowActivityStream(v),
    }),
    toggleEntry({
      id: "showTokenUsage",
      name: () => t("Token usage display", "token 用量显示"),
      get: () => isShowTokenUsage(),
      set: (_d, v) => setShowTokenUsage(v),
    }),
    toggleEntry({
      id: "showTurnProgress",
      name: () => t("Turn progress display", "轮次进度显示"),
      get: () => isShowTurnProgress(),
      set: (_d, v) => setShowTurnProgress(v),
    }),
  ];
}
