/**
 * Effective role view: selected copy vs. active source, permissions, model
 * capability and skill availability. All values come from loader-equivalent
 * parsing of the selected raw document; nothing is inferred from a role name.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isSymlink, safeReadFile } from "../../memory.js";
import { getSkillRoots } from "../../skill-loader.js";
import { join } from "node:path";
import { t } from "../../i18n.js";
import { BUILTIN_TOOL_NAMES } from "../../agent-types.js";
import {
  loadAgentSourceCopies,
  type AgentSourceCopies,
  type AgentSourceCopy,
} from "../../custom-agents.js";
import { READ_ONLY_TOOLS } from "../../readonly-helpers.js";
import type { AgentConfig } from "../../types.js";
import type { ModelRegistry } from "../../model-resolver.js";
import {
  evaluateModelAndThinking,
  type ModelCapability,
  type RoleCapabilityDiagnostic,
  type ThinkingCapability,
} from "./model-capability.js";
import {
  parseRoleDocument,
  type RoleDocument,
} from "./role-document.js";
import {
  findBuiltinRole,
  listRoleTargets,
  normalizePathForCompare,
  type RoleEnvironment,
  type RoleScope,
  type RoleTarget,
} from "./role-target.js";
import { validateRoleFields, validateToolsValue } from "./validation.js";
import {
  listWorkerExtensionToolCatalog,
  previewWorkerExtensions,
} from "../worker-extensions.js";

/**
 * Statically audited extension tool names for this role (global registry +
 * role listing + source audit only; never imports or executes a module).
 * Failures fail closed: no extension tool names are accepted.
 */
export function extensionToolNamesForRole(roleName: string, env: RoleEnvironment): string[] {
  try {
    return listWorkerExtensionToolCatalog({ roleName, agentDir: env.agentDir }).toolNames;
  } catch {
    return [];
  }
}

export interface RoleExternalExtensionEntry {
  name: string;
  trusted: boolean;
  allowed: boolean;
  effective: boolean;
  reason?: string;
}

/**
 * Saved external-extension selection versus effective execution scope.
 * Saved `true` means "inherit allowed external extensions" (no explicit
 * false); it never authorizes untrusted code by itself.
 */
export interface RoleExternalExtensionView {
  saved: true | string[] | false;
  savedMode: "inherit" | "disabled" | "selected";
  effective: string[];
  /** Trusted and role-compatible external extension names. */
  trusted: string[];
  entries: RoleExternalExtensionEntry[];
  blocked: { name: string; reason: string }[];
  restrictionReasons: string[];
  /** Legacy explicit true/name declarations are evaluated but never trusted implicitly. */
  legacy: boolean;
}

export interface RolePermissionView {
  declaredTools: "default" | "none" | "list" | "wildcard" | "invalid";
  declaredToolsLabel: string;
  effectiveTools: string[];
  deniedTools: { name: string; reason: string }[];
  extensions: true | string[] | false;
  externalExtensions: RoleExternalExtensionView;
  skills: true | string[] | false;
  computerUse: boolean;
  computerUseLabel: string;
  skillsStatus: "inherit" | "disabled" | "selected" | "unverified";
  discoveredSkills: string[];
  configuredSkillsNotFound: string[];
  skillsNote?: string;
  readOnlyPreset: boolean;
  readOnlyEnforced: boolean;
  notes: string[];
}

export interface RoleEffectiveView {
  target: RoleTarget;
  document?: RoleDocument;
  raw?: string;
  config?: AgentConfig;
  parseErrors: string[];
  enabled: boolean;
  /** Higher-priority copy that shadows this selected target, if any. */
  shadowed: boolean;
  shadowedBy?: RoleTarget;
  /** Whether this selected target is the current effective source. */
  active: boolean;
  effectiveSource?: RoleTarget;
  /** True when the effective source itself is disabled/invalid. */
  effectiveBlocked: boolean;
  modelCapability: ModelCapability;
  thinkingCapability: ThinkingCapability;
  permissions: RolePermissionView;
  capabilityDiagnostics: RoleCapabilityDiagnostic[];
  sourceDiagnostics: string[];
}

export function isReadOnlyRoleName(name: string): boolean {
  return ["explore", "plan", "analysis"].includes(name.toLowerCase());
}

export function dataForBuiltin(config: AgentConfig): Record<string, unknown> {
  const data: Record<string, unknown> = {
    description: config.description,
  };
  if (config.displayName) data.display_name = config.displayName;
  if (config.builtinToolNames !== undefined) data.tools = [...config.builtinToolNames];
  if (config.disallowedTools?.length) data.disallowed_tools = [...config.disallowedTools];
  if (config.extensions !== true) data.extensions = config.extensions;
  if (config.skills !== true) data.skills = config.skills;
  if (config.model) data.model = config.model;
  if (config.thinking) data.thinking = config.thinking;
  if (config.maxTurns !== undefined) data.max_turns = config.maxTurns;
  if (config.promptMode) data.prompt_mode = config.promptMode;
  if (config.enabled === false) data.enabled = false;
  return data;
}

function sourcePriority(scope: RoleScope): number {
  return scope === "project" ? 0 : scope === "global" ? 1 : 2;
}

function findParsedCopy(copies: AgentSourceCopies, target: RoleTarget): AgentSourceCopy | undefined {
  if (target.scope === "builtin") {
    const builtin = copies.builtin.find(
      (copy) => copy.name.toLowerCase() === target.roleName.toLowerCase(),
    );
    return builtin;
  }
  if (!target.path) return undefined;
  const wanted = normalizePathForCompare(target.path);
  const bucket = target.scope === "project" ? copies.project : copies.global;
  return bucket.find((copy) => copy.path && normalizePathForCompare(copy.path) === wanted);
}

function loadDocumentForTarget(
  env: RoleEnvironment,
  target: RoleTarget,
  config?: AgentConfig,
): { document?: RoleDocument; raw?: string; errors: string[] } {
  if (target.scope === "builtin") {
    if (!config) return { errors: ["built-in definition not found"] };
    // A builtin is not a file; synthetic mapping for field display.
    const data = dataForBuiltin(config);
    const synthetic = `---\n${Object.entries(data)
      .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
      .join("\n")}\n---\n\n${config.systemPrompt ?? ""}\n`;
    const document = parseRoleDocument(synthetic);
    return { document, raw: synthetic, errors: [] };
  }
  if (target.issue) return { errors: [target.issue] };
  if (!target.path) return { errors: ["role target has no path"] };
  if (target.scope === "project" && !env.projectTrusted) {
    return { errors: ["project is not trusted; project role content is not read"] };
  }
  try {
    const raw = readFileSync(target.path, "utf8");
    const document = parseRoleDocument(raw);
    return {
      document,
      raw,
      errors: document.valid ? [] : document.diagnostics.map((d) => d.message),
    };
  } catch (error) {
    return { errors: [`unable to read role content: ${(error as Error).message}`] };
  }
}

function discoverSkills(
  env: RoleEnvironment,
): { names: string[]; note?: string } {
  const names = new Set<string>();
  let unverified = false;
  for (const root of getSkillRoots(env.cwd, env.projectTrusted, env.agentDir)) {
    if (!existsSync(root) || isSymlink(root)) continue;
    const queue = [root];
    while (queue.length) {
      const dir = queue.shift()!;
      try {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
          const path = join(dir, entry.name);
          if (entry.isDirectory()) {
            const skill = join(path, "SKILL.md");
            if (existsSync(skill)) { if (safeReadFile(skill) !== undefined) names.add(entry.name); }
            else queue.push(path);
          } else if (dir === root && entry.isFile() && entry.name.endsWith(".md") && safeReadFile(path) !== undefined) {
            names.add(entry.name.slice(0, -3));
          }
        }
      } catch { unverified = true; }
    }
  }
  return {
    names: [...names].sort(),
    ...(unverified ? { note: t("Some skill directories could not be read; availability is unverified.", "部分技能目录无法读取；可用性未验证。") } : {}),
  };
}

function uniqueSortedNames(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function savedExtensionMode(saved: true | string[] | false): RoleExternalExtensionView["savedMode"] {
  if (saved === true) return "inherit";
  if (saved === false) return "disabled";
  return "selected";
}

export function externalExtensionsSavedLabel(
  view: Pick<RoleExternalExtensionView, "saved" | "savedMode">,
): string {
  if (view.savedMode === "inherit") {
    return t("inherit allowed external extensions", "继承已允许的外部扩展");
  }
  if (view.savedMode === "disabled") {
    return t("none (disabled)", "无（禁用外部扩展）");
  }
  return Array.isArray(view.saved) && view.saved.length > 0
    ? view.saved.join(", ")
    : t("none (disabled)", "无（禁用外部扩展）");
}

export function externalExtensionsEffectiveLabel(
  view: Pick<RoleExternalExtensionView, "effective">,
): string {
  return view.effective.length > 0 ? view.effective.join(", ") : t("none", "无");
}

/**
 * The static preflight effective list is never presented as "already active":
 * the loader re-verifies hash/audit/tool authorization at dispatch time.
 */
export function externalExtensionsEffectiveLine(
  view: Pick<RoleExternalExtensionView, "effective">,
): string {
  return t(
    `Preflight effective (re-verified at dispatch): ${externalExtensionsEffectiveLabel(view)} · Forge core management remains active`,
    `预检生效（派遣时再次核验）：${externalExtensionsEffectiveLabel(view)} · Forge 核心管理仍生效`,
  );
}

export function externalExtensionsSummary(
  view: Pick<RoleExternalExtensionView, "saved" | "savedMode" | "effective">,
): string {
  return t(
    `saved ${externalExtensionsSavedLabel(view)}; preflight effective ${externalExtensionsEffectiveLabel(view)} (re-verified at dispatch) · Forge core management remains active`,
    `保存 ${externalExtensionsSavedLabel(view)}；预检生效 ${externalExtensionsEffectiveLabel(view)}（派遣时再次核验）· Forge 核心管理仍生效`,
  );
}

/**
 * Resolve the saved external-extension selection into its effective scope.
 * The trust module is the single authority for trusted sources; this function
 * only normalizes saved/effective state and never trusts names on its own.
 */
export function evaluateExternalExtensions(input: {
  roleName: string;
  saved: true | string[] | false;
  legacy?: boolean;
  readOnlyPreset?: boolean;
  env: RoleEnvironment;
  authorizedTools?: readonly string[];
}): RoleExternalExtensionView {
  const saved = input.saved;
  const savedMode = savedExtensionMode(saved);
  const legacy = input.legacy ?? false;
  const readOnly = input.readOnlyPreset ?? false;
  const selection = Array.isArray(saved) ? uniqueSortedNames(saved) : [];
  const restrictionReasons = new Set<string>();
  const baseInput = {
    roleName: input.roleName,
    authorizedTools: [...(input.authorizedTools ?? [])],
    readOnly,
    agentDir: input.env.agentDir,
  };
  let preview: ReturnType<typeof previewWorkerExtensions> | undefined;
  let inheritPreview: ReturnType<typeof previewWorkerExtensions> | undefined;
  try {
    preview = previewWorkerExtensions({ ...baseInput, extensions: saved });
    inheritPreview = savedMode === "inherit"
      ? preview
      : previewWorkerExtensions({ ...baseInput, extensions: true });
  } catch (error) {
    restrictionReasons.add(t(
      `Worker extension trust preview unavailable: ${error instanceof Error ? error.message : String(error)}`,
      `Worker 外部扩展信任预览不可用：${error instanceof Error ? error.message : String(error)}`,
    ));
  }
  if (savedMode !== "disabled") {
    for (const reason of [...(preview?.restrictions ?? []), ...(inheritPreview?.restrictions ?? [])]) {
      if (reason.trim()) restrictionReasons.add(reason);
    }
    for (const registryError of [preview?.registryError, inheritPreview?.registryError]) {
      if (registryError) {
        restrictionReasons.add(t(
          `External extension trust registry unavailable: ${registryError}`,
          `外部扩展信任登记不可用：${registryError}`,
        ));
      }
    }
  }

  // Inherit preview is the authoritative list of trusted, role-compatible names.
  const trustedEntries = (inheritPreview?.entries ?? [])
    .filter((entry) => entry.status === "effective");
  const trusted = uniqueSortedNames(trustedEntries.map((entry) => entry.name));
  const previewEntryByName = new Map<string, (typeof trustedEntries)[number]>();
  for (const entry of [
    ...trustedEntries,
    ...(inheritPreview?.entries ?? []).filter((entry) => entry.status !== "not-selected"),
    ...(preview?.entries ?? []),
  ]) {
    const name = entry.name.trim();
    if (name && !previewEntryByName.has(name)) previewEntryByName.set(name, entry);
  }

  let effective: string[];
  let preflightBlocked = false;
  if (readOnly) {
    effective = [];
    if (!restrictionReasons.size) {
      restrictionReasons.add(t(
        `Read-only role "${input.roleName}" does not execute third-party external extensions.`,
        `只读角色「${input.roleName}」不执行第三方外部扩展。`,
      ));
    }
  } else if (savedMode === "disabled") {
    effective = [];
    restrictionReasons.add(t(
      "External extensions are disabled for this role.",
      "此角色已禁用外部扩展。",
    ));
  } else {
    // The preview result is the authority, including a blocked batch: when the
    // whole batch is blocked, `preview.effective` is empty and nothing here is
    // presented as active. The loader re-verifies everything at dispatch time.
    if (preview?.blocked) {
      preflightBlocked = true;
      restrictionReasons.add(t(
        "Preflight blocked this batch of external extensions; none will run until the cause is resolved.",
        "预检拒绝了这批外部扩展；在原因解决前一个都不会运行。",
      ));
    }
    const previewEffective = new Set(uniqueSortedNames(preview?.effective ?? []));
    effective = savedMode === "inherit"
      ? uniqueSortedNames(preview?.effective ?? [])
      : selection.filter((name) => previewEffective.has(name));
    if (preflightBlocked) effective = [];
  }
  if (readOnly) effective = [];

  const blockedByName = new Map<string, string>();
  if (savedMode === "selected") {
    for (const name of selection) {
      if (effective.includes(name)) continue;
      const previewEntry = (preview?.entries ?? []).find((entry) => entry.name.trim() === name);
      const reason = previewEntry?.reason
        ?? (readOnly
          ? t("read-only role cannot execute third-party external extensions", "只读角色不能执行第三方外部扩展")
          : !trusted.includes(name)
            ? t("not in the trusted external extension registry for this role", "不在该角色已信任的外部扩展登记中")
            : t("restricted by current trust or worker restrictions", "受当前信任或 Worker 限制约束"));
      blockedByName.set(name, reason);
    }
  }
  const entryNames = new Set<string>([
    ...trusted,
    ...selection,
  ]);
  const entries: RoleExternalExtensionEntry[] = [...entryNames]
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      const isTrusted = trusted.includes(name);
      const previewEntry = previewEntryByName.get(name);
      const allowed = isTrusted;
      const reason = blockedByName.get(name)
        ?? (!isTrusted && savedMode === "selected" ? previewEntry?.reason : undefined);
      return {
        name,
        trusted: isTrusted,
        allowed,
        effective: effective.includes(name),
        ...(reason ? { reason } : {}),
      };
    });
  return {
    saved,
    savedMode,
    effective,
    trusted,
    entries,
    blocked: [...blockedByName.entries()]
      .map(([name, reason]) => ({ name, reason }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    restrictionReasons: [...restrictionReasons],
    legacy,
  };
}

export function evaluatePermissions(input: {
  data: Record<string, unknown>;
  config?: AgentConfig;
  roleName: string;
  env: RoleEnvironment;
  discoveredSkills?: () => ReturnType<typeof discoverSkills>;
}): RolePermissionView {
  const { data, config, roleName, env } = input;
  const extensionTools = extensionToolNamesForRole(roleName, env);
  const declared = validateToolsValue(data.tools, { extensionTools });
  const readOnlyPreset = isReadOnlyRoleName(roleName);

  let declaredTools: RolePermissionView["declaredTools"] = declared.state;
  if (declared.state === "invalid" && !readOnlyPreset) {
    // Keep invalid state; effective tools are not granted from invalid data.
  }
  if (data.tools === undefined && config?.toolsSpecified === false) {
    declaredTools = "default";
  } else if (data.tools === undefined && config?.toolsSpecified !== undefined) {
    declaredTools = config.toolsSpecified ? "list" : "default";
  }

  const deniedTools: { name: string; reason: string }[] = [];
  const disallowedFromData = data.disallowed_tools;
  const disallowed = new Set<string>();
  if (typeof disallowedFromData === "string") {
    for (const item of disallowedFromData.split(",")) {
      const trimmed = item.trim();
      if (trimmed) disallowed.add(trimmed);
    }
  } else if (Array.isArray(disallowedFromData)) {
    for (const item of disallowedFromData) {
      if (typeof item === "string" && item.trim()) disallowed.add(item.trim());
    }
  }
  for (const tool of config?.disallowedTools ?? []) disallowed.add(tool);

  let tools: string[];
  if (declaredTools === "invalid") {
    tools = [];
  } else if (declaredTools === "default") {
    tools = [...BUILTIN_TOOL_NAMES];
  } else if (declaredTools === "none") {
    tools = [];
  } else {
    const rawTools = declared.tools ?? (config?.builtinToolNames ? [...config.builtinToolNames] : []);
    if (rawTools.includes("*")) {
      // Wildcard expands only built-ins; explicitly listed extension tools are
      // preserved, and no other registered extension tool is auto-added.
      const explicitExtensionTools = rawTools.filter(
        (tool) => tool !== "*" && extensionTools.includes(tool),
      );
      tools = [...new Set([...BUILTIN_TOOL_NAMES, ...explicitExtensionTools])];
    } else {
      tools = rawTools;
    }
  }
  // Disallowed tools are always subtracted before read-only bounding, matching
  // delegation/runner tool resolution.
  tools = tools.filter((tool) => !disallowed.has(tool));
  // Built-in read-only roles and overrides use those names are always bounded
  // to READ_ONLY_TOOLS by agent-types.getConfig at execution time.
  const effectiveTools = readOnlyPreset
    ? tools.filter((tool) => (READ_ONLY_TOOLS as readonly string[]).includes(tool))
    : tools;

  for (const tool of BUILTIN_TOOL_NAMES) {
    if (!effectiveTools.includes(tool)) {
      const reason = readOnlyPreset
        ? `read-only built-in role "${roleName}" restricts tools to ${READ_ONLY_TOOLS.join(", ")}`
        : disallowed.has(tool)
          ? "listed in disallowed_tools"
          : declaredTools === "none"
            ? "tools: none"
            : declaredTools === "invalid"
              ? "invalid tools declaration"
              : "not in declared tool allowlist";
      deniedTools.push({ name: tool, reason });
    }
  }
  if (readOnlyPreset && tools.some((tool) => !(READ_ONLY_TOOLS as readonly string[]).includes(tool))) {
    // This tool was filtered out above; deniedTools already covers it.
  }

  const rawExtensions = data.extensions !== undefined ? data.extensions : data.inherit_extensions;
  const legacyExtensions =
    rawExtensions === true ||
    (rawExtensions !== undefined &&
      rawExtensions !== "inherit" &&
      rawExtensions !== false &&
      rawExtensions !== "none" &&
      !(typeof rawExtensions === "string" && rawExtensions.trim() === ""));
  let extensions: true | string[] | false;
  if (rawExtensions === false || rawExtensions === "none" || (rawExtensions === undefined && config?.extensions === false)) {
    extensions = false;
  } else if (Array.isArray(rawExtensions)) {
    const names = rawExtensions.map(String).filter((name) => name.trim() !== "");
    extensions = names.length > 0 ? names : false;
  } else if (typeof rawExtensions === "string" && rawExtensions.trim() && rawExtensions !== "inherit") {
    const names = rawExtensions.split(",").map((entry) => entry.trim()).filter(Boolean);
    extensions = names.length > 0 ? names : false;
  } else if (rawExtensions === undefined && config && Array.isArray(config.extensions)) {
    extensions = [...config.extensions];
  } else {
    extensions = true;
  }
  if (readOnlyPreset) extensions = false;
  const externalExtensions = evaluateExternalExtensions({
    roleName,
    saved: extensions,
    legacy: legacyExtensions,
    readOnlyPreset,
    env,
    authorizedTools: effectiveTools,
  });

  const rawSkills = data.skills !== undefined ? data.skills : data.inherit_skills;
  let skills: true | string[] | false;
  if (rawSkills === false || rawSkills === "none" || (rawSkills === undefined && config?.skills === false)) {
    skills = false;
  } else if (Array.isArray(rawSkills)) {
    const names = rawSkills.map(String).filter((name) => name.trim() !== "");
    skills = names.length > 0 ? names : false;
  } else if (typeof rawSkills === "string" && rawSkills.trim() && rawSkills !== "inherit") {
    const names = rawSkills.split(",").map((entry) => entry.trim()).filter(Boolean);
    skills = names.length > 0 ? names : false;
  } else if (rawSkills === undefined && config && Array.isArray(config.skills)) {
    skills = [...config.skills];
  } else {
    skills = true;
  }

  const discovered = skills === false ? { names: [] as string[], note: undefined } : (input.discoveredSkills?.() ?? discoverSkills(env));
  let skillsStatus: RolePermissionView["skillsStatus"];
  let configuredSkillsNotFound: string[] = [];
  let skillsNote = discovered.note;
  if (skills === false) {
    skillsStatus = "disabled";
  } else if (skills === true) {
    skillsStatus = "inherit";
  } else {
    skillsStatus = "selected";
    configuredSkillsNotFound = skills.filter((skill) => !discovered.names.includes(skill));
    if (skillsNote) skillsStatus = "unverified";
    else if (configuredSkillsNotFound.length > 0) {
      skillsNote = t(`Configured skill(s) not discovered: ${configuredSkillsNotFound.join(", ")}.`, `未发现已配置的技能：${configuredSkillsNotFound.join(", ")}。`);
    }
  }

  const notes: string[] = [];
  if (declaredTools === "default") {
    notes.push(t(`Default tools: all built-in tools (${BUILTIN_TOOL_NAMES.join(", ")}) subject to runtime restrictions.`, `默认工具：所有内置工具（${BUILTIN_TOOL_NAMES.join(", ")}），受运行时限制。`));
  }
  if (declaredTools === "wildcard") {
    notes.push(t("tools: '*' expands to all built-in tools at runtime.", "tools: '*' 在运行时展开为所有内置工具。"));
  }
  notes.push(t(
    `External extensions: ${externalExtensionsSummary(externalExtensions)}.`,
    `外部扩展：${externalExtensionsSummary(externalExtensions)}。`,
  ));
  for (const reason of externalExtensions.restrictionReasons) {
    notes.push(t(`External extensions restricted: ${reason}`, `外部扩展受限：${reason}`));
  }
  for (const blocked of externalExtensions.blocked) {
    notes.push(t(`External extension "${blocked.name}" not effective: ${blocked.reason}`, `外部扩展「${blocked.name}」未生效：${blocked.reason}`));
  }
  if (readOnlyPreset) {
    notes.push(t(`Built-in read-only role is bounded to ${READ_ONLY_TOOLS.join(", ")} and extensions: false.`, `内置只读角色限于 ${READ_ONLY_TOOLS.join(", ")} 且 extensions: false。`));
  }

  const readOnlyEnforced =
    effectiveTools.every((tool) => ["read", "grep", "find", "ls"].includes(tool)) &&
    !effectiveTools.some((tool) => ["bash", "edit", "write"].includes(tool));

  const rawComputerUse = data.computer_use !== undefined ? data.computer_use : config?.computerUse;
  let computerUse = true;
  if (rawComputerUse === false || (typeof rawComputerUse === "string" && rawComputerUse.toLowerCase() === "false")) {
    computerUse = false;
  } else if (rawComputerUse === true || rawComputerUse === undefined || (typeof rawComputerUse === "string" && rawComputerUse.toLowerCase() === "true")) {
    computerUse = true;
  } else {
    computerUse = false;
  }
  if (readOnlyPreset || effectiveTools.length === 0 || (declaredTools !== "default" && declaredTools !== "wildcard" && !["computer", "computer_status"].some((name) => effectiveTools.includes(name)))) {
    computerUse = false;
  }
  if (computerUse && disallowed.has("computer") && disallowed.has("computer_status")) computerUse = false;
  const computerUseLabel = computerUse ? "enabled" : "disabled";

  return {
    declaredTools,
    declaredToolsLabel:
      declaredTools === "default"
        ? "default (all built-in tools)"
        : declaredTools === "none"
          ? "none"
          : declaredTools === "invalid"
            ? "invalid declaration"
            : declaredTools === "wildcard"
              ? "wildcard (*)"
              : effectiveTools.join(", ") || "none",
    effectiveTools,
    deniedTools,
    extensions,
    externalExtensions,
    skills,
    computerUse,
    computerUseLabel,
    skillsStatus,
    discoveredSkills: discovered.names,
    configuredSkillsNotFound,
    ...(skillsNote ? { skillsNote } : {}),
    readOnlyPreset,
    readOnlyEnforced,
    notes,
  };
}

/**
 * Build effective views for all target copies (plus the selected map).
 * Reads are trust-gated inside loadAgentSourceCopies; untrusted project files
 * never reach this projection.
 */
export async function buildRoleEffectiveViews(
  env: RoleEnvironment,
  modelRegistry: ModelRegistry | undefined,
  explicitTargets?: RoleTarget[],
): Promise<RoleEffectiveView[]> {
  const targets = explicitTargets ?? listRoleTargets(env);
  const copies = await loadAgentSourceCopies(env.cwd, {
    projectTrusted: env.projectTrusted,
    agentDir: env.agentDir,
  });

  const targetsByName = new Map<string, RoleTarget[]>();
  for (const target of targets) {
    const key = target.roleName.toLowerCase();
    const list = targetsByName.get(key) ?? [];
    list.push(target);
    targetsByName.set(key, list);
  }

  const effectiveByKey = new Map<string, RoleTarget>();
  for (const [lowerName, list] of targetsByName) {
    const ordered = [...list].sort((a, b) => sourcePriority(a.scope) - sourcePriority(b.scope));
    // A built-in with no file copy is the embedded definition. If file copies
    // exist, they are the effective source by priority (project > global).
    const firstExisting = ordered.find((target) => (target.exists || target.issue) && target.scope !== "builtin" && (target.scope !== "project" || env.projectTrusted))
      ?? ordered.find((target) => target.scope === "builtin" && target.exists);
    if (firstExisting) {
      for (const target of list) {
        if (target === firstExisting) effectiveByKey.set(target.key, target);
      }
      // Lower-priority copies are shadowed by the highest existing copy; the
      // highest copy itself is the effective source even when disabled.
      for (const target of list) {
        if (sourcePriority(target.scope) > sourcePriority(firstExisting.scope)) {
          // Mark by absence: effectiveByKey only contains firstExisting.
        }
      }
    }
    void lowerName;
  }

  const views: RoleEffectiveView[] = [];
  let discovered: ReturnType<typeof discoverSkills> | undefined;
  for (const target of targets) {
    if (target.scope !== "builtin" && !target.exists && !target.issue) {
      // Built-in targets are always listed; nonexistent file targets can still
      // be explicit create targets and should show as empty rather than copied.
    }
    const copy = findParsedCopy(copies, target);
    const config = copy?.config ?? (target.scope === "builtin" ? target.builtinConfig : undefined);
    const loaded = loadDocumentForTarget(env, target, target.scope === "builtin" ? target.builtinConfig : undefined);
    const parseErrors = [...loaded.errors];
    if (copy?.errors?.length) parseErrors.push(...copy.errors);
    const data = loaded.document?.valid
      ? loaded.document.data
      : target.scope === "builtin" && config
        ? dataForBuiltin(config)
        : {};
    const roleName = target.roleName;
    const modelEval = evaluateModelAndThinking(
      typeof data.model === "string" ? data.model : config?.model,
      typeof data.thinking === "string" ? data.thinking : config?.thinking,
      modelRegistry,
    );
    if (parseErrors.length === 0 && loaded.document) {
      for (const diag of validateRoleFields(data, {
        policy: "legacy",
        roleName,
        extensionTools: extensionToolNamesForRole(roleName, env),
      })) {
        if (diag.severity === "error") parseErrors.push(diag.message);
      }
    }
    const permissions = evaluatePermissions({ data, config, roleName, env, discoveredSkills: () => discovered ??= discoverSkills(env) });

    const siblings = targetsByName.get(roleName.toLowerCase()) ?? [];
    const higher = siblings
      .filter((other) => (other.exists || other.issue) && (other.scope !== "project" || env.projectTrusted) && sourcePriority(other.scope) < sourcePriority(target.scope))
      .sort((a, b) => sourcePriority(a.scope) - sourcePriority(b.scope))[0];
    const effectiveKey = effectiveByKey.get(target.key);
    const active = effectiveKey?.key === target.key;
    const effectiveSource = effectiveKey;
    const effectiveCopy = effectiveSource ? findParsedCopy(copies, effectiveSource) : undefined;
    const effectiveBlocked =
      !effectiveSource ||
      (effectiveCopy?.config.enabled === false) ||
      (effectiveSource.key === target.key && parseErrors.length > 0);

    const sourceDiagnostics: string[] = [];
    if (target.scope === "project" && !env.projectTrusted) {
      sourceDiagnostics.push(t("Project is not trusted: project role content is neither read nor applied.", "项目未受信任：项目角色内容既不会读取也不会生效。"));
    }
    if (!active) {
      const blocker = effectiveSource ?? higher;
      if (blocker) {
        sourceDiagnostics.push(t(
          `${target.scope === "project" ? "Project" : "Global"} copy is shadowed by ${blocker.scope} copy at ${blocker.path ?? "embedded definition"}.`,
          `${target.scope === "project" ? "项目" : "全局"}副本被位于 ${blocker.path ?? "内嵌定义"} 的 ${blocker.scope === "project" ? "项目" : blocker.scope === "global" ? "全局" : "内置"}副本遮蔽。`,
        ));
      }
    }
    if (active && parseErrors.length > 0) {
      sourceDiagnostics.push(t("Selected copy has parse/validation errors and is not loaded as a valid role.", "所选副本存在解析/校验错误，未作为有效角色加载。"));
    }
    if (effectiveCopy?.config.enabled === false) {
      sourceDiagnostics.push(t("Effective copy is disabled; lower-priority copies do not silently take over.", "生效副本已停用；低优先级副本不会静默接管。"));
    }

    views.push({
      target,
      ...(loaded.document ? { document: loaded.document } : {}),
      ...(loaded.raw !== undefined ? { raw: loaded.raw } : {}),
      ...(config ? { config } : {}),
      parseErrors,
      enabled: config ? config.enabled !== false : false,
      shadowed: higher !== undefined,
      ...(higher ? { shadowedBy: higher } : {}),
      active,
      ...(effectiveSource ? { effectiveSource } : {}),
      effectiveBlocked,
      modelCapability: modelEval.model,
      thinkingCapability: modelEval.thinking,
      permissions,
      capabilityDiagnostics: modelEval.diagnostics,
      sourceDiagnostics,
    });
  }
  return views;
}

export function findEffectiveView(views: RoleEffectiveView[], key: string): RoleEffectiveView | undefined {
  return views.find((view) => view.target.key === key);
}

export function effectiveSourceLabel(view: RoleEffectiveView): string {
  if (!view.effectiveSource) return t("none", "无");
  return view.effectiveSource.scope === "project"
    ? t(`Project (${view.effectiveSource.path})`, `项目（${view.effectiveSource.path}）`)
    : view.effectiveSource.scope === "global"
      ? t(`Global (${view.effectiveSource.path})`, `全局（${view.effectiveSource.path}）`)
      : t("Built-in", "内置");
}

export function roleStatusLabel(view: RoleEffectiveView): string {
  if (view.parseErrors.length > 0) return view.active ? t("parse error", "解析错误") : t("shadowed / invalid", "被遮蔽 / 无效");
  if (!view.enabled) return t("disabled", "已停用");
  if (view.active && !view.effectiveBlocked) return t("active", "生效中");
  if (view.shadowed) return t("shadowed", "被遮蔽");
  if (view.active && view.effectiveBlocked) return t("blocked", "被阻塞");
  return view.target.exists ? t("available", "可用") : t("not created", "尚未创建");
}

export function summarizeEffectiveForView(view: RoleEffectiveView): string[] {
  const lines: string[] = [];
  lines.push(`Role: ${view.target.roleName}`);
  lines.push(`Editing: ${view.target.scope === "project" ? "Project" : view.target.scope === "global" ? "Global" : "Built-in"}${view.target.path ? ` (${view.target.path})` : ""}`);
  lines.push(`Effective source: ${effectiveSourceLabel(view)}`);
  lines.push(`Status: ${roleStatusLabel(view)}${view.shadowed && view.shadowedBy ? ` (shadowed by ${view.shadowedBy.scope} copy)` : ""}`);
  lines.push(
    `Model: ${view.modelCapability.status}${view.modelCapability.modelRef ? ` ${view.modelCapability.modelRef}` : " (inherit)"}${view.modelCapability.reason ? ` — ${view.modelCapability.reason}` : ""}`,
  );
  lines.push(
    `Thinking: ${view.thinkingCapability.status}${view.thinkingCapability.value ? ` ${view.thinkingCapability.value}` : " (inherit)"}${view.thinkingCapability.reason ? ` — ${view.thinkingCapability.reason}` : ""}`,
  );
  lines.push(`Tools declared: ${view.permissions.declaredToolsLabel}`);
  lines.push(`Effective tools: ${view.permissions.effectiveTools.join(", ") || "none"}`);
  lines.push(`Desktop tools: ${view.permissions.computerUseLabel}`);
  lines.push(`External extensions: ${externalExtensionsSummary(view.permissions.externalExtensions)}`);
  for (const blocked of view.permissions.externalExtensions.blocked) {
    lines.push(`External extension blocked: ${blocked.name} — ${blocked.reason}`);
  }
  for (const reason of view.permissions.externalExtensions.restrictionReasons) {
    lines.push(`External extension restriction: ${reason}`);
  }
  lines.push(`Skills: ${view.permissions.skills === false ? "disabled" : view.permissions.skills === true ? "inherit all" : view.permissions.skills.join(", ")} (${view.permissions.skillsStatus})`);
  for (const note of view.permissions.notes) {
    if (!/^(External extension|外部扩展)/.test(note)) lines.push(`Note: ${note}`);
  }
  for (const diag of view.capabilityDiagnostics) lines.push(`${diag.severity.toUpperCase()} [${diag.field ?? "role"}]: ${diag.message}`);
  for (const error of view.parseErrors) lines.push(`ERROR: ${error}`);
  for (const diagnostic of view.sourceDiagnostics) lines.push(`SOURCE: ${diagnostic}`);
  return lines;
}
