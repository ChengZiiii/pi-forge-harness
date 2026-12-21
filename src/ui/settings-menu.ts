import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import {
  getPromptCompressionLevel,
  setPromptCompressionLevel,
} from "../agent-registry.js";
import { t } from "../i18n.js";
import { showCompactionSettingsMenu } from "../forge/compaction-settings.js";
import { showPermissionModeMenu } from "../forge/permission-settings.js";
import { resolveProjectTrust } from "../project-trust.js";
import type { SubagentScheduler } from "../schedule.js";
import type { SettingsGetters, SettingsSetters } from "../settings.js";
import { saveAndEmitChanged } from "../settings.js";
import type { JoinMode, PromptCompressionLevel } from "../types.js";
import {
  buildSettingEntries,
  type SettingsUiDeps,
} from "./settings-schema.js";
import { buildSettingsSnapshot } from "./settings-snapshot.js";

type Ctx = ExtensionCommandContext;

export async function showSettings(
  ctx: ExtensionCommandContext,
  manager: AgentManager,
  pi: ExtensionAPI,
  scheduler: SubagentScheduler,
  getters: SettingsGetters,
  setters: SettingsSetters,
): Promise<void> {
  const deps: SettingsUiDeps = {
    pi, manager, scheduler, getters, setters,
    notifyApplied: (c, message, settingId) => notifyApplied(c, pi, manager, getters, message, settingId),
  };

  const entries = buildSettingEntries({
    openCoordination: (c, d) => showCoordinationMenu(c, d.pi, d.manager, d.getters, d.setters),
    openCompression: (c, d) => showPromptCompressionMenu(c, d.pi, d.manager, d.getters),
    openCompaction: (c) => showCompactionSettingsMenu(c, {
      modelRegistry: c.modelRegistry,
      getSessionModel: () => c.model,
      getWindowTokens: () => c.getContextUsage()?.contextWindow ?? c.model?.contextWindow,
      getHostSettings: () => {
        const host = pi.getSettings().compaction;
        return { ...host, ...host?.modelOverrides?.[c.model?.provider + "/" + c.model?.id] };
      },
    }),
    openPermissionMode: (c) => showPermissionModeMenu(c),
  });

  const labels = entries.map((e) => e.label(deps));
  const byLabel = new Map(labels.map((label, index) => [label, entries[index].id]));
  const choice = await ctx.ui.select(t("Settings", "设置"), labels);
  if (!choice) return;

  // Dispatch on stable descriptor id, never on label text.
  const selectedId = byLabel.get(choice);
  const entry = selectedId ? entries.find((candidate) => candidate.id === selectedId) : undefined;
  if (!entry) {
    ctx.ui.notify(
      t("Invalid settings option — please select again.", "无效的设置选项，请重新选择。"),
      "warning",
    );
    return;
  }
  await entry.edit(ctx, deps);
}

interface JoinOption {
  mode: JoinMode;
  en: string;
  zh: string;
}

const JOIN_MODE_OPTIONS: readonly JoinOption[] = [
  { mode: "smart", en: "auto-group 2+ agents in the same turn (default)", zh: "同一轮中 2 个及以上代理自动汇合（默认）" },
  { mode: "async", en: "always notify individually", zh: "始终逐个通知" },
  { mode: "group", en: "always group background agents", zh: "始终汇总后台代理" },
  { mode: "swarm", en: "dynamic collaborative group (agents can join at runtime)", zh: "动态协作组（代理可在运行时加入）" },
];

export async function showCoordinationMenu(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  getters: SettingsGetters,
  setters: SettingsSetters,
): Promise<void> {
  while (true) {
    const currentJoin = getters.getDefaultJoinMode();
    const options = JOIN_MODE_OPTIONS.map(({ mode, en, zh }) => {
      const label = t(
        `JOIN: ${mode} — ${en}${mode === currentJoin ? " ◀ current" : ""}`,
        `汇合：${mode} — ${zh}${mode === currentJoin ? " ◀ 当前" : ""}`,
      );
      return { mode, label };
    });
    const byLabel = new Map(options.map((option) => [option.label, option.mode]));
    const value = await ctx.ui.select(
      t("Coordination (join mode)", "协作（汇合模式）"),
      options.map((option) => option.label),
    );
    if (!value) return;

    const mode = byLabel.get(value);
    if (!mode) {
      ctx.ui.notify(
        t("Unexpected coordination option — please select again.", "无效的协作选项，请重新选择。"),
        "warning",
      );
      continue;
    }
    if (mode === currentJoin) {
      ctx.ui.notify(
        t(`Join mode already ${mode}.`, `汇合模式已经是 ${mode}。`),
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
      t(`Join mode set to ${mode}`, `汇合模式已设为 ${mode}`),
      "coordination",
    );
  }
}

// ── Prompt compression submenu ───────────────────────────────────────────

async function showPromptCompressionMenu(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  getters: SettingsGetters,
): Promise<void> {
  while (true) {
    const current = getPromptCompressionLevel();
    const levels: Array<{ level: PromptCompressionLevel; en: string; zh: string }> = [
      { level: "minimal", en: "minimal — least compression; most explicit guidance", zh: "minimal — 压缩最少，指导最明确" },
      { level: "balanced", en: "balanced — concise guidance (default)", zh: "balanced — 简明指导（默认）" },
      { level: "aggressive", en: "aggressive — shortest guidance; reduced protocol detail", zh: "aggressive — 最短指导，精简协议细节" },
    ];
    const options = levels.map(({ level, en, zh }) => ({
      level,
      label: t(
        `${en}${level === current ? " ◀ current" : ""}`,
        `${zh}${level === current ? " ◀ 当前" : ""}`,
      ),
    }));
    const compareLabel = t("📊 Scope and template-size comparison", "📊 范围与模板大小对照");
    const byLabel = new Map<string, PromptCompressionLevel | "compare">(
      options.map((option) => [option.label, option.level]),
    );
    byLabel.set(compareLabel, "compare");
    const value = await ctx.ui.select(
      t("Prompt compression level", "提示词压缩级别"),
      [...options.map((option) => option.label), compareLabel],
    );
    if (!value) return;
    const selected = byLabel.get(value);
    if (selected === "compare") {
      await showCompressionComparison(ctx);
      continue;
    }
    if (!selected) {
      ctx.ui.notify(
        t("Unexpected prompt compression option — please select again.", "无效的提示词压缩选项，请重新选择。"),
        "warning",
      );
      continue;
    }
    const level = selected;
    if (level === current) {
      ctx.ui.notify(
        t(`Prompt compression already set to ${level}.`, `提示词压缩已经是 ${level}。`),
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
      t(`Prompt compression set to ${level}`, `提示词压缩已设为 ${level}`),
      "promptCompression",
    );
    return;
  }
}

async function showCompressionComparison(ctx: Ctx): Promise<void> {
  const rule = "─".repeat(83);
  const table = t(
    `# Prompt Compression — Scope and Template Size

Selects static instruction variants. It does not compact conversation history,
inherited context, task prompts, custom-agent bodies, memory, skills, or tool schemas.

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

PRECEDENCE: per-agent prompt_compression > global setting > balanced
`,
    `# 提示词压缩 — 范围与模板大小

只选择静态指令变体，不会压缩会话历史、继承上下文、任务提示、自定义代理正文、
记忆、技能或工具 schema。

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

优先级：单个代理 prompt_compression > 全局设置 > balanced
`,
  );
  await ctx.ui.editor(t("Prompt Compression Scope", "提示词压缩范围"), table);
}

export function notifyApplied(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  getters: SettingsGetters,
  successMessage: string,
  settingId?: string,
): void {
  const snapshot = buildSettingsSnapshot(manager, getters);
  const cwd = typeof ctx.cwd === "string" ? ctx.cwd : process.cwd();
  const projectTrusted = resolveProjectTrust(ctx);
  const { message, level } = saveAndEmitChanged(
    snapshot,
    successMessage,
    (event, payload) => pi.events.emit(event, payload),
    cwd,
    { settingId, projectTrusted },
  );
  ctx.ui.notify(message, level);
}
