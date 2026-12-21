/**
 * Role operation planning and protected submission.
 *
 * Every manual Create/Edit/Enable/Disable/Eject/Delete/Reset confirmation is
 * represented as a plan with a stable fingerprint. Submission revalidates
 * evaluation, host context, and fingerprint, executes only through RoleStore,
 * and returns a receipt separating file, reload, effective source and model.
 */
import { RoleStoreError, createRoleFile, deleteRoleFile, readRoleFile, updateRoleFile } from "../forge/pool/role-store.js";
import {
  clearDraftConflict,
  evaluateDraft,
  markDraftConflict,
  rebaseDraftForManualMerge,
  rebaseDraftOntoLatest,
  renderDraftCandidate,
  setDraftRawEdit,
  type RoleDraft,
} from "../forge/pool/role-draft.js";
import {
  documentEnabledValue,
  isPureDisabledStub,
  parseRoleDocument,
  updateRoleDocument,
  type RoleDocument,
} from "../forge/pool/role-document.js";
import {
  evaluateModelAndThinking,
  type ModelThinkingEvaluation,
} from "../forge/pool/model-capability.js";
import {
  buildRoleSaveReceipt,
  retryRoleReload,
  type ReceiptOperation,
  type RoleSaveReceipt,
} from "../forge/pool/role-receipt.js";
import {
  effectiveSourceLabel,
  extensionToolNamesForRole,
  externalExtensionsSummary,
  roleStatusLabel,
  type RoleEffectiveView,
} from "../forge/pool/role-effective.js";
import {
  displayRoleScope,
  normalizePathForCompare,
  resolveRoleTarget,
  type RoleEnvironment,
  type RoleScope,
  type RoleTarget,
} from "../forge/pool/role-target.js";
import type { RoleValidationOptions } from "../forge/pool/validation.js";
import type { ModelRegistry } from "../model-resolver.js";
import {
  buildPreviewFingerprint,
  createPreviewModel,
  showRolePreview,
  type PreviewModel,
  type PreviewResult,
} from "./role-preview.js";
import { isExplicitNonTui, notifyNativeTuiOnly } from "./host-capability.js";
import { t } from "../i18n.js";

export interface PreparedDraftPreview {
  evaluation: ReturnType<typeof evaluateDraft>;
  preview: PreviewModel;
  fingerprint: string;
}

function environmentFingerprint(env: RoleEnvironment): Record<string, unknown> {
  return {
    cwd: normalizePathForCompare(env.cwd),
    agentDir: normalizePathForCompare(env.agentDir),
    projectTrusted: env.projectTrusted,
    projectAgentsDir: normalizePathForCompare(env.projectAgentsDir),
    globalAgentsDir: normalizePathForCompare(env.globalAgentsDir),
  };
}

function capabilityFingerprint(evaluation: ModelThinkingEvaluation): Record<string, unknown> {
  return {
    modelStatus: evaluation.model.status,
    modelRef: evaluation.model.modelRef,
    thinkingStatus: evaluation.thinking.status,
    thinkingValue: evaluation.thinking.value,
    supportedThinking: evaluation.thinking.supportedThinking,
    diagnostics: evaluation.diagnostics.map((d) => `${d.severity}:${d.code}:${d.field ?? ""}:${d.message}`),
  };
}

export function draftFingerprint(
  draft: RoleDraft,
  content: string,
  evaluation: ReturnType<typeof evaluateDraft>,
  evaluationEnv?: RoleEnvironment,
): string {
  const capability = evaluation.modelEvaluation
    ? capabilityFingerprint(evaluation.modelEvaluation)
    : { modelStatus: "unknown", thinkingStatus: "unknown" };
  return buildPreviewFingerprint({
    kind: "draft",
    operation: draft.operation,
    env: environmentFingerprint(evaluationEnv ?? draft.env),
    target: {
      key: draft.target.key,
      roleName: draft.target.roleName,
      scope: draft.target.scope,
      path: draft.target.path,
      root: draft.target.root,
    },
    base: draft.base ? { version: draft.base.version, raw: draft.base.raw } : undefined,
    fieldsName: draft.fields.name,
    content,
    capability,
    permissions: evaluation.permissions
      ? {
          declaredTools: evaluation.permissions.declaredToolsLabel,
          effectiveTools: evaluation.permissions.effectiveTools,
          extensions: evaluation.permissions.extensions,
          externalExtensions: {
            saved: evaluation.permissions.externalExtensions.saved,
            savedMode: evaluation.permissions.externalExtensions.savedMode,
            effective: evaluation.permissions.externalExtensions.effective,
            trusted: evaluation.permissions.externalExtensions.trusted,
            blocked: evaluation.permissions.externalExtensions.blocked,
            restrictionReasons: evaluation.permissions.externalExtensions.restrictionReasons,
          },
          skills: evaluation.permissions.skills,
          skillsStatus: evaluation.permissions.skillsStatus,
          skillsNote: evaluation.permissions.skillsNote,
          notes: evaluation.permissions.notes,
        }
      : undefined,
    errors: evaluation.errors.map((e) => `${e.code}:${e.field ?? ""}:${e.message}`),
    requiresUnverifiedConfirm: evaluation.requiresUnverifiedConfirm,
  });
}

/**
 * Load fresh effective views for one role name without touching project
 * content when the project is untrusted (buildRoleEffectiveViews enforces it).
 */
async function viewsForName(
  env: RoleEnvironment,
  roleName: string,
  registry?: ModelRegistry,
): Promise<{ selected?: RoleEffectiveView; active?: RoleEffectiveView; all: RoleEffectiveView[] }> {
  const { listRoleTargets } = await import("../forge/pool/role-target.js");
  const { buildRoleEffectiveViews } = await import("../forge/pool/role-effective.js");
  const targets = listRoleTargets(env);
  const views = await buildRoleEffectiveViews(env, registry, targets);
  const sameName = views.filter((view) => view.target.roleName.toLowerCase() === roleName.toLowerCase());
  return {
    active: sameName.find((view) => view.active),
    selected: sameName.find((view) => view.target.key === sameName[0]?.target.key),
    all: views,
  };
}

async function findViewsForTarget(
  env: RoleEnvironment,
  target: RoleTarget,
  registry?: ModelRegistry,
): Promise<{ selected?: RoleEffectiveView; active?: RoleEffectiveView }> {
  const { listRoleTargets } = await import("../forge/pool/role-target.js");
  const { buildRoleEffectiveViews } = await import("../forge/pool/role-effective.js");
  const views = await buildRoleEffectiveViews(env, registry, listRoleTargets(env));
  return {
    selected: views.find((view) => view.target.key === target.key),
    active: views.find(
      (view) => view.active && view.target.roleName.toLowerCase() === target.roleName.toLowerCase(),
    ),
  };
}

function viewSummaryLines(
  selected: RoleEffectiveView | undefined,
  active: RoleEffectiveView | undefined,
  target: RoleTarget,
): string[] {
  const lines: string[] = [];
  lines.push(t(
    `Editing copy: ${displayRoleScope(target.scope)}${target.path ? ` — ${target.path}` : " (embedded definition)"}`,
    `编辑副本：${displayRoleScope(target.scope)}${target.path ? ` — ${target.path}` : "（内嵌定义）"}`,
  ));
  if (selected) {
    lines.push(t(
      `Selected copy status: ${roleStatusLabel(selected)}${selected.enabled ? "" : " (disabled)"}${selected.shadowed && selected.shadowedBy ? ` — shadowed by ${displayRoleScope(selected.shadowedBy.scope)} ${selected.shadowedBy.path ?? ""}` : ""}`,
      `所选副本状态：${roleStatusLabel(selected)}${selected.enabled ? "" : "（已停用）"}${selected.shadowed && selected.shadowedBy ? ` — 被 ${displayRoleScope(selected.shadowedBy.scope)} ${selected.shadowedBy.path ?? ""} 遮蔽` : ""}`,
    ));
    lines.push(t(
      `Declared tools: ${selected.permissions.declaredToolsLabel}; effective tools: ${selected.permissions.effectiveTools.join(", ") || "none"}`,
      `声明工具：${selected.permissions.declaredToolsLabel}；生效工具：${selected.permissions.effectiveTools.join(", ") || "无"}`,
    ));
    lines.push(t(
      `Current external extensions: ${externalExtensionsSummary(selected.permissions.externalExtensions)}; Skills: ${selected.permissions.skills === false ? "disabled" : selected.permissions.skills === true ? "inherit all" : selected.permissions.skills.join(", ")} (${selected.permissions.skillsStatus})`,
      `当前外部扩展：${externalExtensionsSummary(selected.permissions.externalExtensions)}；技能：${selected.permissions.skills === false ? "已禁用" : selected.permissions.skills === true ? "继承全部" : selected.permissions.skills.join(", ")}（${selected.permissions.skillsStatus}）`,
    ));
    for (const reason of selected.permissions.externalExtensions.restrictionReasons) {
      lines.push(t(`Current external extension restriction: ${reason}`, `当前外部扩展限制：${reason}`));
    }
    for (const blocked of selected.permissions.externalExtensions.blocked) {
      lines.push(t(`Current external extension blocked: ${blocked.name} — ${blocked.reason}`, `当前外部扩展受限：${blocked.name} — ${blocked.reason}`));
    }
    for (const note of selected.permissions.notes) {
      if (/^(External extension|外部扩展)/.test(note)) continue;
      lines.push(t(`Note: ${note}`, `说明：${note}`));
    }
  }
  if (active) {
    lines.push(t(
      `Effective source: ${effectiveSourceLabel(active)} — ${roleStatusLabel(active)}${active.effectiveBlocked ? " (blocked: lower-priority copies do not silently take over)" : ""}`,
      `生效来源：${effectiveSourceLabel(active)} — ${roleStatusLabel(active)}${active.effectiveBlocked ? "（阻塞：低优先级副本不会静默接管）" : ""}`,
    ));
  } else {
    lines.push(t("Effective source: none currently loaded", "生效来源：当前未加载"));
  }
  if (selected?.sourceDiagnostics.length) {
    for (const diagnostic of selected.sourceDiagnostics) lines.push(t(`Source: ${diagnostic}`, `来源：${diagnostic}`));
  }
  return lines;
}

export function prepareDraftPreview(
  draft: RoleDraft,
  modelRegistry?: ModelRegistry,
  activeView?: RoleEffectiveView,
  selectedView?: RoleEffectiveView,
  evaluationEnv?: RoleEnvironment,
): PreparedDraftPreview {
  const evaluation = evaluateDraft(draft, modelRegistry, evaluationEnv);
  const invalidRaw = draft.rawEdit && !draft.rawEdit.valid;
  const content = evaluation.content ?? (invalidRaw ? draft.rawEdit!.text : undefined);
  const fingerprint = draftFingerprint(draft, content ?? "", evaluation, evaluationEnv);
  const summaryLines: string[] = [];
  if (selectedView || activeView) {
    summaryLines.push(...viewSummaryLines(selectedView, activeView, draft.target));
  } else {
    summaryLines.push(t(
      `Editing copy: ${displayRoleScope(draft.target.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}`,
      `编辑副本：${displayRoleScope(draft.target.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}`,
    ));
    summaryLines.push(t(
      `Expected effective source after save: ${displayRoleScope(draft.target.scope)} copy (reload verifies actual)`,
      `保存后预期生效来源：${displayRoleScope(draft.target.scope)}副本（重新加载会核实实际结果）`,
    ));
  }
  const dirty = evaluation.dirtyFields.length
    ? evaluation.dirtyFields.join(", ")
    : draft.rawEdit
      ? t("Advanced Markdown", "高级 Markdown")
      : t("no field changes", "无字段更改");
  summaryLines.push(t(
    `Changed fields: ${dirty}${evaluation.noop ? " (no-op: candidate equals baseline)" : ""}`,
    `更改字段：${dirty}${evaluation.noop ? "（无变化：候选项与基线一致）" : ""}`,
  ));
  if (evaluation.modelEvaluation) {
    summaryLines.push(t(
      `Model: ${evaluation.modelEvaluation.model.status}${evaluation.modelEvaluation.model.modelRef ? ` ${evaluation.modelEvaluation.model.modelRef}` : " (inherit)"} — ${evaluation.modelEvaluation.model.reason ?? "ok"}`,
      `模型：${evaluation.modelEvaluation.model.status}${evaluation.modelEvaluation.model.modelRef ? ` ${evaluation.modelEvaluation.model.modelRef}` : "（继承）"} — ${evaluation.modelEvaluation.model.reason ?? "正常"}`,
    ));
    summaryLines.push(t(
      `Thinking: ${evaluation.modelEvaluation.thinking.status}${evaluation.modelEvaluation.thinking.value ? ` ${evaluation.modelEvaluation.thinking.value}` : " (inherit)"}${evaluation.modelEvaluation.thinking.supportedThinking.length ? ` [supported: ${evaluation.modelEvaluation.thinking.supportedThinking.join(", ")}]` : ""}`,
      `推理：${evaluation.modelEvaluation.thinking.status}${evaluation.modelEvaluation.thinking.value ? ` ${evaluation.modelEvaluation.thinking.value}` : "（继承）"}${evaluation.modelEvaluation.thinking.supportedThinking.length ? ` [支持：${evaluation.modelEvaluation.thinking.supportedThinking.join(", ")}]` : ""}`,
    ));
  }
  if (evaluation.permissions) {
    summaryLines.push(t(
      `Permissions preview: declared ${evaluation.permissions.declaredToolsLabel}; effective ${evaluation.permissions.effectiveTools.join(", ") || "none"}`,
      `权限预览：声明 ${evaluation.permissions.declaredToolsLabel}；生效 ${evaluation.permissions.effectiveTools.join(", ") || "无"}`,
    ));
    summaryLines.push(t(
      `After save — external extensions: ${externalExtensionsSummary(evaluation.permissions.externalExtensions)}`,
      `保存后 — 外部扩展：${externalExtensionsSummary(evaluation.permissions.externalExtensions)}`,
    ));
    for (const reason of evaluation.permissions.externalExtensions.restrictionReasons) {
      summaryLines.push(t(`After save — external extension restriction: ${reason}`, `保存后 — 外部扩展限制：${reason}`));
    }
    for (const blocked of evaluation.permissions.externalExtensions.blocked) {
      summaryLines.push(t(`After save — external extension blocked: ${blocked.name} — ${blocked.reason}`, `保存后 — 外部扩展受限：${blocked.name} — ${blocked.reason}`));
    }
    if (evaluation.permissions.skillsNote) summaryLines.push(t(`Skills: ${evaluation.permissions.skillsNote}`, `技能：${evaluation.permissions.skillsNote}`));
  }
  // Capability warnings are already folded into evaluation.warnings.
  const warnings = evaluation.warnings.map((w) => w.message);
  if (invalidRaw) {
    summaryLines.push(t("Advanced Markdown is invalid; the retained raw text is shown as the unsaved candidate for repair (saving blocked).", "高级 Markdown 无效；保留的原始文本作为未保存候选项显示以便修复（保存被阻止）。"));
  }
  const blockingErrors = evaluation.errors.map((e) => e.message);
  const preview = createPreviewModel({
    operation: draft.operation,
    roleName: draft.fields.name || t("(unnamed)", "（未命名）"),
    targetLabel: `${displayRoleScope(draft.target.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}`,
    summaryLines,
    oldContent: draft.base?.raw,
    newContent: content,
    canSave: evaluation.canSave && blockingErrors.length === 0 && !invalidRaw,
    requiresUnverifiedConfirm: evaluation.requiresUnverifiedConfirm,
    blockingErrors,
    warnings,
    fingerprint,
  });
  return { evaluation, preview, fingerprint };
}

export function contextChanged(original: RoleEnvironment, current: RoleEnvironment): string | undefined {
  if (normalizePathForCompare(original.cwd) !== normalizePathForCompare(current.cwd)) {
    return t("Host working directory changed while editing; previous confirmation is stale.", "编辑期间宿主工作目录已改变；之前的确认已失效。");
  }
  if (normalizePathForCompare(original.agentDir) !== normalizePathForCompare(current.agentDir)) {
    return t("Global agent directory changed while editing; previous confirmation is stale.", "编辑期间全局代理目录已改变；之前的确认已失效。");
  }
  if (original.projectTrusted !== current.projectTrusted) {
    return t("Project trust changed while editing; previous confirmation is stale.", "编辑期间项目信任状态已改变；之前的确认已失效。");
  }
  return undefined;
}

export class RolePreviewStaleError extends Error {
  readonly code = "stale-preview";
  constructor(message: string) {
    super(message);
    this.name = "RolePreviewStaleError";
  }
}

export interface SubmitDraftOptions {
  modelRegistry?: ModelRegistry;
  /** Freshly resolved host context at confirmation time. */
  currentEnv?: RoleEnvironment;
  expectedFingerprint?: string;
  unverifiedConfirmed?: boolean;
}

export type SubmitDraftOutcome =
  | { ok: true; receipt: RoleSaveReceipt; fileStatus: "saved" | "noop" }
  | { ok: false; error: Error; conflict?: { currentRaw?: string; currentVersion?: string; code: string } };

const submittedDraftPlans = new Map<string, Promise<SubmitDraftOutcome>>();

export function resetSubmittedPlansForTests(): void {
  submittedDraftPlans.clear();
}

/** Execute a confirmed draft through RoleStore, at most once per draft identity+fingerprint. */
export function submitDraftPlan(
  draft: RoleDraft,
  options: SubmitDraftOptions = {},
): Promise<SubmitDraftOutcome> {
  const currentEnv = options.currentEnv ?? draft.env;
  const initial = prepareDraftPreview(draft, options.modelRegistry, undefined, undefined, currentEnv);
  const key = `${draft.id}:${initial.fingerprint}`;
  const existing = submittedDraftPlans.get(key);
  if (existing) return existing;
  const promise = (async (): Promise<SubmitDraftOutcome> => {
    try {
      if (options.expectedFingerprint && initial.fingerprint !== options.expectedFingerprint) {
        throw new RolePreviewStaleError(
          t("The draft, host context, target, capability, or baseline changed after preview; confirm the new preview before saving.", "预览后草稿、宿主环境、目标、能力或基线已改变；保存前请确认新的预览。"),
        );
      }
      // Bind the operation to fresh identity in the current host context. A
      // global copy remains manageable across a trust/cwd change (same path
      // and root), while project copies whose root/trust moved are rejected.
      const freshTarget = resolveRoleTarget(
        currentEnv,
        draft.target.roleName,
        draft.target.scope,
        draft.target.path ? { path: draft.target.path } : {},
      );
      if (freshTarget.key !== draft.target.key) {
        throw new RolePreviewStaleError(
          t("Role target identity changed while editing; no file was written. Reload and review the draft.", "编辑期间角色目标标识已改变；未写入文件。请重新加载并检查草稿。"),
        );
      }
      if (freshTarget.issue) {
        throw new RolePreviewStaleError(
          t(`Target is not writable in the current host context: ${freshTarget.issue}`, `当前宿主环境中目标不可写：${freshTarget.issue}`),
        );
      }
      const evaluation = initial.evaluation;
      if (!evaluation.canSave || !evaluation.content) {
        throw new Error(
          t(`Draft cannot be saved: ${evaluation.errors.map((e) => e.message).join("; ") || "no candidate content"}`, `草稿无法保存：${evaluation.errors.map((e) => e.message).join("; ") || "无候选内容"}`),
        );
      }
      if (evaluation.requiresUnverifiedConfirm && !options.unverifiedConfirmed) {
        throw new RolePreviewStaleError(
          t("Configuration is unverified (catalog unavailable); explicit unverified confirmation is required.", "配置未验证（目录不可用）；需要明确确认未验证。"),
        );
      }
      if (evaluation.errors.length > 0) {
        throw new Error(evaluation.errors.map((e) => e.message).join("; "));
      }
      if (draft.rawEdit && !draft.rawEdit.valid) {
        throw new Error(t(`Advanced Markdown has errors: ${draft.rawEdit.errors.join("; ")}`, `高级 Markdown 有错误：${draft.rawEdit.errors.join("; ")}`));
      }
      const content = evaluation.content;
      const extensionTools = extensionToolNamesForRole(draft.fields.name, currentEnv);
      const validation: RoleValidationOptions =
        draft.operation === "create" || draft.operation === "eject"
          ? { policy: "create", roleName: draft.fields.name, extensionTools }
          : { policy: "legacy", roleName: draft.fields.name, extensionTools };
      let result;
      if (draft.operation === "create" || draft.operation === "eject") {
        result = await createRoleFile({
          env: currentEnv,
          target: freshTarget,
          content,
          validation,
        });
      } else if (draft.operation === "edit") {
        if (!draft.base) throw new Error(t("Edit draft is missing its baseline.", "编辑草稿缺少基线。"));
        result = await updateRoleFile({
          env: currentEnv,
          target: freshTarget,
          expectedVersion: draft.base.version,
          expectedRaw: draft.base.raw,
          content,
          validation,
        });
      } else {
        throw new Error(t(`Unsupported draft operation: ${draft.operation}`, `不支持的草稿操作：${draft.operation}`));
      }
      const receipt = await buildRoleSaveReceipt({
        operation: draft.operation as ReceiptOperation,
        env: currentEnv,
        target: freshTarget,
        fileStatus: result.status === "noop" ? "noop" : "saved",
        ...(result.version ? { fileVersion: result.version } : {}),
        ...(result.bytes !== undefined ? { fileBytes: result.bytes } : {}),
        modelRegistry: options.modelRegistry,
      });
      return { ok: true as const, receipt, fileStatus: result.status === "noop" ? "noop" : "saved" };
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      if (err instanceof RoleStoreError) {
        const conflict =
          err.code === "version-conflict" || err.code === "exists" || err.code === "path-redirected" || err.code === "trust-changed"
            ? {
                code: err.code,
                ...(err.currentRaw !== undefined ? { currentRaw: err.currentRaw } : {}),
                ...(err.currentVersion ? { currentVersion: err.currentVersion } : {}),
              }
            : undefined;
        return { ok: false as const, error: err, ...(conflict ? { conflict } : {}) };
      }
      return { ok: false as const, error: err };
    }
  })();
  submittedDraftPlans.set(key, promise);
  void promise.then((outcome) => {
    // Keep successful outcomes for repeat-Enter protection; allow a later
    // explicit re-confirmation after a recoverable failure (conflict, trust).
    if (!outcome.ok && submittedDraftPlans.get(key) === promise) {
      submittedDraftPlans.delete(key);
    }
  });
  return promise;
}

export interface ConfirmDraftResult {
  outcome?: SubmitDraftOutcome;
  previewResult?: PreviewResult;
}

/** Build preview and show it; on confirm revalidate and submit through the guard. */
export async function previewAndSubmitDraft(input: {
  ctx: Parameters<typeof showRolePreview>[0];
  draft: RoleDraft;
  modelRegistry?: ModelRegistry;
  currentEnv: () => RoleEnvironment;
}): Promise<{ draft: RoleDraft; outcome?: SubmitDraftOutcome }> {
  const draft = input.draft;
  const frozenBase = draft.base?.raw;
  const previewEnv = input.currentEnv();
  const { selected, active } = await findViewsForTarget(previewEnv, draft.target, input.modelRegistry);
  const prepared = prepareDraftPreview(draft, input.modelRegistry, active, selected, previewEnv);
  if (!prepared.evaluation.canSave && prepared.preview.blockingErrors.length === 0) {
    prepared.preview.blockingErrors.push(t("Draft has validation errors.", "草稿存在校验错误。"));
  }
  const result = await showRolePreview(input.ctx, prepared.preview);
  if (!result || result.action !== "confirm") {
    return { draft };
  }
  if (!result.unverifiedConfirmed && prepared.evaluation.requiresUnverifiedConfirm) {
    input.ctx.ui.notify(t("Unverified configuration requires explicit confirmation; nothing was written.", "未验证配置需要明确确认；未写入任何内容。"), "warning");
    return { draft };
  }
  const currentEnv = input.currentEnv();
  const outcome = await submitDraftPlan(draft, {
    modelRegistry: input.modelRegistry,
    currentEnv,
    expectedFingerprint: prepared.fingerprint,
    unverifiedConfirmed: result.unverifiedConfirmed,
  });
  if (!outcome.ok && (outcome.conflict || (outcome.error instanceof RolePreviewStaleError))) {
    // Preserve draft; if version changed, record conflict state for recovery.
    if (outcome.conflict?.code === "version-conflict") {
      const conflicted = markDraftConflict(draft, {
        currentRaw: outcome.conflict.currentRaw ?? "",
        currentVersion: outcome.conflict.currentVersion,
        reason: outcome.error.message,
      });
      return { draft: conflicted, outcome };
    }
    return { draft, outcome };
  }
  void frozenBase;
  return { draft, outcome };
}

// ---------------------------------------------------------------------------
// File-level plans: enable / disable / delete / reset
// ---------------------------------------------------------------------------

export interface FileOperationPlan {
  kind: "file";
  operation: Extract<ReceiptOperation, "enable" | "disable" | "delete" | "reset">;
  action: "update" | "create-stub" | "delete" | "noop";
  env: RoleEnvironment;
  target: RoleTarget;
  content?: string;
  oldContent?: string;
  expectedVersion?: string;
  expectedRaw?: string;
  validation?: RoleValidationOptions;
  preview: PreviewModel;
  fingerprint: string;
}

function filePlanFingerprint(plan: Omit<FileOperationPlan, "preview" | "fingerprint">, capability: unknown): string {
  return buildPreviewFingerprint({
    kind: "file",
    operation: plan.operation,
    action: plan.action,
    env: environmentFingerprint(plan.env),
    target: {
      key: plan.target.key,
      roleName: plan.target.roleName,
      scope: plan.target.scope,
      path: plan.target.path,
      root: plan.target.root,
    },
    content: plan.content ?? null,
    expectedVersion: plan.expectedVersion ?? null,
    expectedRaw: plan.expectedRaw ?? null,
    capability,
  });
}

function predictedEffectiveAfterDelete(target: RoleTarget, views: RoleEffectiveView[]): string {
  const scopes: RoleScope[] = ["project", "global", "builtin"];
  const candidates = views
    .filter(
      (view) =>
        view.target.roleName.toLowerCase() === target.roleName.toLowerCase() &&
        view.target.key !== target.key &&
        (view.target.exists || view.target.scope === "builtin"),
    )
    .sort((a, b) => scopes.indexOf(a.target.scope) - scopes.indexOf(b.target.scope));
  const fallback = candidates[0];
  if (!fallback) return t("none (no remaining role copy)", "无（没有剩余角色副本）");
  return t(`${displayRoleScope(fallback.target.scope)}${fallback.target.path ? ` — ${fallback.target.path}` : " (embedded definition)"}${fallback.enabled ? "" : " (disabled — will block)"}`, `${displayRoleScope(fallback.target.scope)}${fallback.target.path ? ` — ${fallback.target.path}` : "（内嵌定义）"}${fallback.enabled ? "" : "（已停用 — 会阻塞）"}`);
}

export async function prepareEnableDisablePlan(input: {
  env: RoleEnvironment;
  target: RoleTarget;
  enabled: boolean;
  modelRegistry?: ModelRegistry;
}): Promise<{ plan?: FileOperationPlan; noop?: boolean; error?: string }> {
  const { env, target, enabled, modelRegistry } = input;
  const operation: "enable" | "disable" = enabled ? "enable" : "disable";
  const { selected, active } = await findViewsForTarget(env, target, modelRegistry);
  const summary = viewSummaryLines(selected, active, target);

  // Built-in target with no file copy: enabling is already effective; a
  // disable must target a concrete writable copy (prepareBuiltinDisablePlan).
  if (target.scope === "builtin" || !target.path) {
    if (enabled) return { noop: true };
    return {
      error: target.scope === "builtin"
        ? t("Choose a Project or Global copy target to disable a Built-in role (or use the Built-in menu).", "请选择项目或全局副本目标来停用内置角色（或使用内置菜单）。")
        : t("Role target has no writable path.", "角色目标没有可写路径。"),
    };
  }
  if (target.scope === "project" && !env.projectTrusted) {
    return { error: t("Project is not trusted; project role files cannot be modified.", "项目未受信任；无法修改项目角色文件。") };
  }
  let disk: { raw: string; version: string };
  try {
    disk = await readRoleFile(env, target);
  } catch (error) {
    if (enabled && !target.exists) return { noop: true };
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const doc = parseRoleDocument(disk.raw);
  if (!doc.valid) {
    return { error: t(`Role document is invalid (${doc.diagnostics.map((d) => d.message).join("; ")}); repair it in Advanced Markdown.`, `角色文档无效（${doc.diagnostics.map((d) => d.message).join("; ")}）；请在高级 Markdown 中修复。`) };
  }
  const currentlyEnabled = documentEnabledValue(doc);
  if (currentlyEnabled === enabled) return { noop: true };

  let action: FileOperationPlan["action"] = "update";
  let content: string | undefined;
  if (enabled) {
    if (target.hasBuiltin && isPureDisabledStub(doc)) {
      action = "delete";
      content = undefined;
    } else {
      content = updateRoleDocument(doc, { enabled: true }).content;
      action = content === disk.raw ? "noop" : "update";
    }
  } else {
    content = updateRoleDocument(doc, { enabled: false }).content;
    action = content === disk.raw ? "noop" : "update";
  }
  if (action === "noop") return { noop: true };
  const capability = evaluateModelAndThinking(doc.data.model as string | undefined, doc.data.thinking as string | undefined, modelRegistry);
  const base: Omit<FileOperationPlan, "preview" | "fingerprint"> = {
    kind: "file",
    operation,
    action,
    env,
    target,
    ...(content !== undefined ? { content } : {}),
    oldContent: disk.raw,
    expectedVersion: disk.version,
    expectedRaw: disk.raw,
    validation: {
      policy: "legacy",
      roleName: target.roleName,
      extensionTools: extensionToolNamesForRole(target.roleName, env),
    },
  };
  const fingerprint = filePlanFingerprint(base, {
    modelStatus: capability.model.status,
    thinkingStatus: capability.thinking.status,
    supportedThinking: capability.thinking.supportedThinking,
  });
  const summaryLines = [
    ...summary,
    t(`Enabled: ${currentlyEnabled} → ${enabled}`, `启用状态：${currentlyEnabled} → ${enabled}`),
    action === "delete"
      ? t("Pure disabled Built-in stub will be deleted (protected version-checked delete) to restore the Built-in definition.", "将删除纯停用内置存根（带版本保护的删除）以恢复内置定义。")
      : t("Only the YAML enabled key is structurally updated; other fields, comments, BOM/newlines and body bytes are preserved.", "仅结构化更新 YAML 的 enabled 键；其他字段、注释、BOM/换行和正文字节均保留。"),
  ];
  const preview = createPreviewModel({
    operation: enabled ? t("enable", "启用") : t("disable", "停用"),
    roleName: target.roleName,
    targetLabel: t(`${displayRoleScope(target.scope)} — ${target.path}`, `${displayRoleScope(target.scope)} — ${target.path}`),
    summaryLines,
    oldContent: disk.raw,
    newContent: content,
    deleted: action === "delete",
    canSave: true,
    requiresUnverifiedConfirm: false,
    blockingErrors: [],
    warnings: capability.diagnostics.filter((d) => d.severity === "warning").map((d) => d.message),
    fingerprint,
  });
  return { plan: { ...base, preview, fingerprint } };
}

export async function prepareDeleteResetPlan(input: {
  env: RoleEnvironment;
  target: RoleTarget;
  operation: "delete" | "reset";
  modelRegistry?: ModelRegistry;
}): Promise<{ plan?: FileOperationPlan; error?: string }> {
  const { env, target, operation, modelRegistry } = input;
  if (!target.path) return { error: t("Built-in definitions cannot be deleted directly.", "内置定义不能直接删除。") };
  if (target.scope === "project" && !env.projectTrusted) {
    return { error: t("Project is not trusted; project role files cannot be deleted.", "项目未受信任；无法删除项目角色文件。") };
  }
  if (operation === "reset" && !target.hasBuiltin) {
    return { error: t("Reset applies only to overrides of Built-in roles.", "重置仅适用于内置角色的覆盖副本。") };
  }
  let disk: { raw: string; version: string };
  try {
    disk = await readRoleFile(env, target);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  const { selected, active } = await findViewsForTarget(env, target, modelRegistry);
  const snapshot = await loadAllViews(env, modelRegistry);
  const predicted = predictedEffectiveAfterDelete(target, snapshot);
  const summary = [
    ...viewSummaryLines(selected, active, target),
    t(`Action: delete only the selected ${displayRoleScope(target.scope)} copy (${target.path}). Other copies are not modified.`, `操作：仅删除所选的 ${displayRoleScope(target.scope)} 副本（${target.path}）。其他副本不受影响。`),
    t(`Expected effective source after deletion: ${predicted}`, `删除后预期生效来源：${predicted}`),
    t("Reload will verify the actual effective source and report it separately in the receipt.", "重新加载会核实实际生效来源，并在回执中单独报告。"),
  ];
  const capability = evaluateModelAndThinking(
    selected?.config?.model,
    selected?.config?.thinking,
    modelRegistry,
  );
  const base: Omit<FileOperationPlan, "preview" | "fingerprint"> = {
    kind: "file",
    operation,
    action: "delete",
    env,
    target,
    oldContent: disk.raw,
    expectedVersion: disk.version,
    expectedRaw: disk.raw,
  };
  const fingerprint = filePlanFingerprint(base, {
    modelStatus: capability.model.status,
    thinkingStatus: capability.thinking.status,
  });
  const preview = createPreviewModel({
    operation: operation === "reset" ? t("reset override (delete selected copy)", "重置覆盖（删除所选副本）") : t("delete role copy", "删除角色副本"),
    roleName: target.roleName,
    targetLabel: t(`${displayRoleScope(target.scope)} — ${target.path}`, `${displayRoleScope(target.scope)} — ${target.path}`),
    summaryLines: summary,
    oldContent: disk.raw,
    newContent: undefined,
    deleted: true,
    canSave: true,
    requiresUnverifiedConfirm: false,
    blockingErrors: [],
    warnings: target.hasBuiltin ? [] : [t("Role is custom; after deletion no Built-in fallback exists.", "此角色为自定义角色；删除后没有内置回退。")],
    fingerprint,
  });
  return { plan: { ...base, preview, fingerprint } };
}

async function loadAllViews(env: RoleEnvironment, modelRegistry?: ModelRegistry): Promise<RoleEffectiveView[]> {
  const { listRoleTargets } = await import("../forge/pool/role-target.js");
  const { buildRoleEffectiveViews } = await import("../forge/pool/role-effective.js");
  return buildRoleEffectiveViews(env, modelRegistry, listRoleTargets(env));
}

/** Prepare a built-in disable stub targeting a specific writable scope. */
export async function prepareBuiltinDisablePlan(input: {
  env: RoleEnvironment;
  roleName: string;
  scope: "project" | "global";
  modelRegistry?: ModelRegistry;
}): Promise<{ plan?: FileOperationPlan; error?: string }> {
  const { resolveRoleTarget, findBuiltinRole } = await import("../forge/pool/role-target.js");
  const builtin = findBuiltinRole(input.roleName);
  if (!builtin) return { error: t(`Built-in role "${input.roleName}" not found.`, `未找到内置角色「${input.roleName}」。`) };
  const target = resolveRoleTarget(input.env, builtin.name, input.scope);
  if (target.exists) {
    // Existing override: use normal structured disable on that exact target.
    const prepared = await prepareEnableDisablePlan({
      env: input.env,
      target,
      enabled: false,
      modelRegistry: input.modelRegistry,
    });
    if (prepared.error) return { error: prepared.error };
    if (prepared.plan) return { plan: prepared.plan };
    return { error: t("Role is already disabled.", "角色已停用。") };
  }
  if (input.scope === "project" && !input.env.projectTrusted) {
    return { error: t("Project is not trusted; cannot create a project disabled stub.", "项目未受信任；无法创建项目的停用存根。") };
  }
  const content = "---\nenabled: false\n---\n";
  const capability = evaluateModelAndThinking(builtin.config.model, builtin.config.thinking, input.modelRegistry);
  const base = {
    kind: "file" as const,
    operation: "disable" as const,
    action: "create-stub" as const,
    env: input.env,
    target,
    content,
    validation: { policy: "stub" as const, roleName: builtin.name },
  };
  const fingerprint = filePlanFingerprint(base, {
    modelStatus: capability.model.status,
    thinkingStatus: capability.thinking.status,
  });
  const { selected, active } = await findViewsForTarget(input.env, target, input.modelRegistry);
  const preview = createPreviewModel({
    operation: t("disable (create disabled stub)", "停用（创建停用存根）"),
    roleName: builtin.name,
    targetLabel: t(`${displayRoleScope(input.scope)} — ${target.path}`, `${displayRoleScope(input.scope)} — ${target.path}`),
    summaryLines: [
      ...viewSummaryLines(selected, active, target),
      t(`Create a pure enabled:false stub for Built-in "${builtin.name}" in ${displayRoleScope(input.scope)}.`, `在 ${displayRoleScope(input.scope)} 中为内置角色「${builtin.name}」创建纯 enabled:false 存根。`),
      t("No existing role file is overwritten; create is exclusive and rejects a concurrent same-name file.", "不会覆盖任何现有角色文件；创建具有排他性，会拒绝并发的同名文件。"),
    ],
    oldContent: undefined,
    newContent: content,
    canSave: true,
    requiresUnverifiedConfirm: false,
    blockingErrors: [],
    warnings: [],
    fingerprint,
  });
  return { plan: { ...base, preview, fingerprint } };
}

export function prepareDraftOrFilePreview(plan: FileOperationPlan): PreviewModel {
  return plan.preview;
}

const submittedFilePlans = new Map<string, Promise<SubmitDraftOutcome>>();

export function resetSubmittedFilePlansForTests(): void {
  submittedFilePlans.clear();
}

export function submitFilePlan(plan: FileOperationPlan, options: {
  modelRegistry?: ModelRegistry;
  currentEnv?: RoleEnvironment;
} = {}): Promise<SubmitDraftOutcome> {
  const existing = submittedFilePlans.get(plan.fingerprint);
  if (existing) return existing;
  const promise = (async (): Promise<SubmitDraftOutcome> => {
    try {
      if (plan.action === "noop") {
        throw new Error(t("No change is needed; no file operation was performed.", "无需更改；未执行文件操作。"));
      }
      if (options.currentEnv) {
        const changed = contextChanged(plan.env, options.currentEnv);
        if (changed) throw new RolePreviewStaleError(changed);
      }
      let result;
      if (plan.action === "update") {
        if (!plan.content || !plan.expectedVersion) throw new Error(t("File update plan is incomplete.", "文件更新方案不完整。"));
        result = await updateRoleFile({
          env: plan.env,
          target: plan.target,
          expectedVersion: plan.expectedVersion,
          expectedRaw: plan.expectedRaw,
          content: plan.content,
          validation: plan.validation ?? {
            policy: "legacy",
            roleName: plan.target.roleName,
            extensionTools: extensionToolNamesForRole(plan.target.roleName, plan.env),
          },
        });
      } else if (plan.action === "create-stub") {
        if (!plan.content) throw new Error(t("Stub create plan is incomplete.", "存根创建方案不完整。"));
        result = await createRoleFile({
          env: plan.env,
          target: plan.target,
          content: plan.content,
          validation: plan.validation ?? { policy: "stub", roleName: plan.target.roleName },
        });
      } else if (plan.action === "delete") {
        if (!plan.expectedVersion) throw new Error(t("Delete plan has no expected version.", "删除方案缺少预期版本。"));
        result = await deleteRoleFile({
          env: plan.env,
          target: plan.target,
          expectedVersion: plan.expectedVersion,
        });
      } else {
        throw new Error(t(`Unsupported file plan action: ${plan.action}`, `不支持的文件方案操作：${plan.action}`));
      }
      const receipt = await buildRoleSaveReceipt({
        operation: plan.operation,
        env: plan.env,
        target: plan.target,
        fileStatus: result.status === "noop" ? "noop" : result.status === "deleted" ? "deleted" : "saved",
        ...(result.version ? { fileVersion: result.version } : {}),
        ...(result.bytes !== undefined ? { fileBytes: result.bytes } : {}),
        deleted: result.status === "deleted",
        modelRegistry: options.modelRegistry,
      });
      return { ok: true as const, receipt, fileStatus: result.status === "noop" ? "noop" : "saved" };
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      if (err instanceof RoleStoreError) {
        const conflict =
          err.code === "version-conflict" || err.code === "exists" || err.code === "path-redirected" || err.code === "trust-changed"
            ? {
                code: err.code,
                ...(err.currentRaw !== undefined ? { currentRaw: err.currentRaw } : {}),
                ...(err.currentVersion ? { currentVersion: err.currentVersion } : {}),
              }
            : undefined;
        return { ok: false as const, error: err, ...(conflict ? { conflict } : {}) };
      }
      return { ok: false as const, error: err };
    }
  })();
  submittedFilePlans.set(plan.fingerprint, promise);
  void promise.then((outcome) => {
    if (!outcome.ok && submittedFilePlans.get(plan.fingerprint) === promise) {
      submittedFilePlans.delete(plan.fingerprint);
    }
  });
  return promise;
}

export async function previewAndSubmitFilePlan(input: {
  ctx: Parameters<typeof showRolePreview>[0];
  plan: FileOperationPlan;
  modelRegistry?: ModelRegistry;
  currentEnv: () => RoleEnvironment;
}): Promise<SubmitDraftOutcome | undefined> {
  if (isExplicitNonTui(input.ctx as any)) {
    notifyNativeTuiOnly(input.ctx as any, t("Role file operation preview and confirmation", "角色文件操作预览与确认"));
    return undefined;
  }
  const result = await showRolePreview(input.ctx, input.plan.preview);
  if (!result || result.action !== "confirm") return undefined;
  return await submitFilePlan(input.plan, {
    modelRegistry: input.modelRegistry,
    currentEnv: input.currentEnv(),
  });
}

// ---------------------------------------------------------------------------
// Conflict recovery (draft)
// ---------------------------------------------------------------------------

export type ConflictResolution =
  | { action: "back"; draft: RoleDraft }
  | { action: "reloaded"; draft: RoleDraft }
  | { action: "merged"; draft: RoleDraft }
  | { action: "discard"; draft: RoleDraft }
  | { action: "open-existing"; target: RoleTarget }
  | { action: "retry-preview"; draft: RoleDraft };

export async function showConflictRecovery(input: {
  ctx: Parameters<typeof showRolePreview>[0];
  draft: RoleDraft;
  error: Error;
  conflict?: { currentRaw?: string; currentVersion?: string; code: string };
  modelRegistry?: ModelRegistry;
}): Promise<ConflictResolution> {
  const { ctx, draft, error, conflict, modelRegistry } = input;
  if (isExplicitNonTui(ctx as any)) {
    notifyNativeTuiOnly(ctx as any, t("Conflict diff review and recovery", "冲突差异查看与恢复"));
    return { action: "back", draft };
  }
  // Determine latest disk content (prefer the conflict snapshot, then a safe read).
  let currentRaw = conflict?.currentRaw;
  let currentVersion = conflict?.currentVersion;
  if (currentRaw === undefined && draft.target.path) {
    try {
      const disk = await readRoleFile(draft.env, draft.target);
      currentRaw = disk.raw;
      currentVersion = disk.version;
    } catch {
      // Missing file or unsafe path: handled as create/delete conflict below.
    }
  }
  for (;;) {
    const isCreateConflict = draft.operation === "create" || draft.operation === "eject" || conflict?.code === "exists";
    const title = t(
      `Conflict — ${draft.fields.name || draft.target.roleName}\n${error.message}\nBaseline: ${draft.base ? `${draft.base.version.slice(0, 12)} (${draft.base.raw.length} chars)` : "no file"}  Disk: ${currentVersion ? `${currentVersion.slice(0, 12)} (${currentRaw?.length ?? 0} chars)` : currentRaw !== undefined ? `${currentRaw.length} chars` : "missing"}  Draft: ${(renderDraftCandidateSafe(draft).length)} chars${currentVersion && draft.base?.version === currentVersion ? " (matches baseline)" : " (differs)"}`,
      `冲突 — ${draft.fields.name || draft.target.roleName}\n${error.message}\n基线：${draft.base ? `${draft.base.version.slice(0, 12)}（${draft.base.raw.length} 字符）` : "无文件"}  磁盘：${currentVersion ? `${currentVersion.slice(0, 12)}（${currentRaw?.length ?? 0} 字符）` : currentRaw !== undefined ? `${currentRaw.length} 字符` : "缺失"}  草稿：${(renderDraftCandidateSafe(draft).length)} 字符${currentVersion && draft.base?.version === currentVersion ? "（与基线一致）" : "（不同）"}`,
    );
    const actions = new Map<string, "back" | "open-existing" | "view" | "reload" | "merge" | "discard">();
    const add = (label: string, action: "back" | "open-existing" | "view" | "reload" | "merge" | "discard") => {
      if (actions.has(label)) return;
      actions.set(label, action);
    };
    const options: string[] = [];
    const push = (label: string, action: "back" | "open-existing" | "view" | "reload" | "merge" | "discard") => {
      add(label, action);
      options.push(label);
    };
    if (isCreateConflict) {
      push(t("Return to editor (change name or fields)", "返回编辑器（更改名称或字段）"), "back");
      if (currentRaw !== undefined) push(t("Open existing role copy", "打开现有角色副本"), "open-existing");
      push(t("View differences", "查看差异"), "view");
      push(t("Discard draft and reload", "放弃草稿并重新加载"), "discard");
    } else {
      push(t("Return to editor", "返回编辑器"), "back");
      push(t("Reload disk and review my changes", "重新加载磁盘并检查我的更改"), "reload");
      push(t("Manual merge (base is latest disk)", "手动合并（基线为最新磁盘版本）"), "merge");
      push(t("View baseline / disk / draft differences", "查看基线 / 磁盘 / 草稿差异"), "view");
      push(t("Discard my draft and reload", "放弃我的草稿并重新加载"), "discard");
    }
    const choice = await ctx.ui.select(title, options);
    if (!choice) return { action: "back", draft };
    const action = actions.get(choice);
    if (!action || action === "back") return { action: "back", draft };
    if (action === "open-existing" && currentRaw !== undefined) {
      const { resolveRoleTarget } = await import("../forge/pool/role-target.js");
      const fresh = resolveRoleTarget(draft.env, draft.target.roleName, draft.target.scope, { path: draft.target.path });
      return { action: "open-existing", target: fresh };
    }
    if (action === "view") {
      await showConflictCompare(ctx, draft, currentRaw, currentVersion);
      continue;
    }
    if (action === "reload") {
      if (currentRaw === undefined) {
        ctx.ui.notify(t("Disk file no longer exists; cannot reload. Use Manual merge or discard.", "磁盘文件已不存在；无法重新加载。请使用手动合并或放弃。"), "warning");
        continue;
      }
      const latestDoc = parseRoleDocument(currentRaw);
      if (!latestDoc.valid) {
        ctx.ui.notify(t(
          `Disk version is not parseable (${latestDoc.diagnostics.map((d) => d.message).join("; ")}); nothing was overwritten. Use manual merge or discard.`,
          `磁盘版本无法解析（${latestDoc.diagnostics.map((d) => d.message).join("; ")}）；未覆盖任何内容。请使用手动合并或放弃。`,
        ), "warning");
        continue;
      }
      const { resolveRoleTarget } = await import("../forge/pool/role-target.js");
      const latestTarget = { ...resolveRoleTarget(draft.env, draft.target.roleName, draft.target.scope, { path: draft.target.path }), version: currentVersion ?? "unknown", exists: true };
      const reloaded = rebaseDraftOntoLatest(draft, { raw: currentRaw, version: currentVersion ?? "unknown", document: latestDoc }, modelRegistry);
      reloaded.target = { ...reloaded.target, version: latestTarget.version, exists: latestTarget.exists };
      clearDraftConflict(reloaded);
      return { action: "reloaded", draft: reloaded };
    }
    if (action === "merge") {
      if (currentRaw === undefined) {
        ctx.ui.notify(t("Disk file is missing; manual merge requires the latest disk version.", "磁盘文件缺失；手动合并需要最新磁盘版本。"), "warning");
        continue;
      }
      const latestDoc = parseRoleDocument(currentRaw);
      if (!latestDoc.valid) {
        ctx.ui.notify(t("Disk version has parse errors; fix it in an external editor or discard/reload before merging.", "磁盘版本存在解析错误；合并前请在外部编辑器中修复，或放弃/重新加载。"), "warning");
        continue;
      }
      const titleNote = t(
        `Manual merge — base is the latest disk version (${currentRaw.length} chars). Your draft is preserved in memory. Include every change you want to keep, then save the merged text.`,
        `手动合并 — 基线为最新磁盘版本（${currentRaw.length} 字符）。你的草稿保留在内存中。请包含所有要保留的更改，然后保存合并后的文本。`,
      );
      const merged = await ctx.ui.editor(titleNote, currentRaw);
      if (merged === undefined) continue;
      const { resolveRoleTarget } = await import("../forge/pool/role-target.js");
      const latestTarget = resolveRoleTarget(draft.env, draft.target.roleName, draft.target.scope, { path: draft.target.path });
      const latest = { raw: currentRaw, version: currentVersion ?? latestTarget.version ?? "unknown", document: latestDoc };
      const rebased = rebaseDraftForManualMerge(draft, latest, merged, modelRegistry);
      rebased.draft.target = { ...rebased.draft.target, version: latest.version, exists: true };
      if (!rebased.accepted) {
        ctx.ui.notify(t(
          `Merged text has errors: ${rebased.diagnostics.map((d) => d.message).join("; ")}. Return to the editor to repair or discard.`,
          `合并后的文本有错误：${rebased.diagnostics.map((d) => d.message).join("; ")}。请返回编辑器修复或放弃。`,
        ), "warning");
        return { action: "merged", draft: rebased.draft };
      }
      return { action: "merged", draft: rebased.draft };
    }
    if (action === "discard") {
      return { action: "discard", draft: clearDraftConflict(draft) };
    }
  }
}

function renderDraftCandidateSafe(draft: RoleDraft): string {
  try {
    return renderDraftCandidate(draft).content;
  } catch {
    return draft.rawEdit?.text ?? draft.base?.raw ?? "";
  }
}

async function showConflictCompare(
  ctx: Parameters<typeof showRolePreview>[0],
  draft: RoleDraft,
  currentRaw: string | undefined,
  currentVersion: string | undefined,
): Promise<void> {
  const baseline = draft.base?.raw ?? t("(new role; no baseline file)", "（新角色；无基线文件）");
  const disk = currentRaw ?? t("(file no longer exists)", "（文件已不存在）");
  const candidate = renderDraftCandidateSafe(draft);
  const lines = [
    t(`Baseline (version ${draft.base?.version?.slice(0, 12) ?? "none"}, ${baseline.length} chars):`, `基线（版本 ${draft.base?.version?.slice(0, 12) ?? "无"}，${baseline.length} 字符）：`),
    ...baseline.split(/\r?\n/),
    "",
    t(`Disk latest (version ${currentVersion?.slice(0, 12) ?? "unknown"}, ${disk.length} chars):`, `磁盘最新（版本 ${currentVersion?.slice(0, 12) ?? "未知"}，${disk.length} 字符）：`),
    ...disk.split(/\r?\n/),
    "",
    t(`My draft candidate (${candidate.length} chars):`, `我的草稿候选项（${candidate.length} 字符）：`),
    ...candidate.split(/\r?\n/),
  ];
  const model = createPreviewModel({
    operation: t("conflict review (baseline / disk / draft)", "冲突查看（基线 / 磁盘 / 草稿）"),
    roleName: draft.fields.name || draft.target.roleName,
    targetLabel: t(`${displayRoleScope(draft.target.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}`, `${displayRoleScope(draft.target.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}`),
    summaryLines: [
      t("No write is offered from this view.", "此视图不提供写入操作。"),
      t(`Baseline chars: ${baseline.length}; disk chars: ${disk.length}; draft chars: ${candidate.length}.`, `基线字符：${baseline.length}；磁盘字符：${disk.length}；草稿字符：${candidate.length}。`),
      t("Return to the conflict menu to reload, manually merge, discard, or go back to the editor.", "返回冲突菜单以重新加载、手动合并、放弃，或回到编辑器。"),
    ],
    oldContent: baseline,
    newContent: lines.join("\n"),
    canSave: false,
    requiresUnverifiedConfirm: false,
    blockingErrors: [t("Conflict review is read-only; resolve via the conflict menu.", "冲突查看为只读；请通过冲突菜单解决。")],
    warnings: [],
    fingerprint: "conflict-review",
  });
  await showRolePreview(ctx, model);
}

/** Retry only the reload of a receipt through the same safe kernel. */
export async function retryReceipt(receipt: RoleSaveReceipt, env: RoleEnvironment, modelRegistry?: ModelRegistry): Promise<RoleSaveReceipt> {
  return retryRoleReload(receipt, env, modelRegistry);
}

export function parseCandidateForDisplay(draft: RoleDraft): string {
  try {
    return renderDraftCandidate(draft).content;
  } catch (error) {
    return t(`(candidate cannot render: ${error instanceof Error ? error.message : String(error)})`, `（候选项无法渲染：${error instanceof Error ? error.message : String(error)}）`);
  }
}

/** Advanced Markdown update helper shared by config page/test code. */
export function applyAdvancedMarkdown(
  draft: RoleDraft,
  raw: string,
  modelRegistry?: ModelRegistry,
): { draft: RoleDraft; accepted: boolean; diagnostics: unknown[] } {
  return setDraftRawEdit(draft, raw, { registry: modelRegistry });
}

export function parseDiskDocument(raw: string): RoleDocument {
  return parseRoleDocument(raw);
}
