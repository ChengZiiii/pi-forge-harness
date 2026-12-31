import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import {
  getPromptCompressionLevel,
  setPromptCompressionLevel,
} from "../agent-registry.js";
import { getLanguage, t } from "../i18n.js";
import { hasSummaryOwner, showCompactionSettingsMenu } from "../forge/compaction-settings.js";
import { showPermissionModeMenu } from "../forge/permission-settings.js";
import { currentTrust } from "../current-trust.js";
import type { SubagentScheduler } from "../schedule.js";
import type { SettingsGetters, SettingsSetters } from "../settings.js";
import { loadSettings, saveAndEmitChanged } from "../settings.js";
import type { PromptCompressionLevel } from "../types.js";
import {
  buildSettingEntries,
  displayJoinMode,
  groupMenuLabel,
  JOIN_REPORT_OPTIONS,
  SETTINGS_GROUPS,
  type ConcurrencySettingsAdapter,
  type SettingsGroupId,
  type SettingsSaveOptions,
  type SettingsUiDeps,
} from "./settings-schema.js";
import { buildSettingsSnapshot } from "./settings-snapshot.js";
import { showReadOnlyPanel } from "./read-only-panel.js";

type Ctx = ExtensionCommandContext;

function sessionIdOf(ctx: Ctx): string | undefined {
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

export interface ShowSettingsOptions {
  /** False once the originating session/overview snapshot is stale. */
  isAlive?: () => boolean;
  concurrency?: ConcurrencySettingsAdapter;
}

export async function showSettings(
  ctx: ExtensionCommandContext,
  manager: AgentManager,
  pi: ExtensionAPI,
  scheduler: SubagentScheduler,
  getters: SettingsGetters,
  setters: SettingsSetters,
  options: ShowSettingsOptions = {},
): Promise<void> {
  const initialSessionId = sessionIdOf(ctx);
  const initialCwd = ctx.cwd;
  const isCurrent = (): boolean => {
    if (options.isAlive && options.isAlive() !== true) return false;
    if (sessionIdOf(ctx) !== initialSessionId) return false;
    if (ctx.cwd !== initialCwd) return false;
    return true;
  };

  const deps: SettingsUiDeps = {
    pi, manager, scheduler, getters, setters, concurrency: options.concurrency,
    isCurrent,
    notifyApplied: (c, message, settingId, saveOptions) => {
      if (!isCurrent()) return;
      notifyApplied(c, pi, manager, getters, message, settingId, saveOptions);
    },
  };

  const submenus = {
    openCoordination: (c: Ctx, d: SettingsUiDeps) => showCoordinationMenu(c, d.pi, d.manager, d.getters, d.setters, d.isCurrent),
    openCompression: (c: Ctx, d: SettingsUiDeps) => showAgentBrevityMenu(c, d.pi, d.manager, d.getters, d.isCurrent),
    openCompaction: (c: Ctx, d: SettingsUiDeps) => {
      if (!d.isCurrent()) return Promise.resolve();
      return showCompactionSettingsMenu(c, {
        modelRegistry: c.modelRegistry,
        getSessionModel: () => c.model,
        getWindowTokens: () => c.getContextUsage()?.contextWindow ?? c.model?.contextWindow,
        hasSummaryOwner: () => hasSummaryOwner(pi),
        getHostSettings: () => {
          const host = pi.getSettings().compaction;
          return { ...host, ...host?.modelOverrides?.[c.model?.provider + "/" + c.model?.id] };
        },
        isCurrent: d.isCurrent,
      });
    },
    openPermissionMode: (c: Ctx, d: SettingsUiDeps) => showPermissionModeMenu(c, d.isCurrent),
  };

  // Regenerate entries and localized label maps on EVERY navigation round so a
  // language switch (or any state change between rounds) can never leave a
  // stale label mapped to a stale action. Dispatch is on stable ids only.
  while (true) {
    if (!isCurrent()) return;
    const categories = SETTINGS_GROUPS.map((group) => ({ group, label: groupMenuLabel(group) }));
    const selectedCategory = await ctx.ui.select(t("Settings", "设置"), categories.map((c) => c.label));
    if (!isCurrent()) return;
    if (!selectedCategory) return;
    // Rebuild the label map after the await so a language switch (or any
    // concurrent state change) during the prompt rejects a stale response.
    const freshCategoryByLabel = new Map(
      SETTINGS_GROUPS.map((group) => [groupMenuLabel(group), group as SettingsGroupId]),
    );
    const group = freshCategoryByLabel.get(selectedCategory);
    if (!group) {
      ctx.ui.notify(
        t("Invalid settings option — please select again.", "无效的设置选项，请重新选择。"),
        "warning",
      );
      continue;
    }

    const groupEntries = buildSettingEntries(submenus).filter((entry) => entry.group === group);

    // Single-entry groups (General = language, Context compaction = its atomic
    // menu) are direct entries: selecting the category runs that entry instead
    // of opening a pointless one-item page. An edit returns to the category
    // list, which redraws with freshly generated labels.
    if (groupEntries.length === 1) {
      await groupEntries[0].edit(ctx, deps);
      if (!isCurrent()) return;
      continue;
    }

    // Group page loop: Esc returns to the category list; after an edit the
    // page redraws with freshly regenerated entries and localized labels.
    while (true) {
      if (!isCurrent()) return;
      const pageLabel = groupMenuLabel(group);
      const pageEntries = buildSettingEntries(submenus).filter((entry) => entry.group === group);
      const pageDeps = group === "permissionsDesktop" ? { ...deps, pageSettings: loadSettings(process.cwd(), { projectTrusted: false }) }
        : group === "concurrency" && deps.concurrency?.readPage ? { ...deps, pageConcurrency: (() => { try { return deps.concurrency!.readPage!(ctx); } catch { return {}; } })() } : deps;
      const labels = pageEntries.map((entry) => entry.label(pageDeps, ctx));
      const choice = await ctx.ui.select(pageLabel, labels);
      if (!isCurrent()) return;
      if (!choice) break;

      // Re-generate entries and labels after the await so stale responses from
      // before a language/state change are rejected instead of dispatched.
      const freshEntries = buildSettingEntries(submenus).filter((entry) => entry.group === group);
      const freshDeps = group === "permissionsDesktop" ? { ...deps, pageSettings: loadSettings(process.cwd(), { projectTrusted: false }) }
        : group === "concurrency" && deps.concurrency?.readPage ? { ...deps, pageConcurrency: (() => { try { return deps.concurrency!.readPage!(ctx); } catch { return {}; } })() } : deps;
      const freshByLabel = new Map(
        freshEntries.map((entry) => [entry.label(freshDeps, ctx), entry.id]),
      );
      const selectedId = freshByLabel.get(choice);
      const entry = selectedId
        ? freshEntries.find((candidate) => candidate.id === selectedId)
        : undefined;
      if (!entry) {
        ctx.ui.notify(
          t("Invalid settings option — please select again.", "无效的设置选项，请重新选择。"),
          "warning",
        );
        continue;
      }
      await entry.edit(ctx, deps);
      if (!isCurrent()) return;
    }
  }
}

export async function showCoordinationMenu(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  getters: SettingsGetters,
  setters: SettingsSetters,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  while (true) {
    if (!isCurrent()) return;
    const promptLanguage = getLanguage();
    const currentJoin = displayJoinMode(getters.getDefaultJoinMode());
    const options = JOIN_REPORT_OPTIONS.map(({ mode, en, zh }) => {
      const label = t(
        `Background agent reporting: ${mode} — ${en}${mode === currentJoin ? " ◀ current" : ""}`,
        `后台代理结果汇报方式：${mode} — ${zh}${mode === currentJoin ? " ◀ 当前" : ""}`,
      );
      return { mode, label };
    });
    const value = await ctx.ui.select(
      t("Background agent reporting", "后台代理结果汇报方式"),
      options.map((option) => option.label),
    );
    if (!isCurrent()) return;
    if (!value) return;
    if (getLanguage() !== promptLanguage) {
      ctx.ui.notify(
        t("Settings changed — please select again.", "设置已变化，请重新选择。"),
        "warning",
      );
      continue;
    }

    // Resolve against freshly rendered labels so a stale response from before a
    // concurrent state change cannot match an old option or initial value.
    const freshJoin = displayJoinMode(getters.getDefaultJoinMode());
    const freshOptions = JOIN_REPORT_OPTIONS.map(({ mode, en, zh }) => ({
      mode,
      label: t(
        `Background agent reporting: ${mode} — ${en}${mode === freshJoin ? " ◀ current" : ""}`,
        `后台代理结果汇报方式：${mode} — ${zh}${mode === freshJoin ? " ◀ 当前" : ""}`,
      ),
    }));
    const mode = freshOptions.find((option) => option.label === value)?.mode;
    if (!mode) {
      ctx.ui.notify(
        t("Unexpected reporting option — please select again.", "无效的汇报方式选项，请重新选择。"),
        "warning",
      );
      continue;
    }
    if (mode === freshJoin) {
      // Covers a stored legacy "group": it is marked smart and re-picking
      // smart writes nothing, keeping the original value on disk intact.
      ctx.ui.notify(
        t(`Reporting mode already ${mode}.`, `汇报方式已经是 ${mode}。`),
        "info",
      );
      continue;
    }
    setters.setDefaultJoinMode(mode);
    notifyApplied(
      ctx,
      pi,
      manager,
      getters,
      t(`Background agent reporting set to ${mode}`, `后台代理结果汇报方式已设为 ${mode}`),
      "coordination",
    );
    // A successful choice is a completed edit: return to the parent settings
    // page, which redraws with the new current value.
    return;
  }
}

// ── Built-in agent instruction brevity submenu (formerly prompt compression) ──

async function showAgentBrevityMenu(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  getters: SettingsGetters,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  while (true) {
    if (!isCurrent()) return;
    const promptLanguage = getLanguage();
    const levels: Array<{ level: PromptCompressionLevel; en: string; zh: string }> = [
      { level: "minimal", en: "minimal — least concise; most explicit guidance", zh: "minimal — 最不精简，指导最明确" },
      { level: "balanced", en: "balanced — concise guidance (default)", zh: "balanced — 简明指导（默认）" },
      { level: "aggressive", en: "aggressive — shortest guidance; reduced protocol detail", zh: "aggressive — 最短指导，精简协议细节" },
    ];
    const buildOptions = () => {
      const active = getPromptCompressionLevel();
      return levels.map(({ level, en, zh }) => ({
        level,
        label: t(
          `${en}${level === active ? " ◀ current" : ""}`,
          `${zh}${level === active ? " ◀ 当前" : ""}`,
        ),
      }));
    };
    const options = buildOptions();
    const compareLabel = t("📊 Scope and template-size comparison", "📊 范围与模板大小对照");
    const value = await ctx.ui.select(
      t("Built-in agent instruction brevity", "内置代理指令精简程度"),
      [...options.map((option) => option.label), compareLabel],
    );
    if (!isCurrent()) return;
    if (!value) return;
    if (getLanguage() !== promptLanguage) {
      ctx.ui.notify(
        t("Settings changed — please select again.", "设置已变化，请重新选择。"),
        "warning",
      );
      continue;
    }
    if (value === compareLabel) {
      await showBrevityComparison(ctx);
      continue;
    }
    const freshOptions = buildOptions();
    const selected = freshOptions.find((option) => option.label === value)?.level;
    if (!selected) {
      ctx.ui.notify(
        t("Unexpected brevity option — please select again.", "无效的精简程度选项，请重新选择。"),
        "warning",
      );
      continue;
    }
    const level = selected;
    if (level === getPromptCompressionLevel()) {
      ctx.ui.notify(
        t(`Built-in agent instruction brevity already ${level}.`, `内置代理指令精简程度已经是 ${level}。`),
        "info",
      );
      continue;
    }
    setPromptCompressionLevel(level);
    notifyApplied(
      ctx,
      pi,
      manager,
      getters,
      t(`Built-in agent instruction brevity set to ${level}`, `内置代理指令精简程度已设为 ${level}`),
      "promptCompression",
    );
    return;
  }
}

async function showBrevityComparison(ctx: Ctx): Promise<void> {
  const rule = "─".repeat(83);
  const table = t(
    `# Built-in Agent Instruction Brevity — Scope and Template Size

Selects static instruction variants for built-in agents. It does not compact
conversation history, inherited context, task prompts, custom-agent bodies,
memory, skills, or tool schemas.

Character counts below compare isolated templates, not complete model requests.
They are not tokenizer measurements. Do not add rows together: one agent run uses
one agent prompt, and the handoff row applies only when handoff: true.

${rule}
| Component            | Minimal chars | Balanced chars | Aggressive chars | Aggressive vs balanced |
|──────────────────────|──────────────:|───────────────:|─────────────────:|──────────────────────:|
| Handoff instructions |         2,334 |            971 |              118 |            −853 chars |
| Explore readonly     |         1,159 |            802 |              571 |            −231 chars |
| Plan readonly        |         1,188 |            831 |              600 |            −231 chars |
| Analysis readonly    |         1,244 |            887 |              656 |            −231 chars |
${rule}

SCOPE:
- Built-in Explore/Plan/Analysis: read-only warning + tool guidance.
- Agents with handoff: true: structured handoff instructions.
- Custom prompt bodies are not compressed. With handoff: false, a custom-agent
  prompt_compression override currently has no effect.
- Append-mode agents vary only when an enabled handoff block is present.

ACTUAL IMPACT:
Provider input tokens depend on the model tokenizer, prompt caching, selected agent,
turn count, inherited context, memory, skills, and tool schemas. Measure real runs
with provider-reported input usage or runner telemetry.

PRECEDENCE: per-agent prompt_compression > effective setting (trusted project over global) > balanced.
`,
    `# 内置代理指令精简程度 — 范围与模板大小

只为内置代理选择静态指令变体，不会压缩会话历史、继承上下文、任务提示、
自定义代理正文、记忆、技能或工具 schema。

下方字符数比较的是孤立模板，不是完整模型请求，也不是分词器测量值。
不要把各行相加：一次代理运行只用一份代理提示，交接行仅在 handoff: true 时生效。

${rule}
| 组件                 | 精简字符 | 均衡字符 | 激进字符 | 激进相对均衡 |
|──────────────────────|────────:|---:|---:|---:|
| 交接指令             |    2,334 |      971 |      118 | −853 字符 |
| Explore 只读         |    1,159 |      802 |      571 | −231 字符 |
| Plan 只读            |    1,188 |      831 |      600 | −231 字符 |
| Analysis 只读        |    1,244 |      887 |      656 | −231 字符 |
${rule}

范围：
- 内置 Explore/Plan/Analysis：只读警告 + 工具指导。
- handoff: true 的代理：结构化交接指令。
- 自定义提示正文不压缩。handoff: false 时，自定义代理的
  prompt_compression 覆盖当前不生效。
- 追加模式代理仅在启用交接块时才有差异。

实际影响：
提供商输入 token 取决于模型分词器、提示缓存、所选代理、轮次数、继承上下文、
记忆、技能和工具 schema。请用提供商报告的输入用量或运行器遥测测量真实运行。

优先级：单个代理 prompt_compression > 生效设置（可信项目覆盖全局）> balanced。
`,
  );
  await showReadOnlyPanel(ctx, t("Instruction Brevity Scope", "指令精简范围"), table);
}

export function notifyApplied(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  getters: SettingsGetters,
  successMessage: string,
  settingId?: string,
  options?: SettingsSaveOptions,
): void {
  const snapshot = buildSettingsSnapshot(manager, getters);
  const cwd = typeof ctx.cwd === "string" ? ctx.cwd : process.cwd();
  const projectTrusted = currentTrust(ctx);
  const { message, level, error } = saveAndEmitChanged(
    snapshot,
    successMessage,
    (event, payload) => pi.events.emit(event, payload),
    cwd,
    { settingId, projectTrusted, projectPatch: options?.projectPatch, globalPatch: options?.globalPatch },
  );
  ctx.ui.notify(level === "warning" && options?.persistedOnlyFailure
    ? [options.persistedOnlyFailure, error].filter(Boolean).join(" · ") : message, level);
}
