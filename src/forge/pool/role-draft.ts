/**
 * In-memory RoleDraft state and pure transitions.
 *
 * One draft follows one editing session from create/edit through field edits,
 * advanced Markdown repair, preview and conflict recovery. It never writes
 * temp files, never calls a model, and is not persisted across restarts.
 */
import {
  createRoleMarkdown,
  documentEnabledValue,
  isPureDisabledStub,
  parseRoleDocument,
  updateRoleDocument,
  updateRoleDocumentBody,
  type RoleDocument,
} from "./role-document.js";
import {
  evaluateModel,
  evaluateModelAndThinking,
  type ModelThinkingEvaluation,
  type RoleCapabilityDiagnostic,
} from "./model-capability.js";
import {
  dataForBuiltin,
  evaluatePermissions,
  extensionToolNamesForRole,
  type RolePermissionView,
} from "./role-effective.js";
import type { ModelRegistry } from "../../model-resolver.js";
import type { AgentConfig } from "../../types.js";
import {
  displayRoleScope,
  findBuiltinRole,
  listRoleTargets,
  resolveRoleTarget,
  targetsReferToSameFile,
  type RoleEnvironment,
  type RoleScope,
  type RoleTarget,
} from "./role-target.js";
import {
  splitRoleModelRef,
  validateRoleDocument,
  validateRoleName,
  validateToolsValue,
  type RoleFieldDiagnostic,
} from "./validation.js";

export type DraftOperation =
  | "create"
  | "edit"
  | "enable"
  | "disable"
  | "eject"
  | "delete"
  | "reset";

export type DraftField =
  | "name"
  | "description"
  | "displayName"
  | "model"
  | "thinking"
  | "tools"
  | "extensions"
  | "skills"
  | "promptMode"
  | "prompt"
  | "maxTurns";

export interface DraftTools {
  mode: "default" | "none" | "selected";
  names: string[];
}

export interface DraftPermission {
  mode: "inherit" | "disabled" | "selected";
  names: string[];
}

export interface DraftFields {
  name: string;
  description: string;
  displayName?: string;
  model?: string;
  thinking?: string;
  tools: DraftTools;
  extensions: DraftPermission;
  skills: DraftPermission;
  promptMode: "replace" | "append";
  prompt: string;
  maxTurns?: number;
}

export interface DraftBase {
  raw: string;
  version: string;
  document: RoleDocument;
  fields: DraftFields;
  operation: DraftOperation;
}

export interface DraftRawEdit {
  text: string;
  dirty: boolean;
  errors: string[];
  valid: boolean;
}

export interface DraftConflict {
  currentRaw: string;
  currentVersion?: string;
  detectedAt: number;
  reason: string;
}

export interface RoleDraft {
  id: string;
  operation: DraftOperation;
  env: RoleEnvironment;
  scope: RoleScope;
  target: RoleTarget;
  /** Embedded built-in config used as seed for Eject drafts. */
  seedConfig?: AgentConfig;
  base?: DraftBase;
  fields: DraftFields;
  dirtyFields: DraftField[];
  /** Advanced Markdown edit overlay; when present it is the authoritative draft text. */
  rawEdit?: DraftRawEdit;
  diagnostics: RoleFieldDiagnostic[];
  capability?: ModelThinkingEvaluation;
  permissions?: RolePermissionView;
  conflict?: DraftConflict;
  previewVersion: number;
  /** Set once a submit has been accepted by the UI to prevent double writes. */
  submitted?: boolean;
}

export interface DraftEvaluation {
  content?: string;
  errors: RoleFieldDiagnostic[];
  warnings: RoleFieldDiagnostic[];
  capabilityDiagnostics: RoleCapabilityDiagnostic[];
  modelEvaluation?: ModelThinkingEvaluation;
  permissions?: RolePermissionView;
  dirty: boolean;
  noop: boolean;
  dirtyFields: DraftField[];
  canSave: boolean;
  requiresUnverifiedConfirm: boolean;
}

let draftCounter = 0;
function nextDraftId(prefix: string): string {
  draftCounter += 1;
  return `${prefix}-${draftCounter}`;
}

function asDataString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parsePermissionDraft(
  value: unknown,
  configValue: true | readonly string[] | false | undefined,
): DraftPermission {
  const raw = value ?? (value === undefined ? undefined : value);
  if (raw === false || raw === "none") return { mode: "disabled", names: [] };
  if (raw === true || raw === "inherit") return { mode: "inherit", names: [] };
  if (Array.isArray(raw)) {
    return { mode: "selected", names: raw.map(String).filter(Boolean) };
  }
  if (typeof raw === "string" && raw.trim()) {
    return {
      mode: "selected",
      names: raw.split(",").map((entry) => entry.trim()).filter(Boolean),
    };
  }
  if (configValue === false) return { mode: "disabled", names: [] };
  if (Array.isArray(configValue)) return { mode: "selected", names: [...configValue] };
  return { mode: "inherit", names: [] };
}

function parseToolsDraft(
  value: unknown,
  config?: AgentConfig,
  extensionTools: readonly string[] = [],
): DraftTools {
  const parsed = validateToolsValue(value, { extensionTools });
  if (parsed.state === "invalid") {
    // Keep the raw declaration visible in the form so the user can repair it.
    return {
      mode: "selected",
      names: typeof value === "string"
        ? value.split(",").map((entry) => entry.trim()).filter(Boolean)
        : Array.isArray(value)
          ? value.map(String)
          : [],
    };
  }
  if (parsed.state === "none") return { mode: "none", names: [] };
  if (parsed.state === "list" || parsed.state === "wildcard") {
    return { mode: "selected", names: parsed.tools ?? [] };
  }
  if (value === undefined && config?.toolsSpecified === true && config.builtinToolNames) {
    return { mode: "selected", names: [...config.builtinToolNames] };
  }
  return { mode: "default", names: [] };
}

/** Parse draft fields from a RoleDocument (unknown fields remain in raw bytes). */
export function fieldsFromDocument(
  roleName: string,
  doc: RoleDocument,
  config?: AgentConfig,
  extensionTools: readonly string[] = [],
): DraftFields {
  const data = doc.valid ? doc.data : {};
  const description = asDataString(data.description)
    ?? config?.description
    ?? roleName;
  const displayName = asDataString(data.display_name) ?? config?.displayName;
  const model = asDataString(data.model) ?? config?.model;
  const thinking = asDataString(data.thinking) ?? config?.thinking;
  const tools = parseToolsDraft(data.tools, config, extensionTools);
  const extensionValue = data.extensions !== undefined ? data.extensions : data.inherit_extensions;
  const skillValue = data.skills !== undefined ? data.skills : data.inherit_skills;
  const extensions = parsePermissionDraft(extensionValue, config?.extensions);
  const skills = parsePermissionDraft(skillValue, config?.skills);
  const promptMode = data.prompt_mode === "append" || config?.promptMode === "append" ? "append" : "replace";
  const prompt = doc.body.trim();
  let maxTurns: number | undefined;
  if (typeof data.max_turns === "number" && Number.isInteger(data.max_turns) && data.max_turns >= 0) {
    maxTurns = data.max_turns;
  } else if (data.max_turns === undefined && config?.maxTurns !== undefined) {
    maxTurns = config.maxTurns;
  }
  return {
    name: roleName,
    description,
    ...(displayName !== undefined ? { displayName } : {}),
    ...(model !== undefined && model !== "" ? { model } : {}),
    ...(thinking !== undefined && thinking !== "" ? { thinking } : {}),
    tools,
    extensions,
    skills,
    promptMode,
    prompt,
    ...(maxTurns !== undefined ? { maxTurns } : {}),
  };
}

export function fieldsFromBuiltin(roleName: string, config: AgentConfig): DraftFields {
  const data = dataForBuiltin(config);
  const fakeDoc = parseRoleDocument(createRoleMarkdown(data, config.systemPrompt ?? ""));
  return fieldsFromDocument(roleName, fakeDoc, config);
}

export function defaultDraftFields(name: string): DraftFields {
  return {
    name,
    description: "",
    tools: { mode: "default", names: [] },
    extensions: { mode: "inherit", names: [] },
    skills: { mode: "inherit", names: [] },
    promptMode: "replace",
    prompt: "",
  };
}

function resolveDraftTarget(env: RoleEnvironment, operation: DraftOperation, scope: RoleScope, name: string, existing?: RoleTarget): RoleTarget {
  if (existing && operation !== "create" && operation !== "eject") return existing;
  return resolveRoleTarget(env, name, scope);
}

function nameAvailabilityDiagnostics(
  draft: RoleDraft,
  name: string,
  env: RoleEnvironment,
): RoleFieldDiagnostic[] {
  if (draft.operation !== "create" || !name.trim()) return [];
  const lower = name.toLowerCase();
  const matches = listRoleTargets(env).filter(
    (target) =>
      target.exists &&
      target.roleName.toLowerCase() === lower &&
      // The draft's own path is handled by the store's create-conflict check.
      // Ignoring it keeps preview fingerprints stable after a successful save
      // so repeat Enter hits the submitted-plan cache instead of a false collision.
      !targetsReferToSameFile(target, draft.target),
  );
  const sameScope = matches.find((target) => target.scope === draft.scope);
  if (sameScope) {
    return [{
      code: "name-collision",
      field: "name",
      severity: "error",
      message: `Role "${sameScope.roleName}" already exists in ${displayRoleScope(draft.scope)} scope (${sameScope.path ?? "existing copy"}). Edit the existing copy or choose another name.`,
    }];
  }
  const diagnostics: RoleFieldDiagnostic[] = [];
  const other = matches.find((target) => target.scope !== "builtin");
  if (other) {
    const relation = draft.scope === "project"
      ? "Saving creates a higher-priority Project copy that overrides it while enabled."
      : "A trusted Project copy shadows this Global copy; the existing copy is not changed.";
    diagnostics.push({
      code: "name-cross-scope",
      field: "name",
      severity: "warning",
      message: `Role "${other.roleName}" also exists in ${displayRoleScope(other.scope)} scope (${other.path ?? "existing copy"}). ${relation}`,
    });
  }
  const builtin = matches.find((target) => target.scope === "builtin");
  if (builtin) {
    diagnostics.push({
      code: "name-overrides-builtin",
      field: "name",
      severity: "warning",
      message: `Role name "${builtin.roleName}" matches a built-in role; saving creates a ${displayRoleScope(draft.scope)} override and does not modify the built-in definition.`,
    });
  }
  return diagnostics;
}

export function createNewRoleDraft(
  env: RoleEnvironment,
  scope: "project" | "global",
  name = "",
): RoleDraft {
  const target = resolveRoleTarget(env, name, scope);
  const fields = defaultDraftFields(name);
  const diagnostics = name ? validateRoleName(name, { mode: "create" }) : [];
  return {
    id: nextDraftId("create"),
    operation: "create",
    env,
    scope,
    target,
    fields,
    dirtyFields: [],
    diagnostics,
    previewVersion: 0,
  };
}

export function createEditRoleDraft(
  env: RoleEnvironment,
  target: RoleTarget,
  document: RoleDocument,
  options: { config?: AgentConfig; operation?: DraftOperation } = {},
): RoleDraft {
  const operation = options.operation ?? "edit";
  const extensionTools = extensionToolNamesForRole(target.roleName, env);
  const fields = fieldsFromDocument(target.roleName, document, options.config, extensionTools);
  const base: DraftBase = {
    raw: document.raw,
    version: target.version ?? "",
    document,
    fields,
    operation,
  };
  const diagnostics = validateRoleDocument(document, { policy: "legacy", extensionTools });
  return {
    id: nextDraftId(operation),
    operation,
    env,
    scope: target.scope,
    target,
    base,
    fields,
    dirtyFields: [],
    diagnostics,
    previewVersion: 0,
  };
}

/** Create an override draft seeded from an embedded built-in definition. */
export function createEjectDraft(
  env: RoleEnvironment,
  builtinTarget: RoleTarget,
): RoleDraft {
  const builtin = findBuiltinRole(builtinTarget.roleName);
  const config = builtinTarget.builtinConfig ?? builtin?.config;
  if (!config) throw new Error(`Built-in role "${builtinTarget.roleName}" was not found.`);
  const fields = fieldsFromBuiltin(builtinTarget.roleName, config);
  const scope = env.projectTrusted ? "project" : "global";
  const target = resolveRoleTarget(env, builtinTarget.roleName, scope);
  return {
    id: nextDraftId("eject"),
    operation: "eject",
    env,
    scope,
    target,
    seedConfig: config,
    fields,
    dirtyFields: [],
    diagnostics: [],
    previewVersion: 0,
  };
}

function draftFieldDirty(draft: RoleDraft, field: DraftField): boolean {
  if (!draft.base) {
    // New roles: all field changes are tracked by comparison to defaults.
    const defaults = defaultDraftFields(draft.fields.name);
    const current = draft.fields[field];
    const initial = defaults[field];
    if (field === "name" && draft.operation === "create" && current) return false;
    return JSON.stringify(current ?? null) !== JSON.stringify(initial ?? null);
  }
  const current = draft.fields[field];
  const base = draft.base.fields[field];
  return JSON.stringify(current ?? null) !== JSON.stringify(base ?? null);
}

function recalculateDirty(
  draft: RoleDraft,
  changedField?: DraftField,
): DraftField[] {
  const fields: DraftField[] = [
    "name",
    "description",
    "displayName",
    "model",
    "thinking",
    "tools",
    "extensions",
    "skills",
    "promptMode",
    "prompt",
    "maxTurns",
  ];
  if (changedField) {
    const dirty = draftFieldDirty(draft, changedField);
    const set = new Set(draft.dirtyFields);
    if (dirty) set.add(changedField);
    else set.delete(changedField);
    return fields.filter((field) => set.has(field));
  }
  return fields.filter((field) => draftFieldDirty(draft, field));
}

export function draftIsDirty(draft: RoleDraft): boolean {
  if (draft.rawEdit?.dirty) return true;
  if (draft.operation === "create" || draft.operation === "eject") {
    if (draft.dirtyFields.length > 0) return true;
    if (draft.operation === "create") {
      return (
        draft.fields.name.trim() !== "" ||
        draft.fields.description.trim() !== "" ||
        draft.fields.prompt.trim() !== "" ||
        draft.fields.model !== undefined ||
        draft.fields.thinking !== undefined ||
        draft.fields.tools.mode !== "default" ||
        draft.fields.extensions.mode !== "inherit" ||
        draft.fields.skills.mode !== "inherit" ||
        draft.fields.promptMode !== "replace" ||
        draft.fields.maxTurns !== undefined
      );
    }
    return true;
  }
  return draft.dirtyFields.length > 0 || (draft.rawEdit?.dirty ?? false);
}

function permissionToYaml(permission: DraftPermission): unknown {
  if (permission.mode === "inherit") return undefined;
  if (permission.mode === "disabled") return false;
  const names = [...new Set(permission.names.map((name) => name.trim()).filter(Boolean))];
  return names.length > 0 ? names.join(", ") : false;
}

function toolsToYaml(tools: DraftTools): unknown {
  if (tools.mode === "default") return undefined;
  if (tools.mode === "none") return "none";
  const names = [...new Set(tools.names.map((name) => name.trim()).filter(Boolean))];
  return names.length > 0 ? names.join(", ") : "none";
}

export function draftFieldsToFrontmatter(fields: DraftFields): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (fields.description !== undefined) out.description = fields.description;
  if (fields.displayName !== undefined && fields.displayName !== "") out.display_name = fields.displayName;
  const tools = toolsToYaml(fields.tools);
  if (tools !== undefined) out.tools = tools;
  const extensions = permissionToYaml(fields.extensions);
  if (extensions !== undefined) out.extensions = extensions;
  const skills = permissionToYaml(fields.skills);
  if (skills !== undefined) out.skills = skills;
  if (fields.model !== undefined && fields.model !== "") out.model = fields.model;
  if (fields.thinking !== undefined && fields.thinking !== "") out.thinking = fields.thinking;
  if (fields.maxTurns !== undefined) out.max_turns = fields.maxTurns;
  out.prompt_mode = fields.promptMode;
  return out;
}

function createContentFromFields(
  fields: DraftFields,
  newline: "\n" | "\r\n" = "\n",
  bom = false,
  seedConfig?: AgentConfig,
): string {
  const fm = draftFieldsToFrontmatter(fields);
  if (seedConfig) {
    if (seedConfig.disallowedTools?.length) fm.disallowed_tools = seedConfig.disallowedTools.join(", ");
    if (seedConfig.inheritContext !== undefined) fm.inherit_context = seedConfig.inheritContext;
    if (seedConfig.runInBackground !== undefined) fm.run_in_background = seedConfig.runInBackground;
    if (seedConfig.isolated !== undefined) fm.isolated = seedConfig.isolated;
    if (seedConfig.memory !== undefined) fm.memory = seedConfig.memory;
    if (seedConfig.isolation !== undefined) fm.isolation = seedConfig.isolation;
    if (seedConfig.handoff !== undefined) fm.handoff = seedConfig.handoff;
    if (seedConfig.computerUse !== undefined) fm.computer_use = seedConfig.computerUse;
  }
  return createRoleMarkdown(fm, fields.prompt, { newline, bom });
}

function fieldsToDocumentUpdates(fields: DraftFields): Record<string, unknown> {
  return {
    description: fields.description,
    display_name: fields.displayName !== undefined && fields.displayName !== "" ? fields.displayName : undefined,
    tools: toolsToYaml(fields.tools),
    extensions: permissionToYaml(fields.extensions),
    skills: permissionToYaml(fields.skills),
    model: fields.model !== undefined && fields.model !== "" ? fields.model : undefined,
    thinking: fields.thinking !== undefined && fields.thinking !== "" ? fields.thinking : undefined,
    max_turns: fields.maxTurns,
    prompt_mode: fields.promptMode,
  };
}

/**
 * Serialize the current candidate based on the draft's state. Existing role
 * documents are modified structurally so untouched unknown fields/comments/
 * body bytes are preserved; raw edit overlays are authoritative when present.
 */
export function renderDraftCandidate(draft: RoleDraft): { content: string; changed: boolean } {
  if (draft.rawEdit) {
    if (!draft.rawEdit.valid) {
      throw new Error(`Advanced Markdown has errors: ${draft.rawEdit.errors.join("; ")}`);
    }
    const baseRaw = draft.base?.raw;
    return {
      content: draft.rawEdit.text,
      changed: draft.operation === "create" || draft.operation === "eject"
        ? true
        : draft.rawEdit.text !== baseRaw,
    };
  }

  if (draft.operation === "create" || draft.operation === "eject") {
    return { content: createContentFromFields(draft.fields, "\n", false, draft.seedConfig), changed: true };
  }
  if (!draft.base) throw new Error("Edit draft is missing its baseline document.");

  if (draft.dirtyFields.length === 0) {
    return { content: draft.base.raw, changed: false };
  }
  let candidate = draft.base.raw;
  const updates: Record<string, unknown> = {};
  const allUpdates = fieldsToDocumentUpdates(draft.fields);
  for (const field of draft.dirtyFields) {
    if (field === "name" || field === "prompt") continue;
    const key = ({
      description: "description",
      displayName: "display_name",
      model: "model",
      thinking: "thinking",
      tools: "tools",
      extensions: "extensions",
      skills: "skills",
      promptMode: "prompt_mode",
      maxTurns: "max_turns",
    } as const)[field];
    if (!key) continue;
    updates[key] = allUpdates[key];
  }
  if (draft.dirtyFields.includes("extensions")) {
    // An explicit external-extensions change replaces the legacy alias too;
    // untouched documents keep their old bytes (including inherit_extensions).
    updates.inherit_extensions = undefined;
  }
  if (draft.dirtyFields.includes("skills")) {
    if (draft.fields.skills.mode !== "inherit") updates.inherit_skills = undefined;
  }
  if (Object.keys(updates).length > 0) {
    candidate = updateRoleDocument(candidate, updates).content;
  }
  if (draft.dirtyFields.includes("prompt")) {
    const doc = parseRoleDocument(candidate);
    candidate = updateRoleDocumentBody(doc, draft.fields.prompt).content;
  }
  return { content: candidate, changed: candidate !== draft.base.raw };
}

function validateFieldValue(
  draft: RoleDraft,
  field: DraftField,
  value: unknown,
  registry?: ModelRegistry,
): RoleFieldDiagnostic[] {
  const diag = (code: string, message: string, fieldName = field): RoleFieldDiagnostic => ({
    code,
    field: fieldName,
    message,
    severity: "error",
  });

  switch (field) {
    case "name": {
      if (draft.operation !== "create") {
        return [diag("name-readonly", "Existing role names cannot be changed.")];
      }
      const name = String(value ?? "");
      const nameDiagnostics = validateRoleName(name, { mode: "create" });
      if (nameDiagnostics.some((item) => item.severity === "error")) return nameDiagnostics;
      return [...nameDiagnostics, ...nameAvailabilityDiagnostics(draft, name, draft.env)];
    }
    case "description": {
      if (typeof value !== "string" || value.trim() === "") {
        return [diag("description-required", "Description is required.")];
      }
      if (value.length > 100000) return [diag("description-too-long", "Description is too long.")];
      return [];
    }
    case "displayName": {
      if (value !== undefined && typeof value !== "string") return [diag("invalid-display-name", "Display name must be a string.")];
      if (typeof value === "string" && value.length > 100) return [diag("display-name-too-long", "Display name exceeds 100 characters.")];
      return [];
    }
    case "model": {
      if (value === undefined || value === null || value === "" || value === "inherit") return [];
      if (typeof value !== "string") return [diag("invalid-model", "Model must be provider/modelId.")];
      const parsed = splitRoleModelRef(value);
      if ("error" in parsed) return [diag("invalid-model", parsed.error)];
      const modelEval = evaluateModel(value, registry);
      if (modelEval.status === "invalid" || modelEval.status === "unavailable") {
        return [diag("model-unavailable", modelEval.reason ?? "Fixed model is unavailable.")];
      }
      return [];
    }
    case "thinking": {
      if (value === undefined || value === null || value === "" || value === "inherit") return [];
      if (typeof value !== "string") return [diag("invalid-thinking", "Thinking level must be a string.")];
      const probe = evaluateModelAndThinking(draft.fields.model, value, registry);
      if (probe.thinking.status === "invalid") {
        return [diag("invalid-thinking", probe.thinking.reason ?? "Invalid thinking level.")];
      }
      if (probe.thinking.status === "unsupported") {
        return [diag("thinking-unsupported", probe.thinking.reason ?? "Thinking level is not supported.")];
      }
      return [];
    }
    case "tools": {
      if (!value || typeof value !== "object") return [diag("invalid-tools", "Invalid tools selection.")];
      const tools = value as DraftTools;
      if (tools.mode === "default" || tools.mode === "none") return [];
      const extensionTools = extensionToolNamesForRole(draft.fields.name, draft.env);
      const check = validateToolsValue(tools.names.join(", "), { extensionTools });
      if (check.state === "invalid") return [diag("invalid-tools", check.error ?? "Invalid tools selection.")];
      return [];
    }
    case "extensions":
    case "skills": {
      if (!value || typeof value !== "object") return [diag("invalid-list", `Invalid ${field} selection.`)];
      const permission = value as DraftPermission;
      if (permission.names.some((name) => typeof name !== "string" || !name.trim())) {
        return [diag("invalid-list", `${field} names must be non-empty strings.`)];
      }
      return [];
    }
    case "promptMode": {
      if (value !== "replace" && value !== "append") {
        return [diag("invalid-prompt-mode", 'prompt_mode must be "replace" or "append".', "promptMode")];
      }
      return [];
    }
    case "maxTurns": {
      if (value === undefined || value === null || value === "") return [];
      if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
        return [diag("invalid-max-turns", "max_turns must be a non-negative integer (0 is allowed).")];
      }
      return [];
    }
    case "prompt": {
      if (typeof value !== "string") return [diag("invalid-prompt", "System prompt must be text.")];
      return [];
    }
    default:
      return [];
  }
}

function yamlUpdateForField(field: DraftField, value: unknown): Record<string, unknown> | undefined {
  switch (field) {
    case "description": return { description: value };
    case "displayName": return { display_name: value === "" ? undefined : value };
    case "model": return { model: value === "" || value === undefined ? undefined : value };
    case "thinking": return { thinking: value === "" || value === undefined ? undefined : value };
    case "tools": return { tools: toolsToYaml(value as DraftTools) };
    case "extensions": return { extensions: permissionToYaml(value as DraftPermission) };
    case "skills": return { skills: permissionToYaml(value as DraftPermission) };
    case "promptMode": return { prompt_mode: value };
    case "maxTurns": return { max_turns: value === "" ? undefined : value };
    default: return undefined;
  }
}

export interface SetDraftFieldResult {
  draft: RoleDraft;
  accepted: boolean;
  diagnostics: RoleFieldDiagnostic[];
}

/**
 * Set one field. Invalid values are rejected without mutating the draft so
 * the editor can stay on the field while preserving every prior input.
 */
export function setDraftField(
  draft: RoleDraft,
  field: DraftField,
  rawValue: unknown,
  options: { registry?: ModelRegistry } = {},
): SetDraftFieldResult {
  let value: unknown = rawValue;
  if (field === "model" || field === "thinking") {
    value = rawValue === "inherit" ? undefined : rawValue === "" ? undefined : rawValue;
  }
  if (field === "maxTurns") {
    if (rawValue === "" || rawValue === undefined || rawValue === null || rawValue === "inherit") {
      value = undefined;
    } else if (typeof rawValue === "string" && /^-?\d+$/.test(rawValue.trim())) {
      value = Number(rawValue.trim());
    }
  }
  if (draft.rawEdit && !draft.rawEdit.valid && field !== "prompt" && field !== "name") {
    return {
      draft,
      accepted: false,
      diagnostics: [{
        code: "raw-edit-invalid",
        field: field as string,
        message: "Advanced Markdown has parse errors; repair or discard the raw edit before structured editing.",
        severity: "error",
      }],
    };
  }
  if (draft.rawEdit && !draft.rawEdit.valid && (field === "prompt" || field === "name")) {
    return {
      draft,
      accepted: false,
      diagnostics: [{
        code: "raw-edit-invalid",
        field: field as string,
        message: "Advanced Markdown has parse errors; repair or discard the raw edit before structured editing.",
        severity: "error",
      }],
    };
  }
  const diagnostics = validateFieldValue(draft, field, value, options.registry);
  if (diagnostics.some((item) => item.severity === "error")) {
    return { draft, accepted: false, diagnostics };
  }

  const fields: DraftFields = { ...draft.fields };
  switch (field) {
    case "name":
      fields.name = String(value ?? "");
      break;
    case "description":
      fields.description = String(value);
      break;
    case "displayName":
      fields.displayName = value === "" || value === undefined ? undefined : String(value);
      break;
    case "model":
      fields.model = value === "" || value === undefined ? undefined : String(value);
      break;
    case "thinking":
      fields.thinking = value === "" || value === undefined ? undefined : String(value);
      break;
    case "tools":
      fields.tools = value as DraftTools;
      break;
    case "extensions":
      fields.extensions = value as DraftPermission;
      break;
    case "skills":
      fields.skills = value as DraftPermission;
      break;
    case "promptMode":
      fields.promptMode = value as "replace" | "append";
      break;
    case "maxTurns":
      fields.maxTurns = value === undefined ? undefined : Number(value);
      break;
    case "prompt":
      fields.prompt = String(value);
      break;
  }

  let next: RoleDraft = {
    ...draft,
    fields,
    target: field === "name"
      ? resolveDraftTarget(draft.env, draft.operation, draft.scope, fields.name, draft.target)
      : draft.target,
  };

  // If a valid raw edit is active, keep it as the authoritative text while
  // applying this touched field into its frontmatter/body.
  if (next.rawEdit && next.rawEdit.valid) {
    try {
      let text = next.rawEdit.text;
      if (field === "prompt") {
        text = updateRoleDocumentBody(text, fields.prompt).content;
      } else if (field !== "name") {
        const updates = yamlUpdateForField(field, value);
        if (updates) {
          if (field === "extensions") updates.inherit_extensions = undefined;
          if (field === "skills" && fields.skills.mode !== "inherit") updates.inherit_skills = undefined;
          text = updateRoleDocument(text, updates).content;
        }
      }
      next = {
        ...next,
        rawEdit: {
          text,
          dirty: draft.base ? text !== draft.base.raw : true,
          errors: [],
          valid: true,
        },
      };
    } catch (error) {
      return {
        draft,
        accepted: false,
        diagnostics: [{
          code: "raw-edit-update-failed",
          field: field as string,
          message: error instanceof Error ? error.message : String(error),
          severity: "error",
        }],
      };
    }
  }

  next = { ...next, dirtyFields: recalculateDirty(next, field) };
  next.diagnostics = validateRoleDocument(
    next.rawEdit?.valid ? next.rawEdit.text : next.operation === "create" || next.operation === "eject"
      ? createContentFromFields(next.fields, "\n", false, next.seedConfig)
      : renderDraftCandidate({ ...next, dirtyFields: next.dirtyFields }).content,
    {
      policy: next.operation === "create" || next.operation === "eject" ? "create" : "legacy",
      roleName: fields.name,
      extensionTools: extensionToolNamesForRole(fields.name, next.env),
    },
  );
  next.capability = evaluateModelAndThinking(next.fields.model, next.fields.thinking, options.registry);
  next.diagnostics = [
    ...next.diagnostics.filter((diag) => diag.field !== "model" && diag.field !== "thinking"),
    ...next.capability.diagnostics
      .filter((diag) => diag.severity === "error")
      .map((diag) => ({
        code: diag.code,
        ...(diag.field ? { field: diag.field } : {}),
        message: diag.message,
        severity: "error" as const,
      })),
  ];
  next.permissions = evaluatePermissions({
    data: draftFieldsToFrontmatter(next.fields),
    roleName: next.fields.name,
    env: next.env,
  });
  return {
    draft: next,
    accepted: true,
    diagnostics: diagnostics.filter((item) => item.severity === "warning"),
  };
}

/**
 * Apply an advanced Markdown edit. Valid text updates the same draft's
 * structured fields; invalid text is kept for repair and blocks saving /
 * structured overwrite until fixed or explicitly discarded.
 */
export function setDraftRawEdit(
  draft: RoleDraft,
  raw: string,
  options: { registry?: ModelRegistry } = {},
): SetDraftFieldResult {
  const doc = parseRoleDocument(raw);
  const extensionTools = extensionToolNamesForRole(draft.fields.name, draft.env);
  const validation = validateRoleDocument(doc, {
    policy: draft.operation === "create" || draft.operation === "eject" ? "create" : "legacy",
    roleName: draft.fields.name,
    extensionTools,
  });
  const errors = validation.filter((diag) => diag.severity === "error");
  const dirty = draft.base
    ? raw !== draft.base.raw
    : raw !== renderDraftCandidate({ ...draft, rawEdit: undefined, dirtyFields: draft.dirtyFields.length ? draft.dirtyFields : recalculateDirty({ ...draft, rawEdit: undefined } as RoleDraft) }).content;
  if (errors.length > 0) {
    const next: RoleDraft = {
      ...draft,
      rawEdit: {
        text: raw,
        dirty,
        errors: errors.map((error) => error.message),
        valid: false,
      },
      diagnostics: errors,
    };
    return {
      draft: next,
      accepted: false,
      diagnostics: errors,
    };
  }
  const fields = fieldsFromDocument(draft.fields.name, doc, undefined, extensionTools);
  fields.name = draft.fields.name;
  const nextBaseFields = draft.base?.fields;
  let next: RoleDraft = {
    ...draft,
    fields,
    rawEdit: { text: raw, dirty, errors: [], valid: true },
    diagnostics: [],
  };
  next.dirtyFields = recalculateDirty(next);
  next.capability = evaluateModelAndThinking(fields.model, fields.thinking, options.registry);
  next.permissions = evaluatePermissions({
    data: doc.data,
    roleName: fields.name,
    env: draft.env,
  });
  next.diagnostics = [
    ...validation.filter((diag) => diag.severity === "error"),
    ...next.capability.diagnostics
      .filter((diag) => diag.severity === "error")
      .map((diag) => ({
        code: diag.code,
        ...(diag.field ? { field: diag.field } : {}),
        message: diag.message,
        severity: "error" as const,
      })),
  ];
  void nextBaseFields;
  return { draft: next, accepted: true, diagnostics: [] };
}

export function discardDraftRawEdit(draft: RoleDraft): RoleDraft {
  const next: RoleDraft = { ...draft };
  delete next.rawEdit;
  // Keep the same structured fields as the shared draft. Invalid raw text
  // never overwrote them; valid raw text parsed them from the same document.
  next.dirtyFields = recalculateDirty(next);
  return next;
}

export function evaluateDraft(
  draft: RoleDraft,
  modelRegistry?: ModelRegistry,
  envOverride?: RoleEnvironment,
): DraftEvaluation {
  const errors: RoleFieldDiagnostic[] = [];
  const warnings: RoleFieldDiagnostic[] = [];
  const evalEnv = envOverride ?? draft.env;
  const extensionTools = extensionToolNamesForRole(draft.fields.name, evalEnv);

  let content: string | undefined;
  let changed = false;
  try {
    const rendered = renderDraftCandidate(draft);
    content = rendered.content;
    changed = rendered.changed;
  } catch (error) {
    errors.push({
      code: "render-error",
      message: error instanceof Error ? error.message : String(error),
      severity: "error",
    });
  }

  if (draft.rawEdit && !draft.rawEdit.valid) {
    for (const message of draft.rawEdit.errors) {
      errors.push({ code: "raw-edit-invalid", message, severity: "error" });
    }
  }

  const nameAvailability = nameAvailabilityDiagnostics(
    draft,
    draft.fields.name,
    envOverride ?? draft.env,
  );
  errors.push(...nameAvailability.filter((diag) => diag.severity === "error"));
  warnings.push(...nameAvailability.filter((diag) => diag.severity === "warning"));

  let docForValidation: RoleDocument | undefined;
  if (content !== undefined) {
    docForValidation = parseRoleDocument(content);
    const policy = draft.operation === "create" || draft.operation === "eject" ? "create" : "legacy";
    const documentDiagnostics = validateRoleDocument(docForValidation, {
      policy,
      roleName: draft.fields.name,
      extensionTools,
    });
    errors.push(...documentDiagnostics.filter((diag) => diag.severity === "error"));
    warnings.push(...documentDiagnostics.filter((diag) => diag.severity === "warning"));
  }

  const capability = evaluateModelAndThinking(
    draft.rawEdit?.valid
      ? fieldsFromDocument(draft.fields.name, parseRoleDocument(draft.rawEdit.text), undefined, extensionTools).model
      : draft.fields.model,
    draft.rawEdit?.valid
      ? fieldsFromDocument(draft.fields.name, parseRoleDocument(draft.rawEdit.text), undefined, extensionTools).thinking
      : draft.fields.thinking,
    modelRegistry,
  );
  for (const diag of capability.diagnostics) {
    const converted: RoleFieldDiagnostic = {
      code: diag.code,
      ...(diag.field ? { field: diag.field } : {}),
      message: diag.message,
      severity: diag.severity === "error" ? "error" : "warning",
    };
    if (diag.severity === "error") errors.push(converted);
    else warnings.push(converted);
  }

  // Deduplicate errors by code+field+message.
  const seen = new Set<string>();
  const dedupedErrors = errors.filter((diag) => {
    const key = `${diag.code}|${diag.field ?? ""}|${diag.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const seenWarnings = new Set<string>();
  const dedupedWarnings = warnings.filter((diag) => {
    const key = `${diag.code}|${diag.field ?? ""}|${diag.message}`;
    if (seenWarnings.has(key)) return false;
    seenWarnings.add(key);
    return true;
  });

  const dirtyFields = draft.dirtyFields.length ? draft.dirtyFields : recalculateDirty(draft);
  const dirty = draft.rawEdit?.dirty ? true : draftIsDirty(draft);
  const noop =
    draft.operation !== "create" &&
    draft.operation !== "eject" &&
    (draft.base ? content === draft.base.raw : !dirtyAwareChanged(content, draft));
  const requiresUnverifiedConfirm = capability.needsUnverifiedConfirm;

  const permissionsData = content && docForValidation?.valid
    ? docForValidation.data
    : draftFieldsToFrontmatter(draft.fields);
  const permissions = evaluatePermissions({
    data: permissionsData,
    roleName: draft.fields.name,
    env: envOverride ?? draft.env,
  });

  const canSave =
    dedupedErrors.length === 0 &&
    content !== undefined &&
    !(draft.operation !== "create" && draft.operation !== "eject" && !changed && noop);

  return {
    ...(content !== undefined ? { content } : {}),
    errors: dedupedErrors,
    warnings: dedupedWarnings,
    capabilityDiagnostics: capability.diagnostics,
    modelEvaluation: capability,
    permissions,
    dirty,
    noop,
    dirtyFields,
    canSave,
    requiresUnverifiedConfirm,
  };
}

function dirtyAwareChanged(content: string | undefined, draft: RoleDraft): boolean {
  if (!content) return false;
  if (!draft.base) return true;
  return content !== draft.base.raw;
}

export function markDraftConflict(
  draft: RoleDraft,
  conflict: { currentRaw: string; currentVersion?: string; reason: string },
): RoleDraft {
  return {
    ...draft,
    conflict: {
      currentRaw: conflict.currentRaw,
      ...(conflict.currentVersion ? { currentVersion: conflict.currentVersion } : {}),
      reason: conflict.reason,
      detectedAt: Date.now(),
    },
    previewVersion: draft.previewVersion + 1,
  };
}

export function clearDraftConflict(draft: RoleDraft): RoleDraft {
  const next = { ...draft };
  delete next.conflict;
  return next;
}

/**
 * Rebase onto the latest disk content after an explicit manual merge. The
 * merged text becomes the new candidate/preview; baseline becomes disk.
 */
export function rebaseDraftForManualMerge(
  draft: RoleDraft,
  latest: { raw: string; version: string; document: RoleDocument },
  mergedRaw: string,
  registry?: ModelRegistry,
): SetDraftFieldResult {
  const baseDoc = parseRoleDocument(mergedRaw);
  const extensionTools = extensionToolNamesForRole(draft.fields.name, draft.env);
  const parsed = validateRoleDocument(baseDoc, {
    policy: draft.operation === "create" || draft.operation === "eject" ? "create" : "legacy",
    roleName: draft.fields.name,
    extensionTools,
  });
  const errors = parsed.filter((diag) => diag.severity === "error");
  const baseFields = fieldsFromDocument(draft.fields.name, latest.document, undefined, extensionTools);
  const base: DraftBase = {
    raw: latest.raw,
    version: latest.version,
    document: latest.document,
    fields: baseFields,
    operation: draft.operation,
  };
  const fields = fieldsFromDocument(draft.fields.name, baseDoc, undefined, extensionTools);
  fields.name = draft.fields.name;
  let next: RoleDraft = {
    ...draft,
    base,
    fields,
    rawEdit: {
      text: mergedRaw,
      dirty: mergedRaw !== latest.raw,
      errors: errors.map((error) => error.message),
      valid: errors.length === 0,
    },
    diagnostics: errors,
    previewVersion: draft.previewVersion + 1,
  };
  delete next.conflict;
  next.dirtyFields = recalculateDirty(next);
  next.capability = evaluateModelAndThinking(next.fields.model, next.fields.thinking, registry);
  const evaluation = evaluateDraft(next, registry);
  if (!evaluation.canSave) {
    // invalid merged text still returns draft for repair, accepted false
    return { draft: next, accepted: false, diagnostics: evaluation.errors };
  }
  return { draft: next, accepted: true, diagnostics: [] };
}

/** Rebase fields onto latest disk while preserving draft edits for diff/review. */
export function rebaseDraftOntoLatest(
  draft: RoleDraft,
  latest: { raw: string; version: string; document: RoleDocument },
  registry?: ModelRegistry,
): RoleDraft {
  const extensionTools = extensionToolNamesForRole(draft.fields.name, draft.env);
  const latestFields = fieldsFromDocument(draft.fields.name, latest.document, undefined, extensionTools);
  const mergedFields: DraftFields = { ...latestFields };
  const base: DraftBase = {
    raw: latest.raw,
    version: latest.version,
    document: latest.document,
    fields: latestFields,
    operation: draft.operation,
  };
  // Keep the user's draft field values, but make them relative to the new base.
  for (const field of draft.dirtyFields) {
    (mergedFields as unknown as Record<string, unknown>)[field] = draft.fields[field];
  }
  const next: RoleDraft = {
    ...draft,
    base,
    fields: mergedFields,
    rawEdit: undefined,
    previewVersion: draft.previewVersion + 1,
  };
  delete next.rawEdit;
  delete next.conflict;
  next.dirtyFields = recalculateDirty(next);
  next.capability = evaluateModelAndThinking(next.fields.model, next.fields.thinking, registry);
  return next;
}

/** Used for delete/reset confirmation workflows without creating an edit draft. */
export function canDeletePureDisabledStubForBuiltin(target: RoleTarget, doc: RoleDocument): boolean {
  return target.hasBuiltin && isPureDisabledStub(doc);
}

export function draftEnabledState(doc: RoleDocument): boolean {
  return documentEnabledValue(doc);
}
