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
  lines.push(`Editing copy: ${displayRoleScope(target.scope)}${target.path ? ` — ${target.path}` : " (embedded definition)"}`);
  if (selected) {
    lines.push(`Selected copy status: ${roleStatusLabel(selected)}${selected.enabled ? "" : " (disabled)"}${selected.shadowed && selected.shadowedBy ? ` — shadowed by ${displayRoleScope(selected.shadowedBy.scope)} ${selected.shadowedBy.path ?? ""}` : ""}`);
    lines.push(`Declared tools: ${selected.permissions.declaredToolsLabel}; effective tools: ${selected.permissions.effectiveTools.join(", ") || "none"}`);
    lines.push(`Extensions: ${selected.permissions.extensions === false ? "disabled" : selected.permissions.extensions === true ? "inherit all" : selected.permissions.extensions.join(", ")}; Skills: ${selected.permissions.skills === false ? "disabled" : selected.permissions.skills === true ? "inherit all" : selected.permissions.skills.join(", ")} (${selected.permissions.skillsStatus})`);
    for (const note of selected.permissions.notes) lines.push(`Note: ${note}`);
  }
  if (active) {
    lines.push(`Effective source: ${effectiveSourceLabel(active)} — ${roleStatusLabel(active)}${active.effectiveBlocked ? " (blocked: lower-priority copies do not silently take over)" : ""}`);
  } else {
    lines.push("Effective source: none currently loaded");
  }
  if (selected?.sourceDiagnostics.length) {
    for (const diagnostic of selected.sourceDiagnostics) lines.push(`Source: ${diagnostic}`);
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
    summaryLines.push(`Editing copy: ${displayRoleScope(draft.target.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}`);
    summaryLines.push(`Expected effective source after save: ${displayRoleScope(draft.target.scope)} copy (reload verifies actual)`);
  }
  const dirty = evaluation.dirtyFields.length
    ? evaluation.dirtyFields.join(", ")
    : draft.rawEdit
      ? "Advanced Markdown"
      : "no field changes";
  summaryLines.push(`Changed fields: ${dirty}${evaluation.noop ? " (no-op: candidate equals baseline)" : ""}`);
  if (evaluation.modelEvaluation) {
    summaryLines.push(
      `Model: ${evaluation.modelEvaluation.model.status}${evaluation.modelEvaluation.model.modelRef ? ` ${evaluation.modelEvaluation.model.modelRef}` : " (inherit)"} — ${evaluation.modelEvaluation.model.reason ?? "ok"}`,
    );
    summaryLines.push(
      `Thinking: ${evaluation.modelEvaluation.thinking.status}${evaluation.modelEvaluation.thinking.value ? ` ${evaluation.modelEvaluation.thinking.value}` : " (inherit)"}${evaluation.modelEvaluation.thinking.supportedThinking.length ? ` [supported: ${evaluation.modelEvaluation.thinking.supportedThinking.join(", ")}]` : ""}`,
    );
  }
  if (evaluation.permissions) {
    summaryLines.push(`Permissions preview: declared ${evaluation.permissions.declaredToolsLabel}; effective ${evaluation.permissions.effectiveTools.join(", ") || "none"}`);
    if (evaluation.permissions.skillsNote) summaryLines.push(`Skills: ${evaluation.permissions.skillsNote}`);
  }
  // Capability warnings are already folded into evaluation.warnings.
  const warnings = evaluation.warnings.map((w) => w.message);
  if (invalidRaw) {
    summaryLines.push("Advanced Markdown is invalid; the retained raw text is shown as the unsaved candidate for repair (saving blocked).");
  }
  const blockingErrors = evaluation.errors.map((e) => e.message);
  const preview = createPreviewModel({
    operation: draft.operation,
    roleName: draft.fields.name || "(unnamed)",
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
    return "Host working directory changed while editing; previous confirmation is stale.";
  }
  if (normalizePathForCompare(original.agentDir) !== normalizePathForCompare(current.agentDir)) {
    return "Global agent directory changed while editing; previous confirmation is stale.";
  }
  if (original.projectTrusted !== current.projectTrusted) {
    return "Project trust changed while editing; previous confirmation is stale.";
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
          "The draft, host context, target, capability, or baseline changed after preview; confirm the new preview before saving.",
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
          "Role target identity changed while editing; no file was written. Reload and review the draft.",
        );
      }
      if (freshTarget.issue) {
        throw new RolePreviewStaleError(
          `Target is not writable in the current host context: ${freshTarget.issue}`,
        );
      }
      const evaluation = initial.evaluation;
      if (!evaluation.canSave || !evaluation.content) {
        throw new Error(
          `Draft cannot be saved: ${evaluation.errors.map((e) => e.message).join("; ") || "no candidate content"}`,
        );
      }
      if (evaluation.requiresUnverifiedConfirm && !options.unverifiedConfirmed) {
        throw new RolePreviewStaleError(
          "Configuration is unverified (catalog unavailable); explicit unverified confirmation is required.",
        );
      }
      if (evaluation.errors.length > 0) {
        throw new Error(evaluation.errors.map((e) => e.message).join("; "));
      }
      if (draft.rawEdit && !draft.rawEdit.valid) {
        throw new Error(`Advanced Markdown has errors: ${draft.rawEdit.errors.join("; ")}`);
      }
      const content = evaluation.content;
      const validation: RoleValidationOptions =
        draft.operation === "create" || draft.operation === "eject"
          ? { policy: "create", roleName: draft.fields.name }
          : { policy: "legacy", roleName: draft.fields.name };
      let result;
      if (draft.operation === "create" || draft.operation === "eject") {
        result = await createRoleFile({
          env: currentEnv,
          target: freshTarget,
          content,
          validation,
        });
      } else if (draft.operation === "edit") {
        if (!draft.base) throw new Error("Edit draft is missing its baseline.");
        result = await updateRoleFile({
          env: currentEnv,
          target: freshTarget,
          expectedVersion: draft.base.version,
          expectedRaw: draft.base.raw,
          content,
          validation,
        });
      } else {
        throw new Error(`Unsupported draft operation: ${draft.operation}`);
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
  if (isExplicitNonTui(input.ctx as any)) {
    notifyNativeTuiOnly(input.ctx as any, "角色保存预览与确认");
    return { draft };
  }
  const frozenBase = draft.base?.raw;
  const previewEnv = input.currentEnv();
  const { selected, active } = await findViewsForTarget(previewEnv, draft.target, input.modelRegistry);
  const prepared = prepareDraftPreview(draft, input.modelRegistry, active, selected, previewEnv);
  if (!prepared.evaluation.canSave && prepared.preview.blockingErrors.length === 0) {
    prepared.preview.blockingErrors.push("Draft has validation errors.");
  }
  const result = await showRolePreview(input.ctx, prepared.preview);
  if (!result || result.action !== "confirm") {
    return { draft };
  }
  if (!result.unverifiedConfirmed && prepared.evaluation.requiresUnverifiedConfirm) {
    input.ctx.ui.notify("Unverified configuration requires explicit confirmation; nothing was written.", "warning");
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
  if (!fallback) return "none (no remaining role copy)";
  return `${displayRoleScope(fallback.target.scope)}${fallback.target.path ? ` — ${fallback.target.path}` : " (embedded definition)"}${fallback.enabled ? "" : " (disabled — will block)"}`;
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
        ? "Choose a Project or Global copy target to disable a Built-in role (or use the Built-in menu)."
        : "Role target has no writable path.",
    };
  }
  if (target.scope === "project" && !env.projectTrusted) {
    return { error: "Project is not trusted; project role files cannot be modified." };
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
    return { error: `Role document is invalid (${doc.diagnostics.map((d) => d.message).join("; ")}); repair it in Advanced Markdown.` };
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
    validation: { policy: "legacy", roleName: target.roleName },
  };
  const fingerprint = filePlanFingerprint(base, {
    modelStatus: capability.model.status,
    thinkingStatus: capability.thinking.status,
    supportedThinking: capability.thinking.supportedThinking,
  });
  const summaryLines = [
    ...summary,
    `Enabled: ${currentlyEnabled} → ${enabled}`,
    action === "delete"
      ? "Pure disabled Built-in stub will be deleted (protected version-checked delete) to restore the Built-in definition."
      : "Only the YAML enabled key is structurally updated; other fields, comments, BOM/newlines and body bytes are preserved.",
  ];
  const preview = createPreviewModel({
    operation: enabled ? "enable" : "disable",
    roleName: target.roleName,
    targetLabel: `${displayRoleScope(target.scope)} — ${target.path}`,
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
  if (!target.path) return { error: "Built-in definitions cannot be deleted directly." };
  if (target.scope === "project" && !env.projectTrusted) {
    return { error: "Project is not trusted; project role files cannot be deleted." };
  }
  if (operation === "reset" && !target.hasBuiltin) {
    return { error: "Reset applies only to overrides of Built-in roles." };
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
    `Action: delete only the selected ${displayRoleScope(target.scope)} copy (${target.path}). Other copies are not modified.`,
    `Expected effective source after deletion: ${predicted}`,
    "Reload will verify the actual effective source and report it separately in the receipt.",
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
    operation: operation === "reset" ? "reset override (delete selected copy)" : "delete role copy",
    roleName: target.roleName,
    targetLabel: `${displayRoleScope(target.scope)} — ${target.path}`,
    summaryLines: summary,
    oldContent: disk.raw,
    newContent: undefined,
    deleted: true,
    canSave: true,
    requiresUnverifiedConfirm: false,
    blockingErrors: [],
    warnings: target.hasBuiltin ? [] : ["Role is custom; after deletion no Built-in fallback exists."],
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
  if (!builtin) return { error: `Built-in role "${input.roleName}" not found.` };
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
    return { error: "Role is already disabled." };
  }
  if (input.scope === "project" && !input.env.projectTrusted) {
    return { error: "Project is not trusted; cannot create a project disabled stub." };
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
    operation: "disable (create disabled stub)",
    roleName: builtin.name,
    targetLabel: `${displayRoleScope(input.scope)} — ${target.path}`,
    summaryLines: [
      ...viewSummaryLines(selected, active, target),
      `Create a pure enabled:false stub for Built-in "${builtin.name}" in ${displayRoleScope(input.scope)}.`,
      "No existing role file is overwritten; create is exclusive and rejects a concurrent same-name file.",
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
        throw new Error("No change is needed; no file operation was performed.");
      }
      if (options.currentEnv) {
        const changed = contextChanged(plan.env, options.currentEnv);
        if (changed) throw new RolePreviewStaleError(changed);
      }
      let result;
      if (plan.action === "update") {
        if (!plan.content || !plan.expectedVersion) throw new Error("File update plan is incomplete.");
        result = await updateRoleFile({
          env: plan.env,
          target: plan.target,
          expectedVersion: plan.expectedVersion,
          expectedRaw: plan.expectedRaw,
          content: plan.content,
          validation: plan.validation ?? { policy: "legacy", roleName: plan.target.roleName },
        });
      } else if (plan.action === "create-stub") {
        if (!plan.content) throw new Error("Stub create plan is incomplete.");
        result = await createRoleFile({
          env: plan.env,
          target: plan.target,
          content: plan.content,
          validation: plan.validation ?? { policy: "stub", roleName: plan.target.roleName },
        });
      } else if (plan.action === "delete") {
        if (!plan.expectedVersion) throw new Error("Delete plan has no expected version.");
        result = await deleteRoleFile({
          env: plan.env,
          target: plan.target,
          expectedVersion: plan.expectedVersion,
        });
      } else {
        throw new Error(`Unsupported file plan action: ${plan.action}`);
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
    notifyNativeTuiOnly(input.ctx as any, "角色文件操作预览与确认");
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
    notifyNativeTuiOnly(ctx as any, "冲突差异查看与恢复");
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
    const title = `Conflict — ${draft.fields.name || draft.target.roleName}\n${error.message}\nBaseline: ${draft.base ? `${draft.base.version.slice(0, 12)} (${draft.base.raw.length} chars)` : "no file"}  Disk: ${currentVersion ? `${currentVersion.slice(0, 12)} (${currentRaw?.length ?? 0} chars)` : currentRaw !== undefined ? `${currentRaw.length} chars` : "missing"}  Draft: ${(renderDraftCandidateSafe(draft).length)} chars${currentVersion && draft.base?.version === currentVersion ? " (matches baseline)" : " (differs)"}`;
    const options = isCreateConflict
      ? [
          "Return to editor (change name or fields)",
          ...(currentRaw !== undefined ? ["Open existing role copy"] : []),
          "View differences",
          "Discard draft and reload",
        ]
      : [
          "Return to editor",
          "Reload disk and review my changes",
          "Manual merge (base is latest disk)",
          "View baseline / disk / draft differences",
          "Discard my draft and reload",
        ];
    const choice = await ctx.ui.select(title, options);
    if (!choice || choice === "Return to editor" || choice.startsWith("Return to editor")) {
      return { action: "back", draft };
    }
    if (choice === "Open existing role copy" && currentRaw !== undefined) {
      const { resolveRoleTarget } = await import("../forge/pool/role-target.js");
      const fresh = resolveRoleTarget(draft.env, draft.target.roleName, draft.target.scope, { path: draft.target.path });
      return { action: "open-existing", target: fresh };
    }
    if (choice === "View differences" || choice === "View baseline / disk / draft differences") {
      await showConflictCompare(ctx, draft, currentRaw, currentVersion);
      continue;
    }
    if (choice === "Reload disk and review my changes") {
      if (currentRaw === undefined) {
        ctx.ui.notify("Disk file no longer exists; cannot reload. Use Manual merge or discard.", "warning");
        continue;
      }
      const latestDoc = parseRoleDocument(currentRaw);
      if (!latestDoc.valid) {
        ctx.ui.notify(`Disk version is not parseable (${latestDoc.diagnostics.map((d) => d.message).join("; ")}); nothing was overwritten. Use manual merge or discard.`, "warning");
        continue;
      }
      const { resolveRoleTarget } = await import("../forge/pool/role-target.js");
      const latestTarget = { ...resolveRoleTarget(draft.env, draft.target.roleName, draft.target.scope, { path: draft.target.path }), version: currentVersion ?? "unknown", exists: true };
      const reloaded = rebaseDraftOntoLatest(draft, { raw: currentRaw, version: currentVersion ?? "unknown", document: latestDoc }, modelRegistry);
      reloaded.target = { ...reloaded.target, version: latestTarget.version, exists: latestTarget.exists };
      clearDraftConflict(reloaded);
      return { action: "reloaded", draft: reloaded };
    }
    if (choice === "Manual merge (base is latest disk)") {
      if (currentRaw === undefined) {
        ctx.ui.notify("Disk file is missing; manual merge requires the latest disk version.", "warning");
        continue;
      }
      const latestDoc = parseRoleDocument(currentRaw);
      if (!latestDoc.valid) {
        ctx.ui.notify("Disk version has parse errors; fix it in an external editor or discard/reload before merging.", "warning");
        continue;
      }
      const titleNote = `Manual merge — base is the latest disk version (${currentRaw.length} chars). Your draft is preserved in memory. Include every change you want to keep, then save the merged text.`;
      const merged = await ctx.ui.editor(titleNote, currentRaw);
      if (merged === undefined) continue;
      const { resolveRoleTarget } = await import("../forge/pool/role-target.js");
      const latestTarget = resolveRoleTarget(draft.env, draft.target.roleName, draft.target.scope, { path: draft.target.path });
      const latest = { raw: currentRaw, version: currentVersion ?? latestTarget.version ?? "unknown", document: latestDoc };
      const rebased = rebaseDraftForManualMerge(draft, latest, merged, modelRegistry);
      rebased.draft.target = { ...rebased.draft.target, version: latest.version, exists: true };
      if (!rebased.accepted) {
        ctx.ui.notify(`Merged text has errors: ${rebased.diagnostics.map((d) => d.message).join("; ")}. Return to the editor to repair or discard.`, "warning");
        return { action: "merged", draft: rebased.draft };
      }
      return { action: "merged", draft: rebased.draft };
    }
    if (choice === "Discard draft and reload" || choice === "Discard my draft and reload") {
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
  const baseline = draft.base?.raw ?? "(new role; no baseline file)";
  const disk = currentRaw ?? "(file no longer exists)";
  const candidate = renderDraftCandidateSafe(draft);
  const lines = [
    `Baseline (version ${draft.base?.version?.slice(0, 12) ?? "none"}, ${baseline.length} chars):`,
    ...baseline.split(/\r?\n/),
    "",
    `Disk latest (version ${currentVersion?.slice(0, 12) ?? "unknown"}, ${disk.length} chars):`,
    ...disk.split(/\r?\n/),
    "",
    `My draft candidate (${candidate.length} chars):`,
    ...candidate.split(/\r?\n/),
  ];
  const model = createPreviewModel({
    operation: "conflict review (baseline / disk / draft)",
    roleName: draft.fields.name || draft.target.roleName,
    targetLabel: `${displayRoleScope(draft.target.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}`,
    summaryLines: [
      "No write is offered from this view.",
      `Baseline chars: ${baseline.length}; disk chars: ${disk.length}; draft chars: ${candidate.length}.`,
      "Return to the conflict menu to reload, manually merge, discard, or go back to the editor.",
    ],
    oldContent: baseline,
    newContent: lines.join("\n"),
    canSave: false,
    requiresUnverifiedConfirm: false,
    blockingErrors: ["Conflict review is read-only; resolve via the conflict menu."],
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
    return `(candidate cannot render: ${error instanceof Error ? error.message : String(error)})`;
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
