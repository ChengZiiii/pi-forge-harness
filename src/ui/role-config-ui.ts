/**
 * Interactive role configuration controller (native menus/inputs + custom
 * list/multi-select/preview/conflict components). All writes go through the
 * draft/store plan submission in role-operations.ts.
 */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { READ_ONLY_TOOLS } from "../readonly-helpers.js";
import type { ModelRegistry } from "../model-resolver.js";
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
  roleStatusLabel,
  type RoleEffectiveView,
} from "../forge/pool/role-effective.js";
import {
  formatRoleReceipt,
  retryRoleReload,
  type RoleSaveReceipt,
} from "../forge/pool/role-receipt.js";
import {
  evaluateModel,
  evaluateModelAndThinking,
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
  if (tools.mode === "default") return "default (all built-in tools)";
  if (tools.mode === "none") return "none";
  return tools.names.length ? tools.names.join(", ") : "none";
}

export function permissionLabel(permission: DraftPermission): string {
  if (permission.mode === "inherit") return "inherit";
  if (permission.mode === "disabled") return "disabled (false)";
  return permission.names.length ? permission.names.join(", ") : "disabled (false)";
}

function promptPreview(text: string, max = 44): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "(empty)";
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

export function configHeaderLines(
  draft: RoleDraft,
  evaluation: ReturnType<typeof evaluateDraft>,
  selectedView?: RoleEffectiveView,
  activeView?: RoleEffectiveView,
  compact = false,
  dimensions?: TerminalDimensions,
): string[] {
  const name = draft.fields.name || "(unnamed)";
  const operationSuffix = draft.operation === "create" || draft.operation === "eject"
    ? ` (${draft.operation === "eject" ? "eject override" : "new role"})`
    : "";
  const modified = `${evaluation.dirty ? "yes" : "no"}${evaluation.noop ? " (no-op: matches baseline)" : ""}`;
  const shadowText = (view?: RoleEffectiveView) => view?.shadowed
    ? ` · shadowed by ${view.shadowedBy ? displayRoleScope(view.shadowedBy.scope) : "a higher-priority copy"}`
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
      ? `${roleStatusLabel(selectedView)}${selectedView.enabled ? "" : " (disabled)"}${shadowText(selectedView)}`
      : draft.target.exists
        ? "loaded separately"
        : "not created yet";
    const effective = activeView
      ? `${displayRoleScope(activeView.effectiveSource?.scope ?? activeView.target.scope)}${activeView.effectiveBlocked ? " blocked" : ""}`
      : "none";
    const diagnostics: string[] = [];
    if (evaluation.errors.length) diagnostics.push(`Errors: ${evaluation.errors.length}`);
    if (evaluation.warnings.length) diagnostics.push(`Warnings: ${evaluation.warnings.length}`);
    if (draft.conflict) diagnostics.push("CONFLICT");
    if (draft.rawEdit && !draft.rawEdit.valid) diagnostics.push("Markdown INVALID");
    const fullStatus = [`Selected: ${selected}`, `Effective: ${effective}`, ...diagnostics].join(" · ");
    const compactDiagnostics = diagnostics.map((part) => part.replace(/^Errors:/, "Err:").replace(/^Warnings:/, "Warn:"));
    const compactStatus = [`Sel: ${selected}`, `Eff: ${effective}`, ...compactDiagnostics].join(" · ");
    const statusLine = visibleWidth(fullStatus) <= width ? fullStatus : compactStatus;
    const modifiedShort = evaluation.dirty ? "yes" : evaluation.noop ? "no (no-op)" : "no";
    return [
      fitPlainLine(`Role configuration — ${name}`, width),
      fitPlainLine(`Editing: ${displayRoleScope(draft.scope)}${operationSuffix} · Modified: ${modifiedShort}`, width),
      fitPlainLine(statusLine, width),
    ];
  }
  if (compact) {
    // Narrow terminals (e.g. 60x24): keep the header short so selectable
    // options stay visible; full details remain in options/preview/summary.
    const lines: string[] = [`Role configuration — ${name}`];
    lines.push(`Editing: ${displayRoleScope(draft.scope)}${operationSuffix} · Modified: ${modified}`);
    lines.push(
      selectedView
        ? `Selected: ${roleStatusLabel(selectedView)}${selectedView.enabled ? "" : " (disabled)"}${shadowText(selectedView)}`
        : `Selected: ${draft.target.exists ? "loaded separately" : "not created yet"}`,
    );
    lines.push(
      activeView
        ? `Effective: ${effectiveSourceLabel(activeView)} — ${roleStatusLabel(activeView)}${activeView.effectiveBlocked ? " (blocked)" : ""}`
        : "Effective: none",
    );
    if (modelEval) {
      lines.push(`Model: ${draft.fields.model ?? "inherit (parent)"} — ${modelEval.model.status}`);
      lines.push(`Thinking: ${draft.fields.thinking ?? "inherit"} — ${modelEval.thinking.status}`);
    }
    if (p) {
      const ext = p.extensions === false ? "disabled" : p.extensions === true ? "inherit" : p.extensions.join(", ");
      const skills = p.skills === false ? "disabled" : p.skills === true ? "inherit" : p.skills.join(", ");
      lines.push(
        `Perms: tools ${p.declaredToolsLabel} → ${p.effectiveTools.join(", ") || "none"} · Ext ${ext} · Skills ${skills}`,
      );
    }
    lines.push(
      draft.rawEdit
        ? draft.rawEdit.valid
          ? "Advanced Markdown: valid"
          : "Advanced Markdown: INVALID"
        : "Advanced Markdown: not used",
    );
    if (evaluation.errors.length) {
      lines.push(`Errors (${evaluation.errors.length})`);
      for (const error of evaluation.errors) {
        lines.push(`  ERROR${error.field ? ` [${error.field}]` : ""} (${error.code}): ${error.message}`);
      }
    }
    if (evaluation.warnings.length) {
      lines.push(`Warnings / unverified (${evaluation.warnings.length})`);
      for (const warning of evaluation.warnings) {
        lines.push(`  WARN${warning.field ? ` [${warning.field}]` : ""} (${warning.code}): ${warning.message}`);
      }
    }
    if (draft.conflict) lines.push(`CONFLICT: ${draft.conflict.reason}`);
    return lines;
  }
  const lines: string[] = [];
  lines.push(`Role configuration — ${name}`);
  lines.push(
    `Editing: ${displayRoleScope(draft.scope)}${draft.target.path ? ` — ${draft.target.path}` : ""}${operationSuffix}`,
  );
  lines.push(
    `Modified: ${modified}`,
  );
  if (selectedView) {
    lines.push(
      `Selected copy: ${roleStatusLabel(selectedView)}${selectedView.enabled ? "" : " (disabled)"}${shadowText(selectedView)}`,
    );
  } else {
    lines.push(`Selected copy: ${draft.target.exists ? "loaded in registry separately" : "not created yet"}`);
  }
  if (activeView) {
    lines.push(
      `Effective source: ${effectiveSourceLabel(activeView)} — ${roleStatusLabel(activeView)}${activeView.effectiveBlocked ? " (blocked; lower-priority copies are not silently substituted)" : ""}`,
    );
  } else {
    lines.push("Effective source: none (no loaded copy for this name)");
  }
  if (modelEval) {
    lines.push(
      `Model: ${draft.fields.model ?? "inherit (parent)"} — ${modelEval.model.status}${modelEval.model.reason ? ` (${modelEval.model.reason})` : ""}`,
    );
    lines.push(
      `Thinking: ${draft.fields.thinking ?? "inherit"} — ${modelEval.thinking.status}${modelEval.thinking.supportedThinking.length ? ` [supported: ${modelEval.thinking.supportedThinking.join(", ")}]` : ""}${modelEval.thinking.reason ? ` (${modelEval.thinking.reason})` : ""}`,
    );
  }
  if (p) {
    lines.push(
      `Permissions: declared tools ${p.declaredToolsLabel} · effective ${p.effectiveTools.join(", ") || "none"} · Extensions ${p.extensions === false ? "disabled" : p.extensions === true ? "inherit all" : p.extensions.join(", ")} · Skills ${p.skills === false ? "disabled" : p.skills === true ? "inherit all" : p.skills.join(", ")} (${p.skillsStatus})`,
    );
    for (const note of p.notes) lines.push(`  · ${note}`);
    if (p.skillsNote) lines.push(`  · Skills note: ${p.skillsNote}`);
  }
  if (draft.rawEdit) {
    lines.push(
      draft.rawEdit.valid
        ? "Advanced Markdown: valid (authoritative for this shared draft)"
        : `Advanced Markdown: INVALID (${draft.rawEdit.errors.join("; ")}); text retained for repair and structured edits are blocked until fixed or discarded.`,
    );
  } else {
    lines.push("Advanced Markdown: not used (structured fields serialized onto preserved baseline)");
  }
  if (evaluation.errors.length) {
    lines.push(`Errors (${evaluation.errors.length}):`);
    for (const error of evaluation.errors) {
      lines.push(`  ERROR${error.field ? ` [${error.field}]` : ""} (${error.code}): ${error.message}`);
    }
  }
  if (evaluation.warnings.length) {
    lines.push(`Warnings / unverified (${evaluation.warnings.length}):`);
    for (const warning of evaluation.warnings) {
      lines.push(`  WARN${warning.field ? ` [${warning.field}]` : ""} (${warning.code}): ${warning.message}`);
    }
  }
  if (draft.conflict) {
    lines.push(`CONFLICT: ${draft.conflict.reason} (disk version ${draft.conflict.currentVersion?.slice(0, 12) ?? "unknown"})`);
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
  extensions: "Permissions · Extensions",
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
  compact?: boolean;
  maxWidth?: number;
}

export function buildConfigOptionEntries(
  draft: RoleDraft,
  evaluation: ReturnType<typeof evaluateDraft>,
  enabled: boolean,
  layout: ConfigOptionLayout = {},
): ConfigOptionEntry[] {
  const rawState = draft.rawEdit
    ? draft.rawEdit.valid
      ? "valid; open to edit"
      : "INVALID — open to repair"
    : "open advanced editor";
  const preview = `${CONFIG_OPTION.preview}${evaluation.canSave ? "" : " (blocked — review errors)"}`;
  if (layout.compact) {
    const maxWidth = Math.max(16, layout.maxWidth ?? 54);
    const fit = (label: string) => fitPlainLine(label, maxWidth);
    const entries: ConfigOptionEntry[] = [
      { key: CONFIG_OPTION.name, label: `Identity: Name — ${draft.fields.name || "(required)"}` },
      { key: CONFIG_OPTION.description, label: `Identity: Description — ${promptPreview(draft.fields.description, 28)}` },
      { key: CONFIG_OPTION.displayName, label: `Identity: Display name — ${draft.fields.displayName ?? "(inherit)"}` },
      { key: CONFIG_OPTION.model, label: `Model: Model — ${draft.fields.model ?? "inherit (parent)"}` },
      { key: CONFIG_OPTION.thinking, label: `Model: Thinking — ${draft.fields.thinking ?? "inherit"}` },
      { key: CONFIG_OPTION.tools, label: `Permissions: Tools — ${toolsLabel(draft.fields.tools)}` },
      { key: CONFIG_OPTION.extensions, label: `Permissions: Extensions — ${permissionLabel(draft.fields.extensions)}` },
      { key: CONFIG_OPTION.skills, label: `Permissions: Skills — ${permissionLabel(draft.fields.skills)}` },
      { key: CONFIG_OPTION.readOnlyPreset, label: "Permissions: Read-only preset (read, grep; ext off)" },
      { key: CONFIG_OPTION.promptMode, label: `Instructions: Prompt mode — ${draft.fields.promptMode}` },
      { key: CONFIG_OPTION.prompt, label: `Instructions: System prompt — ${draft.fields.prompt.trim() ? `${draft.fields.prompt.length} chars` : "(empty)"}` },
      { key: CONFIG_OPTION.maxTurns, label: `Instructions: Max turns — ${draft.fields.maxTurns === undefined ? "inherit" : String(draft.fields.maxTurns)}` },
      { key: CONFIG_OPTION.advanced, label: `Advanced: Raw Markdown — ${draft.rawEdit ? (draft.rawEdit.valid ? "valid" : "INVALID") : "not used"}` },
      { key: CONFIG_OPTION.preview, label: `${CONFIG_OPTION.preview}${evaluation.canSave ? "" : " (blocked)"}` },
    ];
    if (draft.base && draft.target.path) {
      entries.push({ key: CONFIG_OPTION.toggle, label: `${enabled ? "Disable" : "Enable"} this copy` });
      entries.push({ key: CONFIG_OPTION.deleteReset, label: "Delete / Reset this copy" });
    }
    entries.push({ key: CONFIG_OPTION.back, label: "Back" });
    return entries.map((entry) => ({ ...entry, label: fit(entry.label) }));
  }
  const entries: ConfigOptionEntry[] = [
    { key: CONFIG_OPTION.name, label: `${CONFIG_OPTION.name}: ${draft.fields.name || "(required)"}` },
    { key: CONFIG_OPTION.description, label: `${CONFIG_OPTION.description}: ${promptPreview(draft.fields.description)}` },
    { key: CONFIG_OPTION.displayName, label: `${CONFIG_OPTION.displayName}: ${draft.fields.displayName ?? "(inherit)"}` },
    { key: CONFIG_OPTION.model, label: `${CONFIG_OPTION.model}: ${draft.fields.model ?? "inherit (parent)"}` },
    { key: CONFIG_OPTION.thinking, label: `${CONFIG_OPTION.thinking}: ${draft.fields.thinking ?? "inherit"}` },
    { key: CONFIG_OPTION.tools, label: `${CONFIG_OPTION.tools}: ${toolsLabel(draft.fields.tools)}` },
    { key: CONFIG_OPTION.extensions, label: `${CONFIG_OPTION.extensions}: ${permissionLabel(draft.fields.extensions)}` },
    { key: CONFIG_OPTION.skills, label: `${CONFIG_OPTION.skills}: ${permissionLabel(draft.fields.skills)}` },
    { key: CONFIG_OPTION.readOnlyPreset, label: CONFIG_OPTION.readOnlyPreset },
    { key: CONFIG_OPTION.promptMode, label: `${CONFIG_OPTION.promptMode}: ${draft.fields.promptMode}` },
    { key: CONFIG_OPTION.prompt, label: `${CONFIG_OPTION.prompt}: ${draft.fields.prompt.trim() ? `${draft.fields.prompt.length} chars — ${promptPreview(draft.fields.prompt, 30)}` : "(empty)"}` },
    { key: CONFIG_OPTION.maxTurns, label: `${CONFIG_OPTION.maxTurns}: ${draft.fields.maxTurns === undefined ? "inherit" : String(draft.fields.maxTurns)}` },
    { key: CONFIG_OPTION.advanced, label: `${CONFIG_OPTION.advanced}: ${rawState}` },
    { key: CONFIG_OPTION.preview, label: preview },
  ];
  if (draft.base && draft.target.path) {
    entries.push({ key: CONFIG_OPTION.toggle, label: `${CONFIG_OPTION.toggle}: ${enabled ? "Disable selected copy" : "Enable selected copy"}` });
    entries.push({ key: CONFIG_OPTION.deleteReset, label: CONFIG_OPTION.deleteReset });
  }
  entries.push({ key: CONFIG_OPTION.back, label: CONFIG_OPTION.back });
  return entries;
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
      notifyDiagnostics(ctx, result.diagnostics, "Invalid value; draft unchanged. Fix and try again or press Esc.");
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
  registry?: ModelRegistry,
): Promise<RoleDraft | undefined> {
  const modelEval = evaluateModel(draft.fields.model, registry);
  for (;;) {
    const optionMap = new Map<string, string>();
    const inheritLabel = `inherit (parent reasoning)${draft.fields.thinking === undefined ? " ✓" : ""}`;
    optionMap.set(inheritLabel, "inherit");
    const options = [inheritLabel];
    for (const level of THINKING_LEVELS) {
      let status: string;
      if (modelEval.status === "available") {
        status = modelEval.supportedThinking.includes(level)
          ? "supported"
          : `unsupported — model supports: ${modelEval.supportedThinking.join(", ") || "none"}`;
      } else if (modelEval.status === "inherit") {
        status = "unverified without a fixed model (depends on inherited model at dispatch)";
      } else if (modelEval.status === "unverified") {
        status = "unverified — model capability unavailable";
      } else {
        status = `unverified — fixed model ${modelEval.status}`;
      }
      const label = `${level === "off" ? "off (disable reasoning)" : level} — ${status}${draft.fields.thinking === level ? " ✓" : ""}`;
      options.push(label);
      optionMap.set(label, level);
    }
    const title = `Thinking level — model ${draft.fields.model ?? "inherit (parent)"} (${modelEval.status})`;
    const choice = await ctx.ui.select(title, options);
    if (!choice) return undefined;
    const level = optionMap.get(choice);
    if (!level) return undefined;
    const result = setDraftField(draft, "thinking", level, { registry });
    if (!result.accepted) {
      notifyDiagnostics(ctx, result.diagnostics, "Thinking level is not valid for the selected model; draft unchanged.");
      continue;
    }
    if (result.draft.capability?.needsUnverifiedConfirm) {
      ctx.ui.notify(
        `Thinking "${level === "inherit" ? "inherit" : level}" is unverified in this host context; saving will require explicit unverified confirmation.`,
        "warning",
      );
    }
    return result.draft;
  }
}

async function editModelField(
  ctx: ExtensionCommandContext,
  draft: RoleDraft,
  registry?: ModelRegistry,
): Promise<RoleDraft | undefined> {
  let registryError: string | undefined;
  const availableKeys = new Set<string>();
  const byProvider = new Map<string, Array<{ ref: string; id: string; available: boolean; reasoning?: boolean }>>();
  try {
    const available = registry?.getAvailable?.() ?? [];
    const all = registry?.getAll?.() ?? [];
    for (const model of available) {
      const ref = `${model.provider}/${model.id}`;
      availableKeys.add(ref);
    }
    const seen = new Set<string>();
    for (const model of [...available, ...all]) {
      const ref = `${model.provider}/${model.id}`;
      if (seen.has(ref)) continue;
      seen.add(ref);
      const list = byProvider.get(model.provider) ?? [];
      const reasoning = (model as { reasoning?: boolean }).reasoning;
      list.push({
        ref,
        id: model.id,
        available: availableKeys.has(ref),
        ...(reasoning !== undefined ? { reasoning } : {}),
      });
      byProvider.set(model.provider, list);
    }
  } catch (error) {
    registryError = `Model catalog unavailable: ${error instanceof Error ? error.message : String(error)}`;
  }
  const providers = [...byProvider.keys()].sort();
  const currentModelRef = draft.fields.model;
  const currentProvider = currentModelRef && currentModelRef.includes("/") ? currentModelRef.slice(0, currentModelRef.indexOf("/")) : undefined;
  const providerList = [...new Set([...providers, ...(currentProvider ? [currentProvider] : [])])].sort();

  const applyModelChoice = (ref: string): RoleDraft | undefined => {
    const result = setDraftField(draft, "model", ref, { registry });
    if (!result.accepted) {
      notifyDiagnostics(ctx, result.diagnostics, "Model is not usable; choose another model or inherit.");
      return undefined;
    }
    const evalAfter = evaluateModelAndThinking(result.draft.fields.model, result.draft.fields.thinking, registry);
    if (evalAfter.thinking.status === "unsupported" || evalAfter.thinking.status === "invalid") {
      ctx.ui.notify(
        `Model set to ${ref}, but the existing thinking setting "${result.draft.fields.thinking}" is ${evalAfter.thinking.status}: ${evalAfter.thinking.reason ?? ""}. Draft kept; update Thinking before saving.`,
        "warning",
      );
    } else if (evalAfter.thinking.status === "unverified") {
      ctx.ui.notify(
        `Model set to ${ref}; thinking "${result.draft.fields.thinking}" is unverified in this host context.`,
        "warning",
      );
    }
    return result.draft;
  };

  for (;;) {
    const providerOptions: string[] = ["inherit (parent model)"];
    if (currentModelRef) providerOptions.push(`Current fixed model: ${currentModelRef}`);
    for (const provider of providerList) providerOptions.push(provider);
    providerOptions.push("Type provider/model manually…");
    const title = registryError
      ? `Model provider — ${registryError} (fixed models can only be saved as unverified with explicit confirmation)`
      : "Model provider — choose a provider, inherit, or type an exact provider/modelId";
    const providerChoice = await ctx.ui.select(title, providerOptions);
    if (!providerChoice) return undefined;
    if (providerChoice.startsWith("inherit")) {
      const result = setDraftField(draft, "model", "inherit", { registry });
      if (result.accepted) {
        ctx.ui.notify("Model cleared to inherit the parent session model.", "info");
        return result.draft;
      }
      notifyDiagnostics(ctx, result.diagnostics, "Could not clear model; draft unchanged.");
      continue;
    }
    if (providerChoice === "Type provider/model manually…") {
      let prefill = currentModelRef ?? "";
      for (;;) {
        const typed = await ctx.ui.input("Model reference (exact provider/modelId; empty or inherit = inherit)", prefill);
        if (typed === undefined) break;
        const res = setDraftField(draft, "model", typed.trim() === "" ? "inherit" : typed.trim(), { registry });
        if (!res.accepted) {
          notifyDiagnostics(ctx, res.diagnostics, "Model reference is invalid or unavailable.");
          prefill = typed;
          continue;
        }
        const evalAfter = evaluateModelAndThinking(res.draft.fields.model, res.draft.fields.thinking, registry);
        if (evalAfter.thinking.status === "unsupported" || evalAfter.thinking.status === "invalid") {
          ctx.ui.notify(
            `Fixed model set, but existing thinking "${res.draft.fields.thinking}" is ${evalAfter.thinking.status}; update Thinking before saving.`,
            "warning",
          );
        } else if (evalAfter.thinking.status === "unverified") {
          ctx.ui.notify(`Fixed model set; thinking is unverified in this host context.`, "warning");
        }
        return res.draft;
      }
      continue;
    }
    if (providerChoice.startsWith("Current fixed model:")) {
      // Keep current exact model; return to let user pick another or Esc.
      return draft;
    }
    const provider = providerChoice;
    for (;;) {
      const models = byProvider.get(provider) ?? [];
      const modelOptions = models.map((m) => {
        const status = m.available ? "available" : "unavailable";
        const reasoning = m.reasoning === false ? "reasoning off" : m.reasoning === true ? "reasoning" : "reasoning unknown";
        return `${m.ref} — ${status} (${reasoning})`;
      });
      modelOptions.push("Type model id manually…");
      if (!models.length) {
        modelOptions.unshift("(no models registered for this provider)");
      }
      const modelTitle = `Model — provider ${provider}${registryError ? " (catalog unavailable)" : ""}`;
      const modelChoice = await ctx.ui.select(modelTitle, modelOptions);
      if (!modelChoice) break; // back to provider selector (previous level)
      if (modelChoice === "Type model id manually…") {
        let prefill = currentProvider === provider && currentModelRef ? currentModelRef.slice(provider.length + 1) : "";
        for (;;) {
          const id = await ctx.ui.input(`Model id for provider ${provider} (exact id, may contain slashes)`, prefill);
          if (id === undefined) break;
          const trimmed = id.trim();
          if (!trimmed) {
            ctx.ui.notify("Model id cannot be empty; choose inherit at the provider step instead.", "warning");
            prefill = id;
            continue;
          }
          const applied = applyModelChoice(`${provider}/${trimmed}`);
          if (applied) return applied;
          prefill = id;
        }
        continue;
      }
      if (modelChoice.startsWith("(no models")) continue;
      const ref = modelChoice.split(" — ")[0];
      const applied = applyModelChoice(ref);
      if (applied) return applied;
      // Stay on the model list for this provider after invalid/unavailable selection.
    }
  }
}

async function editPermissionField(
  ctx: ExtensionCommandContext,
  draft: RoleDraft,
  field: "extensions" | "skills",
  registry?: ModelRegistry,
  evaluationEnv?: RoleEnvironment,
): Promise<RoleDraft | undefined> {
  const evaluation = evaluateDraft(draft, registry, evaluationEnv);
  const permissions = evaluation.permissions;
  for (;;) {
    const permission = await runPermissionPicker(ctx, {
      field,
      initial: draft.fields[field],
      discovered: field === "skills" ? permissions?.discoveredSkills ?? [] : [],
      notFound: field === "skills" ? permissions?.configuredSkillsNotFound ?? [] : [],
      ...(field === "skills" && permissions?.skillsStatus === "unverified" && permissions.skillsNote
        ? { unavailableNote: permissions.skillsNote }
        : {}),
      title: field === "skills"
        ? "Permissions · Skills — inherit, disabled (false), or explicit names"
        : "Permissions · Extensions — inherit, disabled (false), or explicit names",
    });
    if (permission === undefined) return undefined;
    const result = setDraftField(draft, field, permission, { registry });
    if (!result.accepted) {
      notifyDiagnostics(ctx, result.diagnostics, `Invalid ${field} selection; draft unchanged.`);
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
      title: "Permissions · Tools",
      status: "Default = all built-in tools subject to runtime restrictions; none = no built-in tools; * = wildcard. Selecting a tool toggles an explicit list.",
    });
    if (next === undefined) return undefined;
    const result = setDraftField(draft, "tools", next, { registry });
    if (!result.accepted) {
      notifyDiagnostics(ctx, result.diagnostics, "Invalid tools selection; draft unchanged.");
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
    const options = [
      `Edit raw Markdown${current.rawEdit && !current.rawEdit.valid ? " (repair invalid text)" : ""}`,
      ...(current.rawEdit ? ["Discard raw Markdown edit (return to structured candidate)"] : []),
      "Back to configuration",
    ];
    const choice = await ctx.ui.select(
      current.rawEdit && !current.rawEdit.valid
        ? `Advanced · Raw Markdown — INVALID retained text (${current.rawEdit.errors.join("; ")}). Structured fields cannot overwrite it.`
        : "Advanced · Raw Markdown — one shared in-memory draft",
      options,
    );
    if (!choice || choice === "Back to configuration") return current;
    if (choice.startsWith("Discard raw")) {
      return discardDraftRawEdit(current);
    }
    const edited = await ctx.ui.editor(
      "Advanced Markdown — edits apply to the same draft; invalid text is retained for repair and blocks saving/structured edits",
      raw,
    );
    if (edited === undefined) continue;
    const result = setDraftRawEdit(current, edited, { registry });
    current = result.draft;
    if (!result.accepted) {
      ctx.ui.notify(
        `Invalid Markdown retained for repair: ${result.diagnostics.map((d) => d.message).join("; ")}. Structured fields are blocked until fixed or discarded; no disk write.`,
        "warning",
      );
    } else {
      ctx.ui.notify("Advanced Markdown accepted into the same draft; structured fields updated from it.", "info");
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
    const options: string[] = [];
    if (receipt.reload.status === "failed") options.push("Retry reload only (no file write)");
    if (receipt.effective.source === "project" || receipt.effective.source === "global" || receipt.effective.source === "builtin") {
      options.push(`View effective copy (${receipt.effective.label})`);
    }
    if (
      receipt.scope !== "builtin" &&
      receipt.path &&
      (receipt.file.status === "saved" || receipt.file.status === "noop")
    ) {
      options.push("Continue editing saved role");
    }
    options.push("Back to Role Pool");
    const choice = await ctx.ui.select(formatRoleReceipt(receipt), options);
    if (!choice || choice === "Back to Role Pool") return { action: "back", receipt };
    if (choice === "Retry reload only (no file write)") {
      receipt = await retryRoleReload(receipt, resolveEnv(), registry);
      continue;
    }
    if (choice === "Continue editing saved role") return { action: "edit", receipt };
    if (choice.startsWith("View effective copy")) {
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
      ctx.ui.notify("No effective role copy is currently available to open.", "info");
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
        "当前 RPC/非终端宿主可使用标准选择、输入和编辑；工具/Skills/Extensions 多选、完整预览/差异查看与保存确认需要原生 TUI。草稿会保留在内存中且不会写入。",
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
    ctx.ui.notify(`Save blocked — no file written. ${err.message}`, "warning");
    if (err instanceof RolePreviewStaleError || (err instanceof RoleStoreError && ["trust-changed", "cwd-changed", "agent-dir-changed", "untrusted-project", "path-redirected", "symlink", "not-regular"].includes(err.code))) {
      const choice = await ctx.ui.select(
        "Confirmation invalid — draft retained in memory; re-confirm in the current host context or discard.",
        ["Return to configuration (draft kept)", "Discard draft and reload"],
      );
      if (choice === "Discard draft and reload") return { status: "continue", draft, autoPreview: false, exit: { action: "discard" } };
    }
    return { status: "continue", draft, autoPreview: false };
  };

  const reloadFromDisk = async (): Promise<{ draft?: RoleDraft; error?: string }> => {
    const env = resolveEnv();
    if (draft.target.scope === "builtin" || !draft.target.path) return { error: "Built-in target has no file to reload." };
    const target = resolveRoleTarget(env, draft.target.roleName, draft.target.scope, { path: draft.target.path });
    if (target.issue) return { error: target.issue };
    if (!target.exists) return { error: "Role file no longer exists on disk." };
    try {
      const disk = await readRoleFile(env, target);
      const doc = parseRoleDocument(disk.raw);
      if (!doc.valid) return { error: `Role file is invalid: ${doc.diagnostics.map((d) => d.message).join("; ")}` };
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
    ctx.ui.notify(`${operationLabel} rejected — no file written: ${outcome.error.message}`, "warning");
    if (isConflictError(outcome.error, outcome.conflict)) {
      const choice = await ctx.ui.select(
        `${operationLabel} conflict — latest file differs from the preview baseline. No write was performed.`,
        ["Reload latest copy and continue (no write)", "Back to Role Pool (refresh)"],
      );
      if (choice === "Reload latest copy and continue (no write)") {
        const fresh = await reloadFromDisk();
        if (fresh.draft) return { status: "continue", draft: fresh.draft, autoPreview: false };
        if (fresh.error) ctx.ui.notify(`Reload failed: ${fresh.error}`, "warning");
      }
      return { status: "continue", draft, autoPreview: false, exit: { action: "back" } };
    }
    if (outcome.error instanceof RolePreviewStaleError || (outcome.error instanceof RoleStoreError && ["trust-changed", "cwd-changed", "agent-dir-changed", "untrusted-project", "path-redirected", "symlink", "not-regular"].includes(outcome.error.code))) {
      const choice = await ctx.ui.select(
        "Host context or target identity changed — previous confirmation is invalid, no file was written.",
        ["Reload latest copy and continue (no write)", "Back to Role Pool (refresh)"],
      );
      if (choice === "Reload latest copy and continue (no write)") {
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
    const header = configHeaderLines(draft, evaluation, selectedView, activeView, compactHeader, dimensions);
    const staleContext = contextChanged(draft.env, evaluationEnv);
    if (staleContext) header.push(`Host context changed: ${staleContext} Saving requires re-validation in the current context.`);
    const isEnabled = selectedView?.enabled ?? true;
    const optionEntries = buildConfigOptionEntries(draft, evaluation, isEnabled, {
      compact: compactLayout,
      ...(typeof dimensions.columns === "number" ? { maxWidth: Math.max(16, dimensions.columns - 6) } : {}),
    });
    const configOptions = optionEntries.map((entry) => entry.label);
    const selectedLabel = await ctx.ui.select(header.join("\n"), configOptions);
    if (!selectedLabel) {
      // Esc from the main configuration page follows the Back dirty/discard protocol.
      if (draftIsDirty(draft)) {
        const dirtyChoice = await ctx.ui.select(
          "Unsaved changes — default is to keep editing your draft (no file written).",
          ["Continue editing (draft preserved)", "Preview and save changes", "Discard changes (zero writes, reload later)"],
        );
        if (dirtyChoice === "Preview and save changes") {
          const step = await submitCurrentDraft();
          if (step.exit) return step.exit;
          draft = step.draft;
          autoPreview = step.autoPreview;
          continue;
        }
        if (dirtyChoice === "Discard changes (zero writes, reload later)") {
          return { action: "discard" };
        }
        continue;
      }
      return { action: "back" };
    }
    const choice = optionEntries.find((entry) => entry.label === selectedLabel)?.key ?? selectedLabel;

    if (choice.startsWith(CONFIG_OPTION.name)) {
      if (draft.operation !== "create") {
        ctx.ui.notify("Existing role names cannot be changed.", "info");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "name",
        "Role name (new file name; ASCII portable, ≤100, no / \\ .. or trailing dot/space, not Windows-reserved)",
        registry,
        draft.fields.name,
      );
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.description)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "description",
        "Description (required; colons, #, quotes, Chinese are safe and preserved)",
        registry,
        draft.fields.description,
      );
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.displayName)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "displayName",
        "Display name (optional; empty omits/clears display_name)",
        registry,
        draft.fields.displayName ?? "",
      );
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.model)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const next = await editModelField(ctx, draft, registry);
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.thinking)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const next = await editThinkingField(ctx, draft, registry);
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.tools)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const next = await editToolsField(ctx, draft, registry);
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.extensions)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const next = await editPermissionField(ctx, draft, "extensions", registry, evaluationEnv);
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.skills)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const next = await editPermissionField(ctx, draft, "skills", registry, evaluationEnv);
      if (next) draft = next;
      continue;
    }
    if (choice === CONFIG_OPTION.readOnlyPreset) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const toolsResult = setDraftField(
        draft,
        "tools",
        { mode: "selected", names: [...READ_ONLY_TOOLS] } satisfies DraftTools,
        { registry },
      );
      if (!toolsResult.accepted) {
        notifyDiagnostics(ctx, toolsResult.diagnostics, "Read-only preset tools rejected.");
        continue;
      }
      const extResult = setDraftField(
        toolsResult.draft,
        "extensions",
        { mode: "disabled", names: [] } satisfies DraftPermission,
        { registry },
      );
      if (!extResult.accepted) {
        notifyDiagnostics(ctx, extResult.diagnostics, "Read-only preset extensions could not be disabled.");
        continue;
      }
      draft = extResult.draft;
      ctx.ui.notify(
        `Applied read-only preset: tools ${READ_ONLY_TOOLS.join(", ")} and extensions: false. Effective tools remain ${draft.permissions?.effectiveTools.join(", ") || READ_ONLY_TOOLS.join(", ")} (actual runtime read-only checks apply).`,
        "info",
      );
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.promptMode)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const picked = await ctx.ui.select(
        "Prompt mode — replace replaces the inherited prompt; append adds to it",
        [
          `replace (default)${draft.fields.promptMode === "replace" ? " ✓" : ""}`,
          `append${draft.fields.promptMode === "append" ? " ✓" : ""}`,
        ],
      );
      if (!picked) continue;
      const mode = picked.startsWith("append") ? "append" : "replace";
      const result = setDraftField(draft, "promptMode", mode, { registry });
      if (!result.accepted) {
        notifyDiagnostics(ctx, result.diagnostics, "Prompt mode rejected.");
        continue;
      }
      draft = result.draft;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.prompt)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "prompt",
        `System prompt — ${draft.fields.name || "new role"} (body bytes preserved as edited in this draft)`,
        registry,
        draft.fields.prompt,
        { editor: true },
      );
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.maxTurns)) {
      if (draft.rawEdit && !draft.rawEdit.valid) {
        ctx.ui.notify("Advanced Markdown has errors; open Advanced to repair or discard before structured editing.", "warning");
        continue;
      }
      const next = await editStringField(
        ctx,
        draft,
        "maxTurns",
        "Max turns (empty/inherit = omitted; non-negative integer; 0 is allowed and preserved)",
        registry,
        draft.fields.maxTurns === undefined ? "" : String(draft.fields.maxTurns),
      );
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.advanced)) {
      const next = await editAdvancedMarkdown(ctx, draft, registry);
      if (next) draft = next;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.preview)) {
      const step = await submitCurrentDraft();
      if (step.exit) return step.exit;
      draft = step.draft;
      autoPreview = step.autoPreview;
      continue;
    }
    if (choice.startsWith(CONFIG_OPTION.toggle)) {
      if (draftIsDirty(draft)) {
        ctx.ui.notify("Draft has unsaved changes; preview & save or discard them before changing the file's enabled state.", "warning");
        continue;
      }
      const env = resolveEnv();
      const target = resolveRoleTarget(env, draft.target.roleName, draft.target.scope, {
        ...(draft.target.path ? { path: draft.target.path } : {}),
      });
      if (target.scope === "builtin" || !target.path) {
        ctx.ui.notify("Built-in definitions are managed through the built-in entry; no file was written.", "info");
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
        ctx.ui.notify(`Role is already ${isEnabled ? "disabled" : "enabled"}; no write needed.`, "info");
        continue;
      }
      const outcome = await previewAndSubmitFilePlan({
        ctx,
        plan: prepared.plan,
        modelRegistry: registry,
        currentEnv: resolveEnv,
      });
      const step = await handleFileOutcome(outcome, isEnabled ? "Disable" : "Enable");
      if (step.exit) return step.exit;
      draft = step.draft;
      continue;
    }
    if (choice === CONFIG_OPTION.deleteReset) {
      if (draftIsDirty(draft)) {
        ctx.ui.notify("Draft has unsaved changes; preview & save or discard them before delete/reset.", "warning");
        continue;
      }
      const env = resolveEnv();
      const target = resolveRoleTarget(env, draft.target.roleName, draft.target.scope, {
        ...(draft.target.path ? { path: draft.target.path } : {}),
      });
      const options = [
        ...(target.hasBuiltin ? ["Reset override (delete only this selected copy; report actual effective source)"] : []),
        "Delete selected copy (protected version check)",
        "Cancel",
      ];
      const sub = await ctx.ui.select(`Delete / Reset — ${draft.target.roleName} (${displayRoleScope(draft.target.scope)} copy)`, options);
      if (!sub || sub === "Cancel") continue;
      const operation = sub.startsWith("Reset") ? "reset" : "delete";
      const prepared = await prepareDeleteResetPlan({ env, target, operation, modelRegistry: registry });
      if (prepared.error || !prepared.plan) {
        ctx.ui.notify(prepared.error ?? "Unable to prepare delete plan.", "warning");
        continue;
      }
      const outcome = await previewAndSubmitFilePlan({
        ctx,
        plan: prepared.plan,
        modelRegistry: registry,
        currentEnv: resolveEnv,
      });
      const step = await handleFileOutcome(outcome, operation === "reset" ? "Reset" : "Delete");
      if (step.exit) return step.exit;
      draft = step.draft;
      continue;
    }
    if (choice === CONFIG_OPTION.back) {
      if (draftIsDirty(draft)) {
        const dirtyChoice = await ctx.ui.select(
          "Unsaved changes — default is to keep editing your draft (zero writes).",
          ["Continue editing (draft preserved)", "Preview and save changes", "Discard changes (zero writes, reload later)"],
        );
        if (dirtyChoice === "Preview and save changes") {
          const step = await submitCurrentDraft();
          if (step.exit) return step.exit;
          draft = step.draft;
          autoPreview = step.autoPreview;
          continue;
        }
        if (dirtyChoice === "Discard changes (zero writes, reload later)") {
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
  for (;;) {
    const currentEnv = getEnv();
    const views = await buildRoleEffectiveViews(currentEnv, registry, listRoleTargets(currentEnv));
    const view = views.find((v) => v.target.key === target.key)
      ?? views.find((v) => v.target.scope === "builtin" && v.target.roleName.toLowerCase() === target.roleName.toLowerCase());
    const active = views.find((v) => v.active && v.target.roleName.toLowerCase() === target.roleName.toLowerCase());
    const builtinConfig = target.builtinConfig;
    const summary: string[] = [
      `Built-in role: ${target.roleName}`,
      `Effective source: ${active ? `${effectiveSourceLabel(active)} — ${roleStatusLabel(active)}` : "none"}`,
      ...(view ? [
        `Model: ${builtinConfig?.model ?? "inherit"} — ${view.modelCapability.status}`,
        `Thinking: ${builtinConfig?.thinking ?? "inherit"} — ${view.thinkingCapability.status}`,
        `Declared tools: ${view.permissions.declaredToolsLabel}; effective: ${view.permissions.effectiveTools.join(", ") || "none"}`,
        `Extensions: ${view.permissions.extensions === false ? "disabled" : view.permissions.extensions === true ? "inherit all" : view.permissions.extensions.join(", ")}; Skills: ${view.permissions.skills === false ? "disabled" : view.permissions.skills === true ? "inherit all" : view.permissions.skills.join(", ")} (${view.permissions.skillsStatus})`,
        ...view.permissions.notes.map((note) => `· ${note}`),
      ] : []),
      builtinConfig?.description ? `Description: ${builtinConfig.description}` : "",
    ].filter(Boolean);
    const options = [
      "Eject into an editable override (create without tools: all)",
      "Disable (create a pure enabled:false stub)",
      "Back",
    ];
    const choice = await ctx.ui.select(summary.join("\n"), options);
    if (!choice || choice === "Back") return {};
    if (choice.startsWith("Eject")) {
      const writableScopes: Array<"project" | "global"> = currentEnv.projectTrusted ? ["project", "global"] : ["global"];
      let scope: "project" | "global" = writableScopes[0]!;
      if (writableScopes.length > 1) {
        const picked = await ctx.ui.select(
          `Choose override scope — Project (.pi/agents) is trusted; Global is under agent dir`,
          ["Project (.pi/agents/)", "Global (agent dir/agents/)"],
        );
        if (!picked) continue;
        scope = picked.startsWith("Project") ? "project" : "global";
      } else {
        ctx.ui.notify("Project is not trusted; only a global override can be created.", "info");
      }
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
    if (choice.startsWith("Disable")) {
      const writableScopes: Array<"project" | "global"> = currentEnv.projectTrusted ? ["project", "global"] : ["global"];
      let scope: "project" | "global" = writableScopes[0]!;
      if (writableScopes.length > 1) {
        const picked = await ctx.ui.select(
          "Disable built-in — choose where to create the pure enabled:false stub (never overwrites an existing file)",
          ["Project (.pi/agents/)", "Global (agent dir/agents/)"],
        );
        if (!picked) continue;
        scope = picked.startsWith("Project") ? "project" : "global";
      }
      const prepared = await prepareBuiltinDisablePlan({
        env: currentEnv,
        roleName: target.roleName,
        scope,
        modelRegistry: registry,
      });
      if (prepared.error || !prepared.plan) {
        ctx.ui.notify(prepared.error ?? "Cannot prepare disable stub.", "warning");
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
      ctx.ui.notify(`Disable rejected — no file written: ${outcome.error.message}`, "warning");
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
    ctx.ui.notify(`Role copy unavailable: ${fresh.issue}`, "warning");
    return {};
  }
  if (fresh.scope === "builtin" || !fresh.path) {
    return await showBuiltinRoleMenu(ctx, currentEnv, fresh, registry, resolveEnv);
  }
  if (!fresh.exists) {
    ctx.ui.notify(`Role file no longer exists: ${fresh.path}`, "warning");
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
        `Advanced Markdown repair — ${fresh.roleName} (${fresh.path})\nParse/validation errors: ${doc.diagnostics.map((d) => d.message).join("; ")}\nThe original file is unchanged until you preview and confirm a valid save.`,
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
        `Text is still invalid: ${applied.diagnostics.map((d) => d.message).join("; ")}. No file was written; fix it or press Esc to cancel.`,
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
    const scopeOptions = [
      ...(env.projectTrusted ? ["Project (.pi/agents/) — trusted; overrides global"] : []),
      `Global (${env.globalAgentsDir})`,
      "Back",
    ];
    const picked = await ctx.ui.select(
      env.projectTrusted
        ? "Create role — choose scope"
        : "Create role — Project is not trusted; only Global can be written",
      scopeOptions,
    );
    if (!picked || picked === "Back") return {};
    scope = picked.startsWith("Project") ? "project" : "global";
  }
  const env = getEnv();
  if (scope === "project" && !env.projectTrusted) {
    ctx.ui.notify("Project is not trusted; cannot create a project role. Choose Global instead.", "warning");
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
          ? `New role name — current "${currentName}" (type a new name or submit empty to keep it)`
          : "New role name (required; ASCII portable, no spaces/path separators, ≤100)",
        currentName || rejectedName || "",
      );
      if (rawName === undefined) return {};
      const submittedName = rawName.trim() === "" && currentName ? currentName : rawName;
      const result = setDraftField(draft, "name", submittedName, { registry });
      if (!result.accepted) {
        rejectedName = rawName;
        notifyDiagnostics(ctx, result.diagnostics, "Invalid role name; draft unchanged.");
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
      const raw = await ctx.ui.input("Description (required; colons, #, quotes, Chinese preserved)", draft.fields.description);
      if (raw === undefined) {
        step = "name";
        continue;
      }
      const result = setDraftField(draft, "description", raw, { registry });
      if (!result.accepted) {
        notifyDiagnostics(ctx, result.diagnostics, "Description is required; fix it or press Esc to go back.");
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
          ctx.ui.notify(`Role operation failed: ${error instanceof Error ? error.message : String(error)}`, "error");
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
      title: options.title ?? "Role Pool",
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
        ctx.ui.notify("Previously selected role no longer exists; nearest remaining role selected.", "info");
      }
      continue;
    }
    if (action.action === "search") {
      const nextQuery = await ctx.ui.input(
        "Search roles by name or description (empty clears search)",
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
        ctx.ui.notify(`Create role failed: ${error instanceof Error ? error.message : String(error)}`, "error");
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
    notifyNativeTuiOnly(ctx, "完整预览");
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
  await ctx.ui.select(input.title, [...input.lines, "Close"]);
}

export async function previewDraftForTests(
  draft: RoleDraft,
  registry?: ModelRegistry,
): Promise<ReturnType<typeof evaluateDraft>> {
  return evaluateDraft(draft, registry);
}
