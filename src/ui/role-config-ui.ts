/**
 * Interactive role configuration controller (native menus/inputs + custom
 * list/multi-select/preview/conflict components). All writes go through the
 * draft/store plan submission in role-operations.ts.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { READ_ONLY_TOOLS } from "../readonly-helpers.js";
import { resolveEffectiveModelSelection } from "../invocation-config.js";
import { roleModelDefault } from "../forge/pool/role-model-default.js";
import { captureDispatchBudget } from "../dispatch-budget.js";
import { modelRefOf, type ModelRegistry } from "../model-resolver.js";
import { t } from "../i18n.js";
import {
  displayRoleScope,
  resolveRoleEnvironment,
  resolveRoleTarget,
  listRoleTargets,
  type RoleEnvironment,
  type RoleTarget,
} from "../forge/pool/role-target.js";
import {
  createEditRoleDraft,
  createEjectDraft,
  createNewRoleDraft,
  discardDraftRawEdit,
  draftIsDirty,
  evaluateDraft,
  renderDraftCandidate,
  setDraftField,
  setDraftRawEdit,
  type DraftField,
  type DraftPermission,
  type DraftTools,
  type RoleDraft,
} from "../forge/pool/role-draft.js";
import {
  buildRoleEffectiveViews,
  effectiveSourceLabel,
  evaluateExternalExtensions,
  externalExtensionsEffectiveLabel,
  externalExtensionsSavedLabel,
  externalExtensionsSummary,
  isReadOnlyRoleName,
  roleStatusLabel,
  type RoleEffectiveView,
  type RoleExternalExtensionView,
} from "../forge/pool/role-effective.js";
import {
  formatRoleReceipt,
  retryRoleReload,
  type RoleSaveReceipt,
} from "../forge/pool/role-receipt.js";
import {
  buildModelPickerCatalog,
  evaluateModel,
  evaluateModelAndThinking,
  type ModelPickerEntry,
} from "../forge/pool/model-capability.js";
import { THINKING_LEVELS } from "../types.js";
import {
  RolePreviewStaleError,
  contextChanged,
  prepareBuiltinDisablePlan,
  prepareDeleteResetPlan,
  prepareEnableDisablePlan,
  previewAndSubmitDraft,
  previewAndSubmitFilePlan,
  showConflictRecovery,
  type FileOperationPlan,
  type SubmitDraftOutcome,
} from "./role-operations.js";
import { RoleStoreError, readRoleFile } from "../forge/pool/role-store.js";
import { parseRoleDocument } from "../forge/pool/role-document.js";
import { runPermissionPicker, runToolsPicker } from "./role-multiselect.js";
import { runExternalExtensionsPicker } from "./role-external-extensions.js";
import { PreviewComponent, createPreviewModel, previewOverlayOptions, showRolePreview } from "./role-preview.js";
import { truncateToWidth, visibleWidth } from "./tui-shim.js";
import { isExplicitNonTui, notifyNativeTuiOnly } from "./host-capability.js";

export type RoleConfigExit =
  | { action: "back" }
  | { action: "discard" }
  | { action: "open-effective"; target: RoleTarget };

export interface RoleConfigOptions {
  modelRegistry?: ModelRegistry;
  /** Override environment resolver for tests/embedding (defaults to host ctx). */
  resolveEnv?: () => RoleEnvironment;
}

function resolveEnvFromCtx(ctx: ExtensionCommandContext, override?: () => RoleEnvironment): RoleEnvironment {
  return override ? override() : resolveRoleEnvironment(ctx);
}

export function toolsLabel(tools: DraftTools): string {
  if (tools.mode === "default") return t("default (all built-in tools)", "默认（所有内置工具）");
  if (tools.mode === "none") return t("none", "无");
  return tools.names.length ? tools.names.join(", ") : t("none", "无");
}

export function permissionLabel(permission: DraftPermission): string {
  if (permission.mode === "inherit") return t("inherit", "继承");
  if (permission.mode === "disabled") return t("disabled (false)", "禁用（false）");
  return permission.names.length ? permission.names.join(", ") : t("disabled (false)", "禁用（false）");
}

function permissionToSaved(permission: DraftPermission): true | string[] | false {
  if (permission.mode === "inherit") return true;
  if (permission.mode === "disabled") return false;
  return permission.names.length > 0 ? [...permission.names] : false;
}

function externalExtensionOptionLabel(
  evaluation: ReturnType<typeof evaluateDraft>,
  draft: RoleDraft,
  current?: RoleExternalExtensionView,
): string {
  const after = evaluation.permissions?.externalExtensions;
  if (!after) return permissionLabel(draft.fields.extensions);
  const shortSaved = (view: RoleExternalExtensionView): string => {
    if (view.savedMode === "inherit") return t("inherit", "继承");
    if (view.savedMode === "disabled") return t("none", "无");
    return Array.isArray(view.saved) && view.saved.length > 0 ? view.saved.join(", ") : t("none", "无");
  };
  const shortEffective = (view: RoleExternalExtensionView): string =>
    view.effective.length > 0 ? view.effective.join(", ") : t("none", "无");
  const afterText = t(
    `preflight effective ${shortEffective(after)}`,
    `预检生效 ${shortEffective(after)}`,
  );
  if (!current) return `${t("after save", "保存后")} ${shortSaved(after)} [${afterText}]`;
  const currentText = t(
    `preflight effective ${shortEffective(current)}`,
    `预检生效 ${shortEffective(current)}`,
  );
  return t(
    `current ${shortSaved(current)} [${currentText}] → after save ${shortSaved(after)} [${afterText}]`,
    `当前 ${shortSaved(current)}［${currentText}］→ 保存后 ${shortSaved(after)}［${afterText}］`,
  );
}

function promptPreview(text: string, max = 44): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return t("(empty)", "（空）");
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export interface TerminalDimensions {
  columns?: number;
  rows?: number;
}

export function getTerminalDimensions(): TerminalDimensions {
  const stdout = process.stdout as { isTTY?: boolean; columns?: number; rows?: number } | undefined;
  if (!stdout?.isTTY) return {};
  return {
    ...(typeof stdout.columns === "number" && stdout.columns > 0 ? { columns: stdout.columns } : {}),
    ...(typeof stdout.rows === "number" && stdout.rows > 0 ? { rows: stdout.rows } : {}),
  };
}

export function isNarrowTerminal(dimensions?: TerminalDimensions): boolean {
  const dims = dimensions ?? getTerminalDimensions();
  return typeof dims.columns === "number" && dims.columns > 0 && dims.columns < 80;
}

export function isShortTerminal(dimensions?: TerminalDimensions): boolean {
  const dims = dimensions ?? getTerminalDimensions();
  return typeof dims.rows === "number" && dims.rows > 0 && dims.rows <= 30;
}

export function isShortHeaderTerminal(dimensions?: TerminalDimensions): boolean {
  const dims = dimensions ?? getTerminalDimensions();
  // The native selector shows up to ten rows plus scroll/hint chrome. Leave
  // room for those rows even on ordinary-width windows with a short viewport.
  return typeof dims.rows === "number" && dims.rows > 0 && dims.rows <= 40;
}

function fitPlainLine(line: string, maxWidth: number): string {
  if (maxWidth <= 0 || visibleWidth(line) <= maxWidth) return line;
  return truncateToWidth(line, maxWidth, "…").replace(/\u001b\[0m$/, "");
}

// Describe this copy without guessing future task overrides or changing the draft.
function roleRuntime(ctx: ExtensionCommandContext, env: RoleEnvironment, registry: ModelRegistry | undefined,
  fields: { model?: string; maxTurns?: number }, scope: string) {
  const { inherited, source } = roleModelDefault(env);
  const pinned = fields.model && fields.model !== "inherit" ? fields.model : undefined;
  const selection = resolveEffectiveModelSelection({ agentModel: pinned, hostModelOverride: inherited, parentModel: ctx.model, registry });
  const ref = pinned ?? inherited ?? (ctx.model && modelRefOf(ctx.model));
  const label = pinned ? t(`role pin (${scope})`, `角色固定（${scope}）`) : source;
  const model = selection.ok ? `${label}: ${selection.modelRef}`
    : `${label}${ref ? `: ${ref}` : ""} — ${selection.reason}`;
  const { defaultMaxTurns, graceTurns } = captureDispatchBudget();
  const max = fields.maxTurns ?? defaultMaxTurns;
  const budgetSource = fields.maxTurns === undefined ? t("default", "默认") : t("role", "角色");
  const turns = max === 0 ? t(`unlimited (${budgetSource})`, `不限轮数（${budgetSource}）`)
    : t(`${max} + ${graceTurns} grace (${budgetSource})`, `${max} + ${graceTurns} 宽限（${budgetSource}）`);
  return { model, modelSource: label, resolvedRef: selection.ok ? selection.modelRef : undefined, turns,
    inheritChoice: inherited ? `${source}: ${inherited}` : t("inherit (parent model)", "继承（父会话模型）") };
}

type RoleRuntime = ReturnType<typeof roleRuntime>;

export function configHeaderLines(
  draft: RoleDraft,
  evaluation: ReturnType<typeof evaluateDraft>,
  selectedView?: RoleEffectiveView,
  activeView?: RoleEffectiveView,
  compact = false,
  dimensions?: TerminalDimensions,
  runtime?: RoleRuntime,
): string[] {
  const name = draft.fields.name || t("(unnamed)", "（未命名）");
  const operationSuffix = draft.operation === "create" || draft.operation === "eject"
    ? t(` (${draft.operation === "eject" ? "eject override" : "new role"})`, `（${draft.operation === "eject" ? "Eject 覆盖" : "新角色"}）`)
    : "";
  const modified = t(`${evaluation.dirty ? "yes" : "no"}${evaluation.noop ? " (no-op: matches baseline)" : ""}`, `${evaluation.dirty ? "是" : "否"}${evaluation.noop ? "（无变化：与基线一致）" : ""}`);
  const shadowText = (view?: RoleEffectiveView) => view?.shadowed
    ? t(` · shadowed by ${view.shadowedBy ? displayRoleScope(view.shadowedBy.scope) : "a higher-priority copy"}`, ` · 被 ${view.shadowedBy ? displayRoleScope(view.shadowedBy.scope) : "更高优先级副本"} 遮蔽`)
    : "";
  const modelEval = evaluation.modelEvaluation;
  const p = evaluation.permissions;
  if (compact && dimensions && isShortHeaderTerminal(dimensions)) {
    // Short viewports (e.g. 60x24 or a 100x36 window): the native selector
    // displays up to ten options plus chrome, so the header must fit in at
    // most three single-width lines. Full diagnostics remain in Preview and
    // the detail pages.
    const width = Math.max(16, (dimensions.columns ?? 60) - 4);
    const selected = selectedView
      ? `${roleStatusLabel(selectedView)}${selectedView.enabled ? "" : t(" (disabled)", "（已停用）")}${shadowText(selectedView)}`
      : draft.target.exists
        ? t("loaded separately", "单独加载")
        : t("not created yet", "尚未创建");
    const effective = activeView
      ? `${displayRoleScope(activeView.effectiveSource?.scope ?? activeView.target.scope)}${activeView.effectiveBlocked ? t(" blocked", " 阻塞") : ""}`
      : t("none", "无");
    const diagnostics: string[] = [];
    if (evaluation.errors.length) diagnostics.push(t(`Errors: ${evaluation.errors.length}`, `错误：${evaluation.errors.length}`));
    if (evaluation.warnings.length) diagnostics.push(t(`Warnings: ${evaluation.warnings.length}`, `警告：${evaluation.warnings.length}`));
    if (draft.conflict) diagnostics.push(t("CONFLICT", "冲突"));
    if (draft.rawEdit && !draft.rawEdit.valid) diagnostics.push(t("Markdown INVALID", "Markdown 无效"));
    const fullStatus = [t(`Selected: ${selected}`, `已选：${selected}`), t(`Effective: ${effective}`, `生效：${effective}`), ...diagnostics].join(" · ");
    const compactDiagnostics = diagnostics.map((part) => part.replace(/^Errors:/, t("Err:", "错:")).replace(/^Warnings:/, t("Warn:", "警:")));
    const compactStatus = [t(`Sel: ${selected}`, `选：${selected}`), t(`Eff: ${effective}`, `效：${effective}`), ...compactDiagnostics].join(" · ");
    const statusLine = visibleWidth(fullStatus) <= width ? fullStatus : compactStatus;
    const modifiedShort = evaluation.dirty ? t("yes", "是") : evaluation.noop ? t("no (no-op)", "否（无变化）") : t("no", "否");
    return [
      fitPlainLine(t(`Role configuration — ${name}`, `角色配置 — ${name}`), width),
      fitPlainLine(t(`Editing: ${displayRoleScope(draft.scope)}${operationSuffix} · Modified: ${modifiedShort}`, `编辑：${displayRoleScope(draft.scope)}${operationSuffix} · 已修改：${modifiedShort}`), width),
      fitPlainLine(statusLine, width),
    ];
  }
  if (compact) {
    // Narrow terminals (e.g. 60x24): keep the header short so selectable
    // options stay visible; full details remain in options/preview/summary.
    const lines: string[] = [t(`Role configuration — ${name}`, `角色配置 — ${name}`)];
    lines.push(t(`Editing: ${displayRoleScope(draft.scope)}${operationSuffix} · Modified: ${modified}`, `编辑：${displayRoleScope(draft.scope)}${operationSuffix} · 已修改：${modified}`));
    lines.push(
      selectedView
        ? t(`Selected: ${roleStatusLabel(selectedView)}${selectedView.enabled ? "" : " (disabled)"}${shadowText(selectedView)}`, `已选：${roleStatusLabel(selectedView)}${selectedView.enabled ? "" : "（已停用）"}${shadowText(selectedView)}`)
        : t(`Selected: ${draft.target.exists ? "loaded separately" : "not created yet"}`, `已选：${draft.target.exists ? "单独加载" : "尚未创建"}`),
    );
    lines.push(
      activeView
        ? t(`Effective: ${effectiveSourceLabel(activeView)} — ${roleStatusLabel(activeView)}${activeView.effectiveBlocked ? " (blocked)" : ""}`, `生效：${effectiveSourceLabel(activeView)} — ${roleStatusLabel(activeView)}${activeView.effectiveBlocked ? "（阻塞）" : ""}`)
        : t("Effective: none", "生效：无"),
    );
    if (modelEval) {
      lines.push(t(`Model: ${draft.fields.model ?? runtime?.model ?? "inherit (parent)"} — ${modelEval.model.status}`, `模型：${draft.fields.model ?? runtime?.model ?? "继承（父会话）"} — ${modelEval.model.status}`));
      lines.push(t(`Thinking: ${draft.fields.thinking ?? "inherit"} — ${modelEval.thinking.status}`, `推理：${draft.fields.thinking ?? "继承"} — ${modelEval.thinking.status}`));
    }
    if (p) {
      const ext = externalExtensionsSummary(p.externalExtensions);
      const skills = p.skills === false ? t("disabled", "已禁用") : p.skills === true ? t("inherit", "继承") : p.skills.join(", ");
      const permLine = t(
        `Perms: tools ${p.declaredToolsLabel} → ${p.effectiveTools.join(", ") || "none"} · After-save external extensions ${ext} · Skills ${skills}`,
        `权限：工具 ${p.declaredToolsLabel} → ${p.effectiveTools.join(", ") || "无"} · 保存后外部扩展 ${ext} · 技能 ${skills}`,
      );
      const compactWidth = dimensions?.columns ? Math.max(16, dimensions.columns - 4) : undefined;
      lines.push(compactWidth ? fitPlainLine(permLine, compactWidth) : permLine);
    }
    lines.push(
      draft.rawEdit
        ? draft.rawEdit.valid
          ? t("Advanced Markdown: valid", "高级 Markdown：有效")
          : t("Advanced Markdown: INVALID", "高级 Markdown：无效")
        : t("Advanced Markdown: not used", "高级 Markdown：未使用"),
    );
    if (evaluation.errors.length) {
      lines.push(t(`Errors (${evaluation.errors.length})`, `错误（${evaluation.errors.length}）`));
      for (const error of evaluation.errors) {
        lines.push(`  ${t("ERROR", "错误")}${error.field ? ` [${error.field}]` : ""} (${error.code}): ${error.message}`);
      }
    }
    if (evaluation.warnings.length) {
      lines.push(t(`Warnings / unverified (${evaluation.warnings.length})`, `警告 / 未验证（${evaluation.warnings.length}）`));
      for (const warning of evaluation.warnings) {
        lines.push(`  ${t("WARN", "警告")}${warning.field ? ` [${warning.field}]` : ""} (${warning.code}): ${warning.message}`);
      }
    }
    if (draft.conflict) lines.push(t(`CONFLICT: ${draft.conflict.reason}`, `冲突：${draft.conflict.reason}`));
    return lines;
  }
  const lines: string[] = [];
  lines.push(t(`Role configuration — ${name}`, `角色配置 — ${name}`));
  lines.push(
    t(`Editing: ${displayRoleScope(draft.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}${operationSuffix}`, `编辑：${displayRoleScope(draft.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}${operationSuffix}`),
  );
  lines.push(t(`Modified: ${modified}`, `已修改：${modified}`));
  if (selectedView) {
    lines.push(
      t(`Selected copy: ${roleStatusLabel(selectedView)}${selectedView.enabled ? "" : " (disabled)"}${shadowText(selectedView)}`, `已选副本：${roleStatusLabel(selectedView)}${selectedView.enabled ? "" : "（已停用）"}${shadowText(selectedView)}`),
    );
  } else {
    lines.push(t(`Selected copy: ${draft.target.exists ? "loaded in registry separately" : "not created yet"}`, `已选副本：${draft.target.exists ? "在注册表中单独加载" : "尚未创建"}`));
  }
  if (activeView) {
    lines.push(
      t(`Effective source: ${effectiveSourceLabel(activeView)} — ${roleStatusLabel(activeView)}${activeView.effectiveBlocked ? " (blocked; lower-priority copies are not silently substituted)" : ""}`, `生效来源：${effectiveSourceLabel(activeView)} — ${roleStatusLabel(activeView)}${activeView.effectiveBlocked ? "（阻塞；不会静默改用低优先级副本）" : ""}`),
    );
  } else {
    lines.push(t("Effective source: none (no loaded copy for this name)", "生效来源：无（该名称没有已加载副本）"));
  }
  if (modelEval) {
    lines.push(
      t(`Model: ${draft.fields.model ?? runtime?.model ?? "inherit (parent)"} — ${modelEval.model.status}${modelEval.model.reason && (draft.fields.model || !runtime) ? ` (${modelEval.model.reason})` : ""}`, `模型：${draft.fields.model ?? runtime?.model ?? "继承（父会话）"} — ${modelEval.model.status}${modelEval.model.reason && (draft.fields.model || !runtime) ? `（${modelEval.model.reason}）` : ""}`),
    );
    lines.push(
      t(`Thinking: ${draft.fields.thinking ?? "inherit"} — ${modelEval.thinking.status}${modelEval.thinking.supportedThinking.length ? ` [supported: ${modelEval.thinking.supportedThinking.join(", ")}]` : ""}${modelEval.thinking.reason ? ` (${modelEval.thinking.reason})` : ""}`, `推理：${draft.fields.thinking ?? "继承"} — ${modelEval.thinking.status}${modelEval.thinking.supportedThinking.length ? ` [支持：${modelEval.thinking.supportedThinking.join(", ")}]` : ""}${modelEval.thinking.reason ? `（${modelEval.thinking.reason}）` : ""}`),
    );
  }
  if (p) {
    const width = dimensions?.columns ? Math.max(16, dimensions.columns - 4) : undefined;
    const push = (line: string) => lines.push(width ? fitPlainLine(line, width) : line);
    push(
      t(`Permissions: declared tools ${p.declaredToolsLabel} · effective ${p.effectiveTools.join(", ") || "none"} · After-save external extensions ${externalExtensionsSummary(p.externalExtensions)} · Skills ${p.skills === false ? "disabled" : p.skills === true ? "inherit all" : p.skills.join(", ")} (${p.skillsStatus})`, `权限：声明工具 ${p.declaredToolsLabel} · 生效 ${p.effectiveTools.join(", ") || "无"} · 保存后外部扩展 ${externalExtensionsSummary(p.externalExtensions)} · 技能：${p.skills === false ? "已禁用" : p.skills === true ? "继承全部" : p.skills.join(", ")}（${p.skillsStatus}）`),
    );
    for (const reason of p.externalExtensions.restrictionReasons) {
      push(t(`  · After-save external extension restriction: ${reason}`, `  · 保存后外部扩展限制：${reason}`));
    }
    for (const blocked of p.externalExtensions.blocked) {
      push(t(`  · After-save external extension blocked: ${blocked.name} — ${blocked.reason}`, `  · 保存后外部扩展受限：${blocked.name} — ${blocked.reason}`));
    }
    for (const note of p.notes) {
      if (/^(External extension|外部扩展)/.test(note)) continue;
      push(`  · ${note}`);
    }
    if (p.skillsNote) push(t(`  · Skills note: ${p.skillsNote}`, `  · 技能说明：${p.skillsNote}`));
  }
  if (draft.rawEdit) {
    lines.push(
      draft.rawEdit.valid
        ? t("Advanced Markdown: valid (authoritative for this shared draft)", "高级 Markdown：有效（此共享草稿以此为准）")
        : t(`Advanced Markdown: INVALID (${draft.rawEdit.errors.join("; ")}); text retained for repair and structured edits are blocked until fixed or discarded.`, `高级 Markdown：无效（${draft.rawEdit.errors.join("; ")}）；文本已保留以便修复，修复或放弃前结构化编辑被阻止。`),
    );
  } else {
    lines.push(t("Advanced Markdown: not used (structured fields serialized onto preserved baseline)", "高级 Markdown：未使用（结构化字段序列化到保留的基线上）"));
  }
  if (evaluation.errors.length) {
    lines.push(t(`Errors (${evaluation.errors.length}):`, `错误（${evaluation.errors.length}）：`));
    for (const error of evaluation.errors) {
      lines.push(`  ${t("ERROR", "错误")}${error.field ? ` [${error.field}]` : ""} (${error.code}): ${error.message}`);
    }
  }
  if (evaluation.warnings.length) {
    lines.push(t(`Warnings / unverified (${evaluation.warnings.length}):`, `警告 / 未验证（${evaluation.warnings.length}）：`));
    for (const warning of evaluation.warnings) {
      lines.push(`  ${t("WARN", "警告")}${warning.field ? ` [${warning.field}]` : ""} (${warning.code}): ${warning.message}`);
    }
  }
  if (draft.conflict) {
    lines.push(t(`CONFLICT: ${draft.conflict.reason} (disk version ${draft.conflict.currentVersion?.slice(0, 12) ?? "unknown"})`, `冲突：${draft.conflict.reason}（磁盘版本 ${draft.conflict.currentVersion?.slice(0, 12) ?? "未知"}）`));
  }
  return lines;
}

export const CONFIG_OPTION = {
  name: "Identity · Name",
  description: "Identity · Description",
  displayName: "Identity · Display name",
  model: "Model and reasoning · Model",
  thinking: "Model and reasoning · Thinking",
  tools: "Permissions · Tools",
  extensions: "Permissions · External Extensions",
  skills: "Permissions · Skills",
  readOnlyPreset: "Permissions · Apply Read-only preset (read, grep; extensions off)",
  promptMode: "Instructions · Prompt mode",
  prompt: "Instructions · System prompt",
  maxTurns: "Instructions · Max turns",
  advanced: "Advanced · Raw Markdown",
  preview: "Preview & save",
  toggle: "Enable / Disable this copy",
  deleteReset: "Delete / Reset this copy",
  back: "Back",
} as const;

export interface ConfigOptionEntry {
  key: string;
  label: string;
}

export interface ConfigOptionLayout {
  runtime?: RoleRuntime;
  compact?: boolean;
  maxWidth?: number;
  currentExtensions?: RoleExternalExtensionView;
}

export function buildConfigOptionEntries(
  draft: RoleDraft,
  evaluation: ReturnType<typeof evaluateDraft>,
  enabled: boolean,
  layout: ConfigOptionLayout = {},
): ConfigOptionEntry[] {
  const rawState = draft.rawEdit
    ? draft.rawEdit.valid
      ? t("valid; open to edit", "有效；打开编辑")
      : t("INVALID — open to repair", "无效 — 打开修复")
    : t("open advanced editor", "打开高级编辑器");
  const blocked = evaluation.canSave ? "" : t(" (blocked — review errors)", "（已阻止 — 请检查错误）");
  const previewLabel = `${t("Preview & save", "预览并保存")}${blocked}`;
  const label = {
    name: t("Identity · Name", "身份 · 名称"),
    description: t("Identity · Description", "身份 · 描述"),
    displayName: t("Identity · Display name", "身份 · 显示名称"),
    model: t("Model and reasoning · Model", "模型与推理 · 模型"),
    thinking: t("Model and reasoning · Thinking", "模型与推理 · 推理"),
    tools: t("Permissions · Tools", "权限 · 工具"),
    extensions: t("Permissions · External Extensions", "权限 · 外部扩展"),
    skills: t("Permissions · Skills", "权限 · 技能"),
    readOnlyPreset: t("Permissions · Apply Read-only preset (read, grep; extensions off)", "权限 · 应用只读预设（read、grep；关闭扩展）"),
    promptMode: t("Instructions · Prompt mode", "指令 · 提示词模式"),
    prompt: t("Instructions · System prompt", "指令 · 系统提示词"),
    maxTurns: t("Instructions · Max turns", "指令 · 最大轮数"),
    advanced: t("Advanced · Raw Markdown", "高级 · 原始 Markdown"),
    preview: t("Preview & save", "预览并保存"),
    toggle: t("Enable / Disable this copy", "启用 / 停用此副本"),
    deleteReset: t("Delete / Reset this copy", "删除 / 重置此副本"),
    back: t("Back", "返回"),
  };
  const inherit = t("inherit", "继承");
  const inheritParent = t("inherit (parent)", "继承（父会话）");
  const required = t("(required)", "（必填）");
  const empty = t("(empty)", "（空）");
  const chars = t("chars", "字符");
  const notUsed = t("not used", "未使用");
  const valid = t("valid", "有效");
  const invalid = t("INVALID", "无效");
  if (layout.compact) {
    const maxWidth = Math.max(16, layout.maxWidth ?? 54);
    const fit = (text: string) => fitPlainLine(text, maxWidth);
    const entries: ConfigOptionEntry[] = [
      { key: CONFIG_OPTION.name, label: `${t("Identity: Name", "身份：名称")} — ${draft.fields.name || required}` },
      { key: CONFIG_OPTION.description, label: `${t("Identity: Description", "身份：描述")} — ${promptPreview(draft.fields.description, 28)}` },
      { key: CONFIG_OPTION.displayName, label: `${t("Identity: Display name", "身份：显示名称")} — ${draft.fields.displayName ?? t("(inherit)", "（继承）")}` },
      { key: CONFIG_OPTION.model, label: `${t("Model: Model", "模型：模型")} — ${draft.fields.model ?? layout.runtime?.model ?? inheritParent}` },
      { key: CONFIG_OPTION.thinking, label: `${t("Model: Thinking", "模型：推理")} — ${draft.fields.thinking ?? inherit}` },
      { key: CONFIG_OPTION.tools, label: `${t("Permissions: Tools", "权限：工具")} — ${toolsLabel(draft.fields.tools)}` },
      { key: CONFIG_OPTION.extensions, label: `${t("Permissions: External Extensions", "权限：外部扩展")} — ${externalExtensionOptionLabel(evaluation, draft, layout.currentExtensions)}` },
      { key: CONFIG_OPTION.skills, label: `${t("Permissions: Skills", "权限：技能")} — ${permissionLabel(draft.fields.skills)}` },
      { key: CONFIG_OPTION.readOnlyPreset, label: t("Permissions: Read-only preset (read, grep; ext off)", "权限：只读预设（read、grep；关闭扩展）") },
      { key: CONFIG_OPTION.promptMode, label: `${t("Instructions: Prompt mode", "指令：提示词模式")} — ${draft.fields.promptMode}` },
      { key: CONFIG_OPTION.prompt, label: `${t("Instructions: System prompt", "指令：系统提示词")} — ${draft.fields.prompt.trim() ? t(`${draft.fields.prompt.length} ${chars}`, `${draft.fields.prompt.length} 个字符`) : empty}` },
      { key: CONFIG_OPTION.maxTurns, label: `${t("Instructions: Max turns", "指令：最大轮数")} — ${layout.runtime?.turns ?? (draft.fields.maxTurns === undefined ? inherit : String(draft.fields.maxTurns))}` },
      { key: CONFIG_OPTION.advanced, label: `${t("Advanced: Raw Markdown", "高级：原始 Markdown")} — ${draft.rawEdit ? (draft.rawEdit.valid ? valid : invalid) : notUsed}` },
      { key: CONFIG_OPTION.preview, label: `${previewLabel}${evaluation.canSave ? "" : t(" (blocked)", "（已阻止）")}` },
    ];
    if (draft.base && draft.target.path) {
      entries.push({ key: CONFIG_OPTION.toggle, label: enabled ? t("Disable this copy", "停用此副本") : t("Enable this copy", "启用此副本") });
      entries.push({ key: CONFIG_OPTION.deleteReset, label: label.deleteReset });
    }
    entries.push({ key: CONFIG_OPTION.back, label: label.back });
    return entries.map((entry) => ({ ...entry, label: fit(entry.label) }));
  }
  const entries: ConfigOptionEntry[] = [
    { key: CONFIG_OPTION.name, label: `${label.name}: ${draft.fields.name || required}` },
    { key: CONFIG_OPTION.description, label: `${label.description}: ${promptPreview(draft.fields.description)}` },
    { key: CONFIG_OPTION.displayName, label: `${label.displayName}: ${draft.fields.displayName ?? t("(inherit)", "（继承）")}` },
    { key: CONFIG_OPTION.model, label: `${label.model}: ${draft.fields.model ?? layout.runtime?.model ?? inheritParent}` },
    { key: CONFIG_OPTION.thinking, label: `${label.thinking}: ${draft.fields.thinking ?? inherit}` },
    { key: CONFIG_OPTION.tools, label: `${label.tools}: ${toolsLabel(draft.fields.tools)}` },
    { key: CONFIG_OPTION.extensions, label: `${label.extensions}: ${externalExtensionOptionLabel(evaluation, draft, layout.currentExtensions)}` },
    { key: CONFIG_OPTION.skills, label: `${label.skills}: ${permissionLabel(draft.fields.skills)}` },
    { key: CONFIG_OPTION.readOnlyPreset, label: label.readOnlyPreset },
    { key: CONFIG_OPTION.promptMode, label: `${label.promptMode}: ${draft.fields.promptMode}` },
    { key: CONFIG_OPTION.prompt, label: `${label.prompt}: ${draft.fields.prompt.trim() ? t(`${draft.fields.prompt.length} ${chars} — ${promptPreview(draft.fields.prompt, 30)}`, `${draft.fields.prompt.length} 个字符 — ${promptPreview(draft.fields.prompt, 30)}`) : empty}` },
    { key: CONFIG_OPTION.maxTurns, label: `${label.maxTurns}: ${layout.runtime?.turns ?? (draft.fields.maxTurns === undefined ? inherit : String(draft.fields.maxTurns))}` },
    { key: CONFIG_OPTION.advanced, label: `${label.advanced}: ${rawState}` },
    { key: CONFIG_OPTION.preview, label: previewLabel },
  ];
  if (draft.base && draft.target.path) {
    entries.push({ key: CONFIG_OPTION.toggle, label: `${label.toggle}: ${enabled ? t("Disable selected copy", "停用所选副本") : t("Enable selected copy", "启用所选副本")}` });
    entries.push({ key: CONFIG_OPTION.deleteReset, label: label.deleteReset });
  }
  entries.push({ key: CONFIG_OPTION.back, label: label.back });
  const maxWidth = layout.maxWidth ? Math.max(16, layout.maxWidth) : undefined;
  return maxWidth ? entries.map((entry) => ({ ...entry, label: fitPlainLine(entry.label, maxWidth) })) : entries;
}

export function buildConfigOptions(
  draft: RoleDraft,
  evaluation: ReturnType<typeof evaluateDraft>,
  enabled: boolean,
): string[] {
  return buildConfigOptionEntries(draft, evaluation, enabled).map((entry) => entry.label);
}

function notifyDiagnostics(
  ctx: ExtensionCommandContext,
  diagnostics: Array<{ message: string; field?: string; code?: string }>,
  fallback: string,
): void {
  const text = diagnostics.length
    ? diagnostics.map((d) => `${d.field ? `[${d.field}] ` : ""}${d.message}`).join("; ")
    : fallback;
  ctx.ui.notify(text, "warning");
}

async function editStringField(
  ctx: ExtensionCommandContext,
  draft: RoleDraft,
  field: DraftField,
  title: string,
  registry: ModelRegistry | undefined,
  initialValue: string,
  options: { editor?: boolean; emptyLabel?: string } = {},
): Promise<RoleDraft | undefined> {
  let prefill = initialValue;
  for (;;) {
    const value = options.editor
      ? await ctx.ui.editor(title, prefill)
      : await ctx.ui.input(title, prefill);
    if (value === undefined) return undefined;
    const result = setDraftField(draft, field, value, { registry });
    if (!result.accepted) {
      notifyDiagnostics(ctx, result.diagnostics, t("Invalid value; draft unchanged. Fix and try again or press Esc.", "值无效；草稿未更改。请修正后重试，或按 Esc。"));
      prefill = value;
      continue;
    }
    if (result.diagnostics.length > 0) {
      notifyDiagnostics(ctx, result.diagnostics, "");
    }
    return result.draft;
  }
}

async function editThinkingField(
  ctx: ExtensionCommandContext,
  draft: RoleDraft,
  runtime: RoleRuntime,
  registry?: ModelRegistry,
): Promise<RoleDraft | undefined> {
  const modelEval = evaluateModel(draft.fields.model, registry);
  for (;;) {
    const optionMap = new Map<string, string>();
    const titleMap = new Map<string, string>();
    const selectedLabel = t("inherit (parent reasoning)", "继承（父会话推理）");
    const inheritLabel = `${selectedLabel}${draft.fields.thinking === undefined ? " ✓" : ""}`;
    optionMap.set(inheritLabel, "inherit");
    const offeredLevels = modelEval.status === "available"
      ? THINKING_LEVELS.filter((level) => modelEval.supportedThinking.includes(level))
      : [...THINKING_LEVELS];
    for (const level of offeredLevels) {
      let status: string;
      if (modelEval.status === "available") {
        status = t("supported", "支持");
      } else if (modelEval.status === "inherit") {
        status = t("unverified without a fixed model (depends on inherited model at dispatch)", "未验证：未固定模型（取决于派发时继承的模型）");
      } else if (modelEval.status === "unverified") {
        status = t("unverified — model capability unavailable", "未验证 — 模型能力不可用");
      } else {
        status = t(`unverified — fixed model ${modelEval.status}`, `未验证 — 固定模型${modelEval.status === "unavailable" ? "不可用" : "无效"}`);
      }
      const baseLabel = level === "off" ? t("off (disable reasoning)", "off（关闭推理）") : level;
      const label = `${baseLabel} — ${status}${draft.fields.thinking === level ? " ✓" : ""}`;
      optionMap.set(label, level);
    }
    const conflictNote = modelEval.status === "available" &&
      draft.fields.thinking !== undefined &&
      !modelEval.supportedThinking.includes(draft.fields.thinking)
      ? t(`\nCurrent thinking "${draft.fields.thinking}" is not supported by this model and blocks saving; choose a supported level or inherit.`, `\n当前推理「${draft.fields.thinking}」不被此模型支持，会阻止保存；请选择受支持的级别或继承。`)
      : "";
    const supportedNote = modelEval.status === "available"
      ? t(`\nSupported by host: ${modelEval.supportedThinking.join(", ") || "none"}`, `\n宿主支持：${modelEval.supportedThinking.join(", ") || "无"}`)
      : "";
    const modelText = runtime.resolvedRef ?? runtime.model;
    const sourceNote = runtime.resolvedRef ? t(`\nModel source: ${runtime.modelSource}`, `\n模型来源：${runtime.modelSource}`) : "";
    const title = t(
      `Thinking level — model ${modelText} (${modelEval.status})${sourceNote}${supportedNote}${conflictNote}`,
      `推理级别 — 模型 ${modelText}（${modelEval.status}）${sourceNote}${supportedNote}${conflictNote}`,
    );
    const choices = [...optionMap.keys()];
    const choice = await ctx.ui.select(title, choices);
    if (!choice) return undefined;
    const level = optionMap.get(choice);
    if (!level) return undefined;
    const result = setDraftField(draft, "thinking", level, { registry });
    if (!result.accepted) {
      notifyDiagnostics(ctx, result.diagnostics, t("Thinking level is not valid for the selected model; draft unchanged.", "所选模型不支持此推理级别；草稿未更改。"));
      continue;
    }
    if (result.draft.capability?.needsUnverifiedConfirm) {
      ctx.ui.notify(
        t(
          `Thinking "${level === "inherit" ? "inherit" : level}" is unverified in this host context; saving will require explicit unverified confirmation.`,
          `推理「${level === "inherit" ? "继承" : level}」在当前宿主环境中未验证；保存时需要明确确认未验证。`,
        ),
        "warning",
      );
    }
    return result.draft;
  }
}

async function editModelField(
  ctx: ExtensionCommandContext,
  draft: RoleDraft,
  runtime: RoleRuntime,
  registry?: ModelRegistry,
): Promise<RoleDraft | undefined> {
  const catalog = buildModelPickerCatalog(registry);
  const currentModelRef = draft.fields.model;
  const currentModelEval = evaluateModel(currentModelRef, registry);
  const needsRepair = currentModelRef !== undefined &&
    (currentModelEval.status === "unavailable" || currentModelEval.status === "invalid");

  const notifyAfterChange = (next: RoleDraft, ref: string) => {
    const evalAfter = evaluateModelAndThinking(next.fields.model, next.fields.thinking, registry);
    if (evalAfter.thinking.status === "unsupported" || evalAfter.thinking.status === "invalid") {
      ctx.ui.notify(
        t(
          `Model set to ${ref}, but the existing thinking setting "${next.fields.thinking}" is ${evalAfter.thinking.status}: ${evalAfter.thinking.reason ?? ""}. Draft kept; update Thinking before saving.`,
          `模型已设为 ${ref}，但现有推理设置「${next.fields.thinking}」${evalAfter.thinking.status === "unsupported" ? "不受支持" : "无效"}：${evalAfter.thinking.reason ?? ""}。草稿已保留；保存前请更新推理设置。`,
        ),
        "warning",
      );
    } else if (evalAfter.thinking.status === "unverified") {
      ctx.ui.notify(
        t(
          `Model set to ${ref}; thinking "${next.fields.thinking}" is unverified in this host context.`,
          `模型已设为 ${ref}；推理「${next.fields.thinking}」在当前宿主环境中未验证。`,
        ),
        "warning",
      );
    } else if (evalAfter.model.status === "unverified") {
      ctx.ui.notify(
        t(
          `Model set to ${ref}; the host could not verify this model. Saving will require explicit unverified confirmation.`,
          `模型已设为 ${ref}；宿主无法验证此模型。保存时需要明确确认未验证。`,
        ),
        "warning",
      );
    }
  };

  const applyModelChoice = (ref: string): RoleDraft | undefined => {
    const result = setDraftField(draft, "model", ref, { registry });
    if (!result.accepted) {
      notifyDiagnostics(ctx, result.diagnostics, t("Model is not usable; choose another model or inherit.", "模型不可用；请选择其他模型或继承。"));
      return undefined;
    }
    notifyAfterChange(result.draft, ref);
    return result.draft;
  };

  const manualInput = async (title: string, prefill: string): Promise<{ action: "draft"; draft: RoleDraft } | { action: "back" }> => {
    for (;;) {
      const typed = await ctx.ui.input(title, prefill);
      if (typed === undefined) return { action: "back" };
      const trimmed = typed.trim();
      const res = setDraftField(draft, "model", trimmed === "" ? "inherit" : trimmed, { registry });
      if (!res.accepted) {
        notifyDiagnostics(ctx, res.diagnostics, t("Model reference is invalid or unavailable.", "模型引用无效或不可用。"));
        prefill = typed;
        continue;
      }
      notifyAfterChange(res.draft, trimmed === "" ? "inherit" : trimmed);
      return { action: "draft", draft: res.draft };
    }
  };

  for (;;) {
    const optionActions = new Map<string, { type: "inherit" } | { type: "repair" } | { type: "manual" } | { type: "provider"; provider: string }>();
    const providerOptions: string[] = [];
    const addOption = (label: string, action: { type: "inherit" } | { type: "repair" } | { type: "manual" } | { type: "provider"; provider: string }) => {
      if (optionActions.has(label)) return;
      optionActions.set(label, action);
      providerOptions.push(label);
    };
    addOption(runtime.inheritChoice, { type: "inherit" });
    if (needsRepair) {
      addOption(
        t(
          `Repair current unavailable model: ${currentModelRef} (${currentModelEval.status})`,
          `修复当前不可用模型：${currentModelRef}（${currentModelEval.status === "unavailable" ? "不可用" : "无效"}）`,
        ),
        { type: "repair" },
      );
    }
    for (const group of catalog.groups) {
      addOption(group.provider, { type: "provider", provider: group.provider });
    }
    addOption(t("Type provider/model manually…", "手动输入 provider/model…"), { type: "manual" });
    const catalogNote = !catalog.ok
      ? t(`\n${catalog.error ?? "Available model catalog unavailable"} (fixed models can only be saved as unverified with explicit confirmation)`, `\n${catalog.error ?? "可用模型目录不可用"}（固定模型只能作为未验证项并明确确认后保存）`)
      : catalog.total === 0
        ? t("\nNo available models are exposed by the host right now.", "\n宿主当前未提供可用模型。")
        : t(`\n${catalog.total} available model${catalog.total === 1 ? "" : "s"} from host getAvailable()`, `\n宿主 getAvailable() 提供 ${catalog.total} 个可用模型`);
    const title = t(
      `Model provider — choose an available provider, inherit, repair a stale reference, or type an exact provider/modelId${catalogNote}`,
      `模型提供方 — 选择可用提供方、继承、修复失效引用，或输入精确的 provider/modelId${catalogNote}`,
    );
    const providerChoice = await ctx.ui.select(title, providerOptions);
    if (!providerChoice) return undefined;
    const action = optionActions.get(providerChoice);
    if (!action) return undefined;
    if (action.type === "inherit") {
      const result = setDraftField(draft, "model", "inherit", { registry });
      if (result.accepted) {
        ctx.ui.notify(t(`Role pin cleared: ${runtime.inheritChoice}`, `已清除角色固定模型：${runtime.inheritChoice}`), "info");
        return result.draft;
      }
      notifyDiagnostics(ctx, result.diagnostics, t("Could not clear model; draft unchanged.", "无法清除模型；草稿未更改。"));
      continue;
    }
    if (action.type === "manual") {
      const typed = await manualInput(
        t("Model reference (exact provider/modelId; empty or inherit = inherit)", "模型引用（精确的 provider/modelId；留空或 inherit = 继承）"),
        currentModelRef ?? "",
      );
      if (typed.action === "draft") return typed.draft;
      continue;
    }
    if (action.type === "repair") {
      const typed = await manualInput(
        t(
          `Repair model reference — current ${currentModelRef} is ${currentModelEval.status}. Enter an exact available provider/modelId, inherit, or Esc to keep the draft unchanged`,
          `修复模型引用 — 当前 ${currentModelRef} ${currentModelEval.status === "unavailable" ? "不可用" : "无效"}。请输入精确可用的 provider/modelId、inherit，或按 Esc 保持草稿不变`,
        ),
        currentModelRef ?? "",
      );
      if (typed.action === "draft") return typed.draft;
      continue;
    }
    const provider = action.provider;
    const group = catalog.groups.find((entry) => entry.provider === provider);
    const entries: ModelPickerEntry[] = group?.entries ?? [];
    const modelActions = new Map<string, { type: "entry"; entry: ModelPickerEntry } | { type: "manual" } | { type: "back" }>();
    const modelOptions: string[] = [];
    for (const entry of entries) {
      const label = t(`${entry.ref} — available · ${entry.summary}`, `${entry.ref} — 可用 · ${entry.summary}`);
      modelActions.set(label, { type: "entry", entry });
      modelOptions.push(label);
    }
    if (!entries.length) {
      const label = t("(no available models for this provider)", "（此提供方没有可用模型）");
      modelActions.set(label, { type: "back" });
      modelOptions.unshift(label);
    }
    const manualLabel = t("Type model id manually…", "手动输入模型 ID…");
    modelActions.set(manualLabel, { type: "manual" });
    modelOptions.push(manualLabel);
    const modelTitle = t(
      `Model — provider ${provider} (host available models only${catalog.ok ? "" : "; catalog unavailable"})`,
      `模型 — 提供方 ${provider}（仅宿主可用模型${catalog.ok ? "" : "；目录不可用"}）`,
    );
    const modelChoice = await ctx.ui.select(modelTitle, modelOptions);
    if (!modelChoice) continue; // back to provider selector (previous level)
    const chosen = modelActions.get(modelChoice);
    if (!chosen) continue;
    if (chosen.type === "back") continue;
    if (chosen.type === "manual") {
      const typed = await manualInput(
        t(
          `Model reference for provider ${provider} (exact provider/modelId; may contain slashes; empty = inherit)`,
          `提供方 ${provider} 的模型引用（精确的 provider/modelId；可包含斜杠；留空 = 继承）`,
        ),
        currentModelRef ?? "",
      );
      if (typed.action === "draft") return typed.draft;
      continue;
    }
    const applied = applyModelChoice(chosen.entry.ref);
    if (applied) return applied;
    // Stay on the model list for this provider after an invalid/unavailable selection.
  }
}

async function editPermissionField(
  ctx: ExtensionCommandContext,
  draft: RoleDraft,
  field: "extensions" | "skills",
  registry?: ModelRegistry,
  evaluationEnv?: RoleEnvironment,
): Promise<RoleDraft | undefined> {
  const env = evaluationEnv ?? draft.env;
  const evaluation = evaluateDraft(draft, registry, env);
  const permissions = evaluation.permissions;
  for (;;) {
    const permission = field === "extensions"
      ? await runExternalExtensionsPicker(ctx, {
          initial: draft.fields.extensions,
          evaluate: (candidate) => evaluateExternalExtensions({
            roleName: draft.fields.name,
            saved: permissionToSaved(candidate),
            legacy: Boolean(draft.base && /\binherit_extensions\s*:/.test(draft.base.raw) && !/^extensions\s*:/m.test(draft.base.raw)),
            readOnlyPreset: isReadOnlyRoleName(draft.fields.name),
            env,
            authorizedTools: permissions?.effectiveTools ?? [],
          }),
        })
      : await runPermissionPicker(ctx, {
          field: "skills",
          initial: draft.fields.skills,
          discovered: permissions?.discoveredSkills ?? [],
          notFound: permissions?.configuredSkillsNotFound ?? [],
          ...(permissions?.skillsStatus === "unverified" && permissions.skillsNote
            ? { unavailableNote: permissions.skillsNote }
            : {}),
          title: t("Permissions · Skills — inherit, disabled (false), or explicit names", "权限 · 技能 — 继承、禁用（false）或明确名称"),
        });
    if (permission === undefined) return undefined;
    const result = setDraftField(draft, field, permission, { registry });
    if (!result.accepted) {
      notifyDiagnostics(ctx, result.diagnostics, t(`Invalid ${field} selection; draft unchanged.`, `${field === "skills" ? "技能" : "外部扩展"}选择无效；草稿未更改。`));
      continue;
    }
    return result.draft;
  }
}

async function editToolsField(
  ctx: ExtensionCommandContext,
  draft: RoleDraft,
  registry?: ModelRegistry,
): Promise<RoleDraft | undefined> {
  for (;;) {
    const next = await runToolsPicker(ctx, draft.fields.tools, {
      title: t("Permissions · Tools", "权限 · 工具"),
      status: t("Default = all built-in tools subject to runtime restrictions; none = no built-in tools; * = wildcard. Selecting a tool toggles an explicit list.", "默认 = 所有受运行时限制的内置工具；无 = 不使用内置工具；* = 通配符。选择工具会切换为明确列表。"),
    });
    if (next === undefined) return undefined;
    const result = setDraftField(draft, "tools", next, { registry });
    if (!result.accepted) {
      notifyDiagnostics(ctx, result.diagnostics, t("Invalid tools selection; draft unchanged.", "工具选择无效；草稿未更改。"));
      continue;
    }
    return result.draft;
  }
}

async function editAdvancedMarkdown(
  ctx: ExtensionCommandContext,
  draft: RoleDraft,
  registry?: ModelRegistry,
): Promise<RoleDraft | undefined> {
  let current = draft;
  for (;;) {
    const raw = current.rawEdit?.text
      ?? current.base?.raw
      ?? (() => { try { return renderDraftCandidate(current).content; } catch { return ""; } })();
    const actions = new Map<string, "edit" | "discard" | "back">();
    const editLabel = current.rawEdit && !current.rawEdit.valid
      ? t("Edit raw Markdown (repair invalid text)", "编辑原始 Markdown（修复无效文本）")
      : t("Edit raw Markdown", "编辑原始 Markdown");
    actions.set(editLabel, "edit");
    if (current.rawEdit) {
      actions.set(t("Discard raw Markdown edit (return to structured candidate)", "放弃原始 Markdown 编辑（返回结构化候选项）"), "discard");
    }
    actions.set(t("Back to configuration", "返回配置"), "back");
    const options = [...actions.keys()];
    const choice = await ctx.ui.select(
      current.rawEdit && !current.rawEdit.valid
        ? t(`Advanced · Raw Markdown — INVALID retained text (${current.rawEdit.errors.join("; ")}). Structured fields cannot overwrite it.`, `高级 · 原始 Markdown — 无效文本已保留（${current.rawEdit.errors.join("; ")}）。结构化字段不能覆盖它。`)
        : t("Advanced · Raw Markdown — one shared in-memory draft", "高级 · 原始 Markdown — 共享的内存草稿"),
      options,
    );
    if (!choice) return current;
    const action = actions.get(choice);
    if (!action || action === "back") return current;
    if (action === "discard") {
      return discardDraftRawEdit(current);
    }
    const edited = await ctx.ui.editor(
      t("Advanced Markdown — edits apply to the same draft; invalid text is retained for repair and blocks saving/structured edits", "高级 Markdown — 编辑会作用于同一草稿；无效文本会保留以便修复，并阻止保存和结构化编辑"),
      raw,
    );
    if (edited === undefined) continue;
    const result = setDraftRawEdit(current, edited, { registry });
    current = result.draft;
    if (!result.accepted) {
      ctx.ui.notify(
        t(
          `Invalid Markdown retained for repair: ${result.diagnostics.map((d) => d.message).join("; ")}. Structured fields are blocked until fixed or discarded; no disk write.`,
          `无效 Markdown 已保留以便修复：${result.diagnostics.map((d) => d.message).join("; ")}。修复或放弃前结构化字段被阻止；不会写入磁盘。`,
        ),
        "warning",
      );
    } else {
      ctx.ui.notify(t("Advanced Markdown accepted into the same draft; structured fields updated from it.", "高级 Markdown 已接受进同一草稿；结构化字段已据此更新。"), "info");
    }
    return current;
  }
}

export interface PreviewStep {
  status: "continue";
  draft: RoleDraft;
  autoPreview: boolean;
  exit?: RoleConfigExit;
}

async function draftFromReceipt(
  receipt: RoleSaveReceipt,
  env: RoleEnvironment,
  registry?: ModelRegistry,
): Promise<RoleDraft | undefined> {
  if (receipt.scope === "builtin" || !receipt.path || receipt.file.status === "deleted" || receipt.file.status === "failed" || receipt.file.status === "conflict") {
    return undefined;
  }
  const target = resolveRoleTarget(env, receipt.roleName, receipt.scope, { path: receipt.path });
  if (!target.exists || target.issue) return undefined;
  try {
    const disk = await readRoleFile(env, target);
    const doc = parseRoleDocument(disk.raw);
    if (!doc.valid) return undefined;
    const freshTarget: RoleTarget = { ...target, version: disk.version };
    return createEditRoleDraft(env, freshTarget, doc, { operation: "edit" });
  } catch {
    return undefined;
  }
}

export type ReceiptMenuResult =
  | { action: "back"; receipt: RoleSaveReceipt }
  | { action: "edit"; receipt: RoleSaveReceipt }
  | { action: "view"; receipt: RoleSaveReceipt; target: RoleTarget };

export async function showReceiptMenu(
  ctx: ExtensionCommandContext,
  initial: RoleSaveReceipt,
  resolveEnv: () => RoleEnvironment,
  registry?: ModelRegistry,
): Promise<ReceiptMenuResult> {
  let receipt = initial;
  for (;;) {
    const actions = new Map<string, "retry" | "view" | "edit" | "back">();
    const options: string[] = [];
    const add = (label: string, action: "retry" | "view" | "edit" | "back") => {
      if (actions.has(label)) return;
      actions.set(label, action);
      options.push(label);
    };
    if (receipt.reload.status === "failed") {
      add(t("Retry reload only (no file write)", "仅重试重新加载（不写文件）"), "retry");
    }
    if (receipt.effective.source === "project" || receipt.effective.source === "global" || receipt.effective.source === "builtin") {
      add(t(`View effective copy (${receipt.effective.label})`, `查看生效副本（${receipt.effective.label}）`), "view");
    }
    if (
      receipt.scope !== "builtin" &&
      receipt.path &&
      (receipt.file.status === "saved" || receipt.file.status === "noop")
    ) {
      add(t("Continue editing saved role", "继续编辑已保存的角色"), "edit");
    }
    add(t("Back to Role Pool", "返回角色池"), "back");
    const choice = await ctx.ui.select(formatRoleReceipt(receipt), options);
    if (!choice) return { action: "back", receipt };
    const action = actions.get(choice);
    if (!action || action === "back") return { action: "back", receipt };
    if (action === "retry") {
      receipt = await retryRoleReload(receipt, resolveEnv(), registry);
      continue;
    }
    if (action === "edit") return { action: "edit", receipt };
    if (action === "view") {
      const env = resolveEnv();
      let target: RoleTarget | undefined;
      if (receipt.effective.source === "builtin") {
        target = resolveRoleTarget(env, receipt.roleName, "builtin");
      } else if (receipt.effective.source === "project" || receipt.effective.source === "global") {
        target = resolveRoleTarget(env, receipt.roleName, receipt.effective.source, {
          ...(receipt.effective.path ? { path: receipt.effective.path } : {}),
        });
      }
      if (target) return { action: "view", receipt, target };
      ctx.ui.notify(t("No effective role copy is currently available to open.", "当前没有可打开的生效角色副本。"), "info");
    }
  }
}

function isConflictError(error: Error, conflict?: { code: string }): boolean {
  const code = conflict?.code ?? (error instanceof RoleStoreError ? error.code : undefined);
  return code === "version-conflict" || code === "exists";
}

export async function runRoleConfigurator(
  ctx: ExtensionCommandContext,
  initialDraft: RoleDraft,
  registry?: ModelRegistry,
  options: RoleConfigOptions = {},
): Promise<RoleConfigExit> {
  const resolveEnv = () => resolveEnvFromCtx(ctx, options.resolveEnv);
  let draft = initialDraft;
  let autoPreview = false;
  if (isExplicitNonTui(ctx)) {
    try {
      ctx.ui.notify(
        t(
          "The current RPC/non-terminal host can use standard select, input, editor, external-extension, preview and save-confirmation dialogs. Tools/Skills custom multi-select and conflict diff recovery still need the native TUI. The draft stays in memory until you explicitly confirm save.",
          "当前 RPC/非终端宿主可使用标准选择、输入、编辑、外部扩展、预览与保存确认对话框；工具/Skills 自定义多选和冲突差异恢复仍需原生 TUI。草稿在明确确认保存前保留在内存中。",
        ),
        "warning",
      );
    } catch {
      /* optional feedback */
    }
  }

  const handleSuccessfulReceipt = async (
    receipt: RoleSaveReceipt,
  ): Promise<{ exit?: RoleConfigExit; draft?: RoleDraft }> => {
    const result = await showReceiptMenu(ctx, receipt, resolveEnv, registry);
    if (result.action === "view") return { exit: { action: "open-effective", target: result.target } };
    if (result.action === "edit") {
      const fresh = await draftFromReceipt(result.receipt, resolveEnv(), registry);
      if (fresh) return { draft: fresh };
      return { exit: { action: "back" } };
    }
    return { exit: { action: "back" } };
  };

  const submitCurrentDraft = async (): Promise<PreviewStep> => {
    const result = await previewAndSubmitDraft({
      ctx,
      draft,
      modelRegistry: registry,
      currentEnv: resolveEnv,
    });
    draft = result.draft;
    const outcome = result.outcome;
    if (!outcome) return { status: "continue", draft, autoPreview: false };
    if (outcome.ok) {
      const handled = await handleSuccessfulReceipt(outcome.receipt);
      if (handled.exit) return { status: "continue", draft, autoPreview: false, exit: handled.exit };
      return { status: "continue", draft: handled.draft ?? draft, autoPreview: false };
    }
    const err = outcome.error;
    if (isConflictError(err, outcome.conflict)) {
      const recovered = await showConflictRecovery({
        ctx,
        draft,
        error: err,
        ...(outcome.conflict ? { conflict: outcome.conflict } : {}),
        modelRegistry: registry,
      });
      if (recovered.action === "discard") {
        return { status: "continue", draft: recovered.draft, autoPreview: false, exit: { action: "discard" } };
      }
      if (recovered.action === "open-existing") {
        return {
          status: "continue",
          draft,
          autoPreview: false,
          exit: { action: "open-effective", target: recovered.target },
        };
      }
      if (recovered.action === "reloaded" || recovered.action === "merged") {
        return { status: "continue", draft: recovered.draft, autoPreview: true };
      }
      return { status: "continue", draft: recovered.draft, autoPreview: false };
    }
    ctx.ui.notify(t(`Save blocked — no file written. ${err.message}`, `保存被阻止 — 未写文件。${err.message}`), "warning");
    if (err instanceof RolePreviewStaleError || (err instanceof RoleStoreError && ["trust-changed", "cwd-changed", "agent-dir-changed", "untrusted-project", "path-redirected", "symlink", "not-regular"].includes(err.code))) {
      const confirmActions = new Map<string, "keep" | "discard">();
      const keepLabel = t("Return to configuration (draft kept)", "返回配置（保留草稿）");
      const discardLabel = t("Discard draft and reload", "放弃草稿并重新加载");
      confirmActions.set(keepLabel, "keep");
      confirmActions.set(discardLabel, "discard");
      const choice = await ctx.ui.select(
        t("Confirmation invalid — draft retained in memory; re-confirm in the current host context or discard.", "确认已失效 — 草稿保留在内存中；请在当前宿主环境中重新确认，或放弃。"),
        [keepLabel, discardLabel],
      );
      if (choice && confirmActions.get(choice) === "discard") return { status: "continue", draft, autoPreview: false, exit: { action: "discard" } };
    }
    return { status: "continue", draft, autoPreview: false };
  };

  const reloadFromDisk = async (): Promise<{ draft?: RoleDraft; error?: string }> => {
    const env = resolveEnv();
    if (draft.target.scope === "builtin" || !draft.target.path) return { error: t("Built-in target has no file to reload.", "内置目标没有可重新加载的文件。") };
    const target = resolveRoleTarget(env, draft.target.roleName, draft.target.scope, { path: draft.target.path });
    if (target.issue) return { error: target.issue };
    if (!target.exists) return { error: t("Role file no longer exists on disk.", "磁盘上的角色文件已不存在。") };
    try {
      const disk = await readRoleFile(env, target);
      const doc = parseRoleDocument(disk.raw);
      if (!doc.valid) return { error: t(`Role file is invalid: ${doc.diagnostics.map((d) => d.message).join("; ")}`, `角色文件无效：${doc.diagnostics.map((d) => d.message).join("; ")}`) };
      return {
        draft: createEditRoleDraft(env, { ...target, version: disk.version }, doc, { operation: "edit" }),
      };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  };

  const handleFileOutcome = async (
    outcome: SubmitDraftOutcome | undefined,
    operationLabel: string,
  ): Promise<PreviewStep> => {
    if (!outcome) return { status: "continue", draft, autoPreview: false };
    if (outcome.ok) {
      const handled = await handleSuccessfulReceipt(outcome.receipt);
      if (handled.exit) return { status: "continue", draft, autoPreview: false, exit: handled.exit };
      return { status: "continue", draft: handled.draft ?? draft, autoPreview: false };
    }
    ctx.ui.notify(t(`${operationLabel} rejected — no file written: ${outcome.error.message}`, `${operationLabel}被拒绝 — 未写文件：${outcome.error.message}`), "warning");
    if (isConflictError(outcome.error, outcome.conflict)) {
      const actions = new Map<string, "reload" | "back">();
      const reloadLabel = t("Reload latest copy and continue (no write)", "重新加载最新副本并继续（不写入）");
      const backLabel = t("Back to Role Pool (refresh)", "返回角色池（刷新）");
      actions.set(reloadLabel, "reload");
      actions.set(backLabel, "back");
      const choice = await ctx.ui.select(
        t(
          `${operationLabel} conflict — latest file differs from the preview baseline. No write was performed.`,
          `${operationLabel}冲突 — 最新文件与预览基线不同。未执行写入。`,
        ),
        [reloadLabel, backLabel],
      );
      if (choice && actions.get(choice) === "reload") {
        const fresh = await reloadFromDisk();
        if (fresh.draft) return { status: "continue", draft: fresh.draft, autoPreview: false };
        if (fresh.error) ctx.ui.notify(t(`Reload failed: ${fresh.error}`, `重新加载失败：${fresh.error}`), "warning");
      }
      return { status: "continue", draft, autoPreview: false, exit: { action: "back" } };
    }
    if (outcome.error instanceof RolePreviewStaleError || (outcome.error instanceof RoleStoreError && ["trust-changed", "cwd-changed", "agent-dir-changed", "untrusted-project", "path-redirected", "symlink", "not-regular"].includes(outcome.error.code))) {
      const actions = new Map<string, "reload" | "back">();
      const reloadLabel = t("Reload latest copy and continue (no write)", "重新加载最新副本并继续（不写入）");
      const backLabel = t("Back to Role Pool (refresh)", "返回角色池（刷新）");
      actions.set(reloadLabel, "reload");
      actions.set(backLabel, "back");
      const choice = await ctx.ui.select(
        t("Host context or target identity changed — previous confirmation is invalid, no file was written.", "宿主环境或目标标识已改变 — 之前的确认已失效，未写入文件。"),
        [reloadLabel, backLabel],
      );
      if (choice && actions.get(choice) === "reload") {
        const fresh = await reloadFromDisk();
        if (fresh.draft) return { status: "continue", draft: fresh.draft, autoPreview: false };
      }
      return { status: "continue", draft, autoPreview: false, exit: { action: "back" } };
    }
    return { status: "continue", draft, autoPreview: false };
  };

  for (;;) {
    if (autoPreview) {
      autoPreview = false;
      const step = await submitCurrentDraft();
      if (step.exit) return step.exit;
      draft = step.draft;
      if (step.autoPreview) autoPreview = true;
      continue;
    }

    const evaluationEnv = resolveEnv();
    const evaluation = evaluateDraft(draft, registry, evaluationEnv);
    const targets = listRoleTargets(evaluationEnv);
    const views = await buildRoleEffectiveViews(evaluationEnv, registry, targets);
    const selectedView = views.find((v) => v.target.key === draft.target.key);
    const activeView = views.find(
      (v) => v.active && v.target.roleName.toLowerCase() === draft.fields.name.toLowerCase(),
    );
    const dimensions = getTerminalDimensions();
    const compactLayout = isNarrowTerminal(dimensions) || isShortTerminal(dimensions);
    const compactHeader = compactLayout || isShortHeaderTerminal(dimensions);
    const runtime = roleRuntime(ctx, evaluationEnv, registry, draft.fields, displayRoleScope(draft.scope));
    const header = configHeaderLines(draft, evaluation, selectedView, activeView, compactHeader, dimensions, runtime);
    if (draft.fields.model && !isShortHeaderTerminal(dimensions)) {
      header.push(t(`Draft model source: role pin (${displayRoleScope(draft.scope)})`, `草稿模型来源：角色固定（${displayRoleScope(draft.scope)}）`));
    }
    const staleContext = contextChanged(draft.env, evaluationEnv);
    if (staleContext) header.push(t(`Host context changed: ${staleContext} Saving requires re-validation in the current context.`, `宿主环境已改变：${staleContext} 保存需要在当前环境中重新验证。`));
    const isEnabled = selectedView?.enabled ?? true;
    const optionEntries = buildConfigOptionEntries(draft, evaluation, isEnabled, {
      runtime,
      compact: compactLayout,
      ...(typeof dimensions.columns === "number" ? { maxWidth: Math.max(16, dimensions.columns - 6) } : {}),
      ...(selectedView ? { currentExtensions: selectedView.permissions.externalExtensions } : {}),
    });
    const configOptions = optionEntries.map((entry) => entry.label);
    const selectedLabel = await ctx.ui.select(header.join("\n"), configOptions);
    if (!selectedLabel) {
      // Esc from the main configuration page follows the Back dirty/discard protocol.
      if (draftIsDirty(draft)) {
        const dirtyActions = new Map<string, "keep" | "save" | "discard">();
        const keepLabel = t("Continue editing (draft preserved)", "继续编辑（保留草稿）");
        const saveLabel = t("Preview and save changes", "预览并保存更改");
        const discardLabel = t("Discard changes (zero writes, reload later)", "放弃更改（不写入，稍后重新加载）");
        dirtyActions.set(keepLabel, "keep");
        dirtyActions.set(saveLabel, "save");
        dirtyActions.set(discardLabel, "discard");
        const dirtyChoice = await ctx.ui.select(
          t("Unsaved changes — default is to keep editing your draft (no file written).", "有未保存的更改 — 默认保留草稿继续编辑（不写文件）。"),
          [keepLabel, saveLabel, discardLabel],
        );
        const dirtyAction = dirtyChoice ? dirtyActions.get(dirtyChoice) : "keep";
        if (dirtyAction === "save") {
          const step = await submitCurrentDraft();
          if (step.exit) return step.exit;
          draft = step.draft;
          autoPreview = step.autoPreview;
          continue;
        }
        if (dirtyAction === "discard") {
          return { action: "discard" };
        }
        continue;
      }
      return { action: "back" };
    }
    const choice = optionEntries.find((entry) => entry.label === selectedLabel)?.key ?? selectedLabel;

    if (choice === CONFIG_OPTION.name) {
      if (draft.operation !== "create") {
        ctx.ui.notify(t("Existing role names cannot be changed.", "现有角色名称不可更改。"), "info");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "name",
        t("Role name (new file name; ASCII portable, ≤100, no / \\ .. or trailing dot/space, not Windows-reserved)", "角色名称（新文件名；ASCII 可移植，≤100，不含 / \\ .. 或末尾点/空格，非 Windows 保留名）"),
        registry,
        draft.fields.name,
      );
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.description) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "description",
        t("Description (required; colons, #, quotes, Chinese are safe and preserved)", "描述（必填；冒号、#、引号、中文均可安全保留）"),
        registry,
        draft.fields.description,
      );
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.displayName) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "displayName",
        t("Display name (optional; empty omits/clears display_name)", "显示名称（可选；留空会省略/清除 display_name）"),
        registry,
        draft.fields.displayName ?? "",
      );
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.model) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const next = await editModelField(ctx, draft, runtime, registry);
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.thinking) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const next = await editThinkingField(ctx, draft, runtime, registry);
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.tools) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const next = await editToolsField(ctx, draft, registry);
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.extensions) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const next = await editPermissionField(ctx, draft, "extensions", registry, evaluationEnv);
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.skills) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const next = await editPermissionField(ctx, draft, "skills", registry, evaluationEnv);
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.readOnlyPreset) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const toolsResult = setDraftField(
        draft,
        "tools",
        { mode: "selected", names: [...READ_ONLY_TOOLS] } satisfies DraftTools,
        { registry },
      );
      if (!toolsResult.accepted) {
        notifyDiagnostics(ctx, toolsResult.diagnostics, t("Read-only preset tools rejected.", "只读预设工具被拒绝。"));
        continue;
      }
      const extResult = setDraftField(
        toolsResult.draft,
        "extensions",
        { mode: "disabled", names: [] } satisfies DraftPermission,
        { registry },
      );
      if (!extResult.accepted) {
        notifyDiagnostics(ctx, extResult.diagnostics, t("Read-only preset extensions could not be disabled.", "无法禁用只读预设的扩展。"));
        continue;
      }
      draft = extResult.draft;
      ctx.ui.notify(
        t(
          `Applied read-only preset: tools ${READ_ONLY_TOOLS.join(", ")} and extensions: false. Effective tools remain ${draft.permissions?.effectiveTools.join(", ") || READ_ONLY_TOOLS.join(", ")} (actual runtime read-only checks apply).`,
          `已应用只读预设：工具 ${READ_ONLY_TOOLS.join(", ")}，扩展：false。生效工具仍为 ${draft.permissions?.effectiveTools.join(", ") || READ_ONLY_TOOLS.join(", ")}（运行时仍会执行只读检查）。`,
        ),
        "info",
      );
      continue;
    }
    if (choice === CONFIG_OPTION.promptMode) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const modeLabels = new Map<string, "replace" | "append">();
      const replaceLabel = `${t("replace (default)", "replace（默认）")}${draft.fields.promptMode === "replace" ? " ✓" : ""}`;
      const appendLabel = `${t("append", "append")}${draft.fields.promptMode === "append" ? " ✓" : ""}`;
      modeLabels.set(replaceLabel, "replace");
      modeLabels.set(appendLabel, "append");
      const picked = await ctx.ui.select(
        t("Prompt mode — replace replaces the inherited prompt; append adds to it", "提示词模式 — replace 替换继承的提示词；append 追加到其后"),
        [replaceLabel, appendLabel],
      );
      if (!picked) continue;
      const mode = modeLabels.get(picked);
      if (!mode) continue;
      const result = setDraftField(draft, "promptMode", mode, { registry });
      if (!result.accepted) {
        notifyDiagnostics(ctx, result.diagnostics, t("Prompt mode rejected.", "提示词模式被拒绝。"));
        continue;
      }
      draft = result.draft;
      continue;
    }
    if (choice === CONFIG_OPTION.prompt) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "prompt",
        t(`System prompt — ${draft.fields.name || "new role"} (body bytes preserved as edited in this draft)`, `系统提示词 — ${draft.fields.name || "新角色"}（此草稿中编辑的正文字节会被保留）`),
        registry,
        draft.fields.prompt,
        { editor: true },
      );
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.maxTurns) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify(t("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "高级 Markdown 有错误；结构化编辑前请打开“高级”修复或放弃。"), "warning");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "maxTurns",
        t(`Max turns: ${runtime.turns}. Empty/inherit uses configured defaults (normally 30 + 5 grace). 0 = unlimited in settings only; Agent max_turns must be positive. Token, time and session limits still apply.`, `最大轮数：${runtime.turns}。留空/inherit 使用配置默认值（通常 30 轮 + 5 轮宽限）。配置 0 表示不限轮数；Agent 的 max_turns 只接收正数。仍受令牌、时长和会话上限约束。`),
        registry,
        draft.fields.maxTurns === undefined ? "" : String(draft.fields.maxTurns),
      );
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.advanced) {
      const next = await editAdvancedMarkdown(ctx, draft, registry);
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.preview) {
      const step = await submitCurrentDraft();
      if (step.exit) return step.exit;
      draft = step.draft;
      autoPreview = step.autoPreview;
      continue;
    }
    if (choice === CONFIG_OPTION.toggle) {
      if (draftIsDirty(draft)) {
        ctx.ui.notify(t("Draft has unsaved changes; preview & save or discard them before changing the file's enabled state.", "草稿有未保存的更改；更改文件启用状态前请先预览并保存或放弃。"), "warning");
        continue;
      }
      const env = resolveEnv();
      const target = resolveRoleTarget(env, draft.target.roleName, draft.target.scope, {
        ...(draft.target.path ? { path: draft.target.path } : {}),
      });
      if (target.scope === "builtin" || !target.path) {
        ctx.ui.notify(t("Built-in definitions are managed through the built-in entry; no file was written.", "内置定义通过内置条目管理；未写入文件。"), "info");
        continue;
      }
      const prepared = await prepareEnableDisablePlan({
        env,
        target,
        enabled: !isEnabled,
        modelRegistry: registry,
      });
      if (prepared.error) {
        ctx.ui.notify(prepared.error, "warning");
        continue;
      }
      if (prepared.noop || !prepared.plan) {
        ctx.ui.notify(t(`Role is already ${isEnabled ? "disabled" : "enabled"}; no write needed.`, `角色已处于${isEnabled ? "停用" : "启用"}状态；无需写入。`), "info");
        continue;
      }
      const outcome = await previewAndSubmitFilePlan({
        ctx,
        plan: prepared.plan,
        modelRegistry: registry,
        currentEnv: resolveEnv,
      });
      const step = await handleFileOutcome(outcome, isEnabled ? t("Disable", "停用") : t("Enable", "启用"));
      if (step.exit) return step.exit;
      draft = step.draft;
      continue;
    }
    if (choice === CONFIG_OPTION.deleteReset) {
      if (draftIsDirty(draft)) {
        ctx.ui.notify(t("Draft has unsaved changes; preview & save or discard them before delete/reset.", "草稿有未保存的更改；删除或重置前请先预览并保存或放弃。"), "warning");
        continue;
      }
      const env = resolveEnv();
      const target = resolveRoleTarget(env, draft.target.roleName, draft.target.scope, {
        ...(draft.target.path ? { path: draft.target.path } : {}),
      });
      const deleteActions = new Map<string, "reset" | "delete" | "cancel">();
      const options: string[] = [];
      if (target.hasBuiltin) {
        const resetLabel = t("Reset override (delete only this selected copy; report actual effective source)", "重置覆盖（仅删除所选副本；报告实际生效来源）");
        deleteActions.set(resetLabel, "reset");
        options.push(resetLabel);
      }
      const deleteLabel = t("Delete selected copy (protected version check)", "删除所选副本（带版本保护检查）");
      const cancelLabel = t("Cancel", "取消");
      deleteActions.set(deleteLabel, "delete");
      deleteActions.set(cancelLabel, "cancel");
      options.push(deleteLabel, cancelLabel);
      const sub = await ctx.ui.select(
        t(`Delete / Reset — ${draft.target.roleName} (${displayRoleScope(draft.target.scope)} copy)`, `删除 / 重置 — ${draft.target.roleName}（${displayRoleScope(draft.target.scope)}副本）`),
        options,
      );
      if (!sub) continue;
      const operation = deleteActions.get(sub);
      if (!operation || operation === "cancel") continue;
      const prepared = await prepareDeleteResetPlan({ env, target, operation, modelRegistry: registry });
      if (prepared.error || !prepared.plan) {
        ctx.ui.notify(prepared.error ?? t("Unable to prepare delete plan.", "无法准备删除方案。"), "warning");
        continue;
      }
      const outcome = await previewAndSubmitFilePlan({
        ctx,
        plan: prepared.plan,
        modelRegistry: registry,
        currentEnv: resolveEnv,
      });
      const step = await handleFileOutcome(outcome, operation === "reset" ? t("Reset", "重置") : t("Delete", "删除"));
      if (step.exit) return step.exit;
      draft = step.draft;
      continue;
    }
    if (choice === CONFIG_OPTION.back) {
      if (draftIsDirty(draft)) {
        const dirtyActions = new Map<string, "keep" | "save" | "discard">();
        const keepLabel = t("Continue editing (draft preserved)", "继续编辑（保留草稿）");
        const saveLabel = t("Preview and save changes", "预览并保存更改");
        const discardLabel = t("Discard changes (zero writes, reload later)", "放弃更改（不写入，稍后重新加载）");
        dirtyActions.set(keepLabel, "keep");
        dirtyActions.set(saveLabel, "save");
        dirtyActions.set(discardLabel, "discard");
        const dirtyChoice = await ctx.ui.select(
          t("Unsaved changes — default is to keep editing your draft (zero writes).", "有未保存的更改 — 默认保留草稿继续编辑（不写入）。"),
          [keepLabel, saveLabel, discardLabel],
        );
        const dirtyAction = dirtyChoice ? dirtyActions.get(dirtyChoice) : "keep";
        if (dirtyAction === "save") {
          const step = await submitCurrentDraft();
          if (step.exit) return step.exit;
          draft = step.draft;
          autoPreview = step.autoPreview;
          continue;
        }
        if (dirtyAction === "discard") {
          return { action: "discard" };
        }
        continue;
      }
      return { action: "back" };
    }
  }
}

// ---------------------------------------------------------------------------
// Unified Role Pool and target sessions
// ---------------------------------------------------------------------------

async function freshTargetFromSnapshotKey(
  env: RoleEnvironment,
  previous: RoleTarget,
): Promise<RoleTarget> {
  return resolveRoleTarget(env, previous.roleName, previous.scope, {
    ...(previous.path ? { path: previous.path } : {}),
  });
}

async function showBuiltinRoleMenu(
  ctx: ExtensionCommandContext,
  env: RoleEnvironment,
  target: RoleTarget,
  registry?: ModelRegistry,
  resolveEnv?: () => RoleEnvironment,
): Promise<{ nextTarget?: RoleTarget }> {
  const getEnv = () => (resolveEnv ? resolveEnv() : resolveRoleEnvironment(ctx));
  const scopeActions = new Map<string, "project" | "global">();
  const chooseScope = async (env: RoleEnvironment, title: string): Promise<"project" | "global" | undefined> => {
    const writableScopes: Array<"project" | "global"> = env.projectTrusted ? ["project", "global"] : ["global"];
    let scope: "project" | "global" = writableScopes[0]!;
    if (writableScopes.length > 1) {
      scopeActions.clear();
      const projectLabel = t("Project (.pi/agents/) — trusted; overrides global", "项目（.pi/agents/）— 已信任；覆盖全局");
      const projectShort = t("Project (.pi/agents/)", "项目（.pi/agents/）");
      const globalLabel = t("Global (agent dir/agents/)", "全局（代理目录/agents/）");
      scopeActions.set(projectLabel, "project");
      scopeActions.set(projectShort, "project");
      scopeActions.set(globalLabel, "global");
      const picked = await ctx.ui.select(title, [projectLabel, globalLabel]);
      if (!picked) return undefined;
      scope = scopeActions.get(picked) ?? (picked === projectLabel || picked === projectShort ? "project" : "global");
    } else {
      ctx.ui.notify(t("Project is not trusted; only a global override can be created.", "项目未受信任；只能创建全局覆盖。"), "info");
    }
    return scope;
  };
  for (;;) {
    const currentEnv = getEnv();
    const views = await buildRoleEffectiveViews(currentEnv, registry, listRoleTargets(currentEnv));
    const view = views.find((v) => v.target.key === target.key)
      ?? views.find((v) => v.target.scope === "builtin" && v.target.roleName.toLowerCase() === target.roleName.toLowerCase());
    const active = views.find((v) => v.active && v.target.roleName.toLowerCase() === target.roleName.toLowerCase());
    const builtinConfig = target.builtinConfig;
    const runtime = roleRuntime(ctx, currentEnv, registry, active?.config ?? builtinConfig ?? {}, displayRoleScope(active?.target.scope ?? target.scope));
    const summary: string[] = [
      t(`Built-in role: ${target.roleName}`, `内置角色：${target.roleName}`),
      t(`Effective source: ${active ? `${effectiveSourceLabel(active)} — ${roleStatusLabel(active)}` : "none"}`, `生效来源：${active ? `${effectiveSourceLabel(active)} — ${roleStatusLabel(active)}` : "无"}`),
      ...(view ? [
        t(`Effective model: ${runtime.model}`, `生效模型：${runtime.model}`),
        t(`Max turns: ${runtime.turns}`, `最大轮数：${runtime.turns}`),
        t(`Thinking: ${builtinConfig?.thinking ?? "inherit"} — ${view.thinkingCapability.status}`, `推理：${builtinConfig?.thinking ?? "继承"} — ${view.thinkingCapability.status}`),
        t(`Declared tools: ${view.permissions.declaredToolsLabel}; effective: ${view.permissions.effectiveTools.join(", ") || "none"}`, `声明工具：${view.permissions.declaredToolsLabel}；生效：${view.permissions.effectiveTools.join(", ") || "无"}`),
        t(
          `Current external extensions: ${externalExtensionsSummary(view.permissions.externalExtensions)}; Skills: ${view.permissions.skills === false ? "disabled" : view.permissions.skills === true ? "inherit all" : view.permissions.skills.join(", ")} (${view.permissions.skillsStatus})`,
          `当前外部扩展：${externalExtensionsSummary(view.permissions.externalExtensions)}；技能：${view.permissions.skills === false ? "已禁用" : view.permissions.skills === true ? "继承全部" : view.permissions.skills.join(", ")}（${view.permissions.skillsStatus}）`,
        ),
        ...view.permissions.notes
          .filter((note) => !/^(External extension|外部扩展)/.test(note))
          .map((note) => `· ${note}`),
      ] : []),
      builtinConfig?.description ? t(`Description: ${builtinConfig.description}`, `描述：${builtinConfig.description}`) : "",
    ].filter(Boolean);
    const actions = new Map<string, "eject" | "disable" | "back">();
    const ejectLabel = t("Eject into an editable override (create without tools: all)", "另存为可编辑覆盖（创建时不带 tools: all）");
    const disableLabel = t("Disable (create a pure enabled:false stub)", "停用（创建纯 enabled:false 存根）");
    const backLabel = t("Back", "返回");
    actions.set(ejectLabel, "eject");
    actions.set(disableLabel, "disable");
    actions.set(backLabel, "back");
    const choice = await ctx.ui.select(summary.join("\n"), [ejectLabel, disableLabel, backLabel]);
    if (!choice) return {};
    const action = actions.get(choice);
    if (!action || action === "back") return {};
    if (action === "eject") {
      const scope = await chooseScope(
        currentEnv,
        t("Choose override scope — Project (.pi/agents) is trusted; Global is under agent dir", "选择覆盖范围 — 项目（.pi/agents）已受信任；全局位于代理目录下"),
      );
      if (!scope) continue;
      try {
        const draft = createEjectDraft(currentEnv, target);
        draft.scope = scope;
        draft.env = currentEnv;
        draft.target = resolveRoleTarget(currentEnv, target.roleName, scope);
        const exit = await runRoleConfigurator(ctx, draft, registry, { resolveEnv });
        if (exit.action === "open-effective") return { nextTarget: exit.target };
        return {};
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
        continue;
      }
    }
    if (action === "disable") {
      const scope = await chooseScope(
        currentEnv,
        t("Disable built-in — choose where to create the pure enabled:false stub (never overwrites an existing file)", "停用内置角色 — 选择创建纯 enabled:false 存根的位置（绝不覆盖已有文件）"),
      );
      if (!scope) continue;
      const prepared = await prepareBuiltinDisablePlan({
        env: currentEnv,
        roleName: target.roleName,
        scope,
        modelRegistry: registry,
      });
      if (prepared.error || !prepared.plan) {
        ctx.ui.notify(prepared.error ?? t("Cannot prepare disable stub.", "无法准备停用存根。"), "warning");
        continue;
      }
      const outcome = await previewAndSubmitFilePlan({
        ctx,
        plan: prepared.plan,
        modelRegistry: registry,
        currentEnv: getEnv,
      });
      if (!outcome) continue;
      if (outcome.ok) {
        const menu = await showReceiptMenu(ctx, outcome.receipt, getEnv, registry);
        if (menu.action === "view") return { nextTarget: menu.target };
        if (menu.action === "edit") {
          const fresh = await draftFromReceipt(menu.receipt, getEnv(), registry);
          if (fresh) {
            const exit = await runRoleConfigurator(ctx, fresh, registry, { resolveEnv });
            if (exit.action === "open-effective") return { nextTarget: exit.target };
          }
        }
        return {};
      }
      ctx.ui.notify(t(`Disable rejected — no file written: ${outcome.error.message}`, `停用被拒绝 — 未写文件：${outcome.error.message}`), "warning");
      return {};
    }
  }
}

export async function openRoleTarget(
  ctx: ExtensionCommandContext,
  env: RoleEnvironment,
  target: RoleTarget,
  registry?: ModelRegistry,
  resolveEnv?: () => RoleEnvironment,
): Promise<{ nextTarget?: RoleTarget }> {
  const getEnv = () => (resolveEnv ? resolveEnv() : resolveRoleEnvironment(ctx));
  const currentEnv = getEnv();
  const fresh = await freshTargetFromSnapshotKey(currentEnv, target);
  if (fresh.issue) {
    ctx.ui.notify(t(`Role copy unavailable: ${fresh.issue}`, `角色副本不可用：${fresh.issue}`), "warning");
    return {};
  }
  if (fresh.scope === "builtin" || !fresh.path) {
    return await showBuiltinRoleMenu(ctx, currentEnv, fresh, registry, resolveEnv);
  }
  if (!fresh.exists) {
    ctx.ui.notify(t(`Role file no longer exists: ${fresh.path}`, `角色文件已不存在：${fresh.path}`), "warning");
    return {};
  }
  let disk;
  try {
    disk = await readRoleFile(currentEnv, fresh);
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    return {};
  }
  const doc = parseRoleDocument(disk.raw);
  if (!doc.valid) {
    let rawText = disk.raw;
    for (;;) {
      const edited = await ctx.ui.editor(
        t(
          `Advanced Markdown repair — ${fresh.roleName} (${fresh.path})\nParse/validation errors: ${doc.diagnostics.map((d) => d.message).join("; ")}\nThe original file is unchanged until you preview and confirm a valid save.`,
          `高级 Markdown 修复 — ${fresh.roleName}（${fresh.path}）\n解析/校验错误：${doc.diagnostics.map((d) => d.message).join("; ")}\n在你预览并确认有效保存前，原文件保持不变。`,
        ),
        rawText,
      );
      if (edited === undefined) return {};
      const baseDraft = createEditRoleDraft(currentEnv, { ...fresh, version: disk.version }, doc, { operation: "edit" });
      const applied = setDraftRawEdit(baseDraft, edited, { registry });
      rawText = edited;
      if (applied.accepted) {
        const exit = await runRoleConfigurator(ctx, applied.draft, registry, { resolveEnv });
        if (exit.action === "open-effective") return { nextTarget: exit.target };
        return {};
      }
      ctx.ui.notify(
        t(
          `Text is still invalid: ${applied.diagnostics.map((d) => d.message).join("; ")}. No file was written; fix it or press Esc to cancel.`,
          `文本仍然无效：${applied.diagnostics.map((d) => d.message).join("; ")}。未写入文件；请修复或按 Esc 取消。`,
        ),
        "warning",
      );
    }
  }
  const draft = createEditRoleDraft(currentEnv, { ...fresh, version: disk.version }, doc, { operation: "edit" });
  const exit = await runRoleConfigurator(ctx, draft, registry, { resolveEnv });
  if (exit.action === "open-effective") return { nextTarget: exit.target };
  return {};
}

export async function runNewRoleFlow(
  ctx: ExtensionCommandContext,
  registry?: ModelRegistry,
  options: RoleConfigOptions & { initialScope?: "project" | "global" } = {},
): Promise<{ nextTarget?: RoleTarget }> {
  const getEnv = () => resolveEnvFromCtx(ctx, options.resolveEnv);
  let scope = options.initialScope;
  if (!scope) {
    const env = getEnv();
    const goBack = t("Back", "返回");
    const projectLabel = t(`Project (.pi/agents/) — trusted; overrides global`, `项目（.pi/agents/）— 已信任；覆盖全局`);
    const globalLabel = t(`Global (${env.globalAgentsDir})`, `全局（${env.globalAgentsDir}）`);
    const scopeOptions = [
      ...(env.projectTrusted ? [projectLabel] : []),
      globalLabel,
      goBack,
    ];
    const picked = await ctx.ui.select(
      env.projectTrusted
        ? t("Create role — choose scope", "创建角色 — 选择范围")
        : t("Create role — Project is not trusted; only Global can be written", "创建角色 — 项目未受信任；只能写入全局"),
      scopeOptions,
    );
    if (!picked || picked === goBack) return {};
    scope = picked === projectLabel ? "project" : "global";
  }
  const env = getEnv();
  if (scope === "project" && !env.projectTrusted) {
    ctx.ui.notify(t("Project is not trusted; cannot create a project role. Choose Global instead.", "项目未受信任；无法创建项目角色。请选择全局。"), "warning");
    return {};
  }
  let draft = createNewRoleDraft(env, scope, "");
  // Guided initial fields; Esc at a field returns to the previous guided step
  // (and zero writes until preview confirmation).
  let step: "name" | "description" | "config" = "name";
  let rejectedName: string | undefined;
  while (step !== "config") {
    if (step === "name") {
      const currentName = draft.fields.name;
      const rawName = await ctx.ui.input(
        currentName
          ? t(`New role name — current "${currentName}" (type a new name or submit empty to keep it)`, `新角色名称 — 当前「${currentName}」（输入新名称，或提交空以保留）`)
          : t("New role name (required; ASCII portable, no spaces/path separators, ≤100)", "新角色名称（必填；ASCII 可移植，不含空格/路径分隔符，≤100）"),
        currentName || rejectedName || "",
      );
      if (rawName === undefined) return {};
      const submittedName = rawName.trim() === "" && currentName ? currentName : rawName;
      const result = setDraftField(draft, "name", submittedName, { registry });
      if (!result.accepted) {
        rejectedName = rawName;
        notifyDiagnostics(ctx, result.diagnostics, t("Invalid role name; draft unchanged.", "角色名称无效；草稿未更改。"));
        continue;
      }
      rejectedName = undefined;
      if (result.diagnostics.length > 0) {
        notifyDiagnostics(ctx, result.diagnostics, "");
      }
      draft = result.draft;
      step = "description";
      continue;
    }
    if (step === "description") {
      const raw = await ctx.ui.input(
        t("Description (required; colons, #, quotes, Chinese preserved)", "描述（必填；冒号、#、引号、中文保留）"),
        draft.fields.description,
      );
      if (raw === undefined) {
        step = "name";
        continue;
      }
      const result = setDraftField(draft, "description", raw, { registry });
      if (!result.accepted) {
        notifyDiagnostics(ctx, result.diagnostics, t("Description is required; fix it or press Esc to go back.", "描述为必填项；请修正，或按 Esc 返回。"));
        continue;
      }
      draft = result.draft;
      step = "config";
    }
  }
  const exit = await runRoleConfigurator(ctx, draft, registry, { resolveEnv: getEnv });
  if (exit.action === "open-effective") return { nextTarget: exit.target };
  return {};
}

export interface PoolRunOptions {
  title?: string;
  resolveEnv?: () => RoleEnvironment;
}

export async function runRolePool(
  ctx: ExtensionCommandContext,
  registry?: ModelRegistry,
  options: PoolRunOptions = {},
): Promise<void> {
  const resolveEnv = () => (options.resolveEnv ? options.resolveEnv() : resolveRoleEnvironment(ctx));
  const {
    buildRoleRows,
    createRolePoolState,
    cycleScopeFilter,
    ensureRolePoolSelection,
    findTargetByKey,
    loadRolePoolSnapshot,
    reconcileRolePoolState,
    showRolePoolComponent,
  } = await import("./role-pool.js");
  let state = createRolePoolState();
  let snapshot = await loadRolePoolSnapshot(resolveEnv(), registry);
  let rows = buildRoleRows(snapshot, state);
  state = ensureRolePoolSelection(rows, state);
  let pendingTarget: RoleTarget | undefined;

  for (;;) {
    if (pendingTarget) {
      const target = pendingTarget;
      pendingTarget = undefined;
      snapshot = await loadRolePoolSnapshot(resolveEnv(), registry);
      rows = buildRoleRows(snapshot, state);
      const selected = findTargetByKey(snapshot, target.key);
      if (selected) {
        try {
          const result = await openRoleTarget(ctx, resolveEnv(), selected, registry, resolveEnv);
          if (result.nextTarget) pendingTarget = result.nextTarget;
        } catch (error) {
          ctx.ui.notify(t(`Role operation failed: ${error instanceof Error ? error.message : String(error)}`, `角色操作失败：${error instanceof Error ? error.message : String(error)}`), "error");
        }
      }
      snapshot = await loadRolePoolSnapshot(resolveEnv(), registry);
      const reconciled = reconcileRolePoolState(rows, snapshot, state);
      rows = reconciled.rows;
      state = ensureRolePoolSelection(rows, reconciled.state);
      continue;
    }

    const action = await showRolePoolComponent(ctx, {
      rows,
      state,
      snapshot,
      title: options.title ?? t("Role Pool", "角色池"),
    });
    if (!action || action.action === "back") return;
    // Preserve cursor/scroll positions reported by the custom component.
    if (action.selectedKey !== undefined) state = { ...state, selectedKey: action.selectedKey };
    if (action.scrollOffset !== undefined) state = { ...state, scrollOffset: action.scrollOffset };

    if (action.action === "scope") {
      state = { ...state, scopeFilter: cycleScopeFilter(state.scopeFilter) };
      rows = buildRoleRows(snapshot, state);
      state = ensureRolePoolSelection(rows, state);
      continue;
    }
    if (action.action === "refresh") {
      snapshot = await loadRolePoolSnapshot(resolveEnv(), registry);
      const reconciled = reconcileRolePoolState(rows, snapshot, state);
      rows = reconciled.rows;
      state = ensureRolePoolSelection(rows, reconciled.state);
      if (reconciled.selectionLost) {
        ctx.ui.notify(t("Previously selected role no longer exists; nearest remaining role selected.", "之前选择的角色已不存在；已选择最近的剩余角色。"), "info");
      }
      continue;
    }
    if (action.action === "search") {
      const nextQuery = await ctx.ui.input(
        t("Search roles by name or description (empty clears search)", "按名称或描述搜索角色（留空清除搜索）"),
        state.query,
      );
      if (nextQuery === undefined) continue;
      state = { ...state, query: nextQuery };
      const reconciled = reconcileRolePoolState(rows, snapshot, state);
      rows = reconciled.rows;
      state = ensureRolePoolSelection(rows, reconciled.state);
      continue;
    }
    if (action.action === "new") {
      try {
        const created = await runNewRoleFlow(ctx, registry, { resolveEnv });
        if (created.nextTarget) pendingTarget = created.nextTarget;
      } catch (error) {
        ctx.ui.notify(t(`Create role failed: ${error instanceof Error ? error.message : String(error)}`, `创建角色失败：${error instanceof Error ? error.message : String(error)}`), "error");
      }
      snapshot = await loadRolePoolSnapshot(resolveEnv(), registry);
      const reconciled = reconcileRolePoolState(rows, snapshot, state);
      rows = reconciled.rows;
      state = ensureRolePoolSelection(rows, reconciled.state);
      continue;
    }
    if (action.action === "open") {
      const selected = findTargetByKey(snapshot, action.key);
      if (!selected) {
        snapshot = await loadRolePoolSnapshot(resolveEnv(), registry);
        const reconciled = reconcileRolePoolState(rows, snapshot, state);
        rows = reconciled.rows;
        state = ensureRolePoolSelection(rows, reconciled.state);
        continue;
      }
      pendingTarget = selected;
    }
  }
}

/** Shared preview component helper used by tests and fallback dialogs. */
export async function showTextPreview(
  ctx: ExtensionCommandContext,
  input: { title: string; lines: string[] },
): Promise<void> {
  if (isExplicitNonTui(ctx)) {
    notifyNativeTuiOnly(ctx, t("Full preview", "完整预览"));
    return;
  }
  if (typeof ctx.ui.custom === "function") {
    const model = createPreviewModel({
      operation: input.title,
      roleName: "",
      targetLabel: "",
      summaryLines: input.lines,
      canSave: false,
      requiresUnverifiedConfirm: false,
      blockingErrors: [],
      warnings: [],
      fingerprint: "text-preview",
    });
    await ctx.ui.custom(
      (tui, _theme, _kb, done) =>
        new PreviewComponent(tui as import("./tui-shim.js").TUI, model, () => done(undefined)),
      { overlay: true, overlayOptions: previewOverlayOptions() },
    );
    return;
  }
  await ctx.ui.select(input.title, [...input.lines, t("Close", "关闭")]);
}

export async function previewDraftForTests(
  draft: RoleDraft,
  registry?: ModelRegistry,
): Promise<ReturnType<typeof evaluateDraft>> {
  return evaluateDraft(draft, registry);
}
