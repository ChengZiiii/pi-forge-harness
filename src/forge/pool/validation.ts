import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOL_NAMES } from "../../agent-types.js";
import { parseThinkingLevel } from "../../types.js";
import { isWindowsReservedName } from "./role-target.js";
import {
  parseRoleDocument,
  type RoleDocument,
  type RoleDocumentDiagnostic,
} from "./role-document.js";

export type RoleValidationPolicy = "legacy" | "create" | "blueprint" | "stub";

export interface RoleValidationOptions {
  policy?: RoleValidationPolicy;
  /** Required for create policy; existing filenames are not renamed. */
  roleName?: string;
  /**
   * Statically audited, globally registered extension tools authorized for
   * this role. Kept explicit so validation never executes extension modules
   * and never accepts arbitrary unknown tool names.
   */
  extensionTools?: readonly string[];
}

export interface ToolsValidationOptions {
  /** Statically audited, role-compatible extension tool names to accept explicitly. */
  extensionTools?: readonly string[];
}

export interface RoleFieldDiagnostic {
  code: string;
  field?: string;
  message: string;
  severity: "error" | "warning";
  suggestion?: string;
}

const KNOWN_FIELDS = new Set([
  "description",
  "display_name",
  "tools",
  "disallowed_tools",
  "extensions",
  "skills",
  "model",
  "thinking",
  "max_turns",
  "prompt_mode",
  "inherit_context",
  "run_in_background",
  "isolated",
  "memory",
  "isolation",
  "validators",
  "enabled",
  "version",
  "template",
  "handoff",
  "computer_use",
  "prompt_compression",
  "inherit_extensions",
  "inherit_skills",
]);

const MAX_NAME_LENGTH = 100;
const MAX_PROMPT_LENGTH = 100000;
const MAX_TOOLS_COUNT = 100;

export function validateRoleName(
  name: string,
  options: { mode?: "create" | "legacy" } = {},
): RoleFieldDiagnostic[] {
  const mode = options.mode ?? "create";
  const diagnostics: RoleFieldDiagnostic[] = [];
  const add = (code: string, message: string, suggestion?: string) => {
    diagnostics.push({
      code,
      field: "name",
      message,
      severity: "error",
      ...(suggestion ? { suggestion } : {}),
    });
  };

  if (typeof name !== "string" || name.length === 0) {
    add("name-required", "Role name is required.");
    return diagnostics;
  }
  if (name.length > MAX_NAME_LENGTH) {
    add("name-too-long", `Role name exceeds maximum length of ${MAX_NAME_LENGTH} characters.`);
  }
  if (/[\\/]/.test(name)) {
    add("name-path-separator", "Role name must not contain path separators.");
  }
  if (name.includes("..")) {
    add("name-traversal", "Role name must not contain '..'.");
  }
  if (/[\x00-\x1F\x7F]/.test(name)) {
    add("name-control", "Role name must not contain control characters.");
  }
  if (mode === "create") {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      add(
        "name-portable",
        "New role names must use ASCII letters, digits, dots, hyphens or underscores and start with a letter or digit.",
      );
    }
    if (/[ .]$/.test(name)) {
      add("name-trailing", "Role name must not end with a space or dot on Windows.");
    }
    if (/[<>:"|?*]/.test(name)) {
      add("name-windows-invalid", "Role name contains characters reserved on Windows.");
    }
    if (isWindowsReservedName(name)) {
      add("name-windows-reserved", `Role name "${name}" is a reserved Windows device name.`);
    }
  } else {
    // Existing loader-legal legacy names are left alone; only remove the
    // unsafe patterns the loader itself rejects. Still surface Windows traps
    // so a newly ejected copy is not surprising.
    if (/[ .]$/.test(name)) {
      diagnostics.push({
        code: "name-trailing-warning",
        field: "name",
        message: "Legacy name ends with a space or dot, which can be ambiguous on Windows.",
        severity: "warning",
      });
    }
    if (isWindowsReservedName(name)) {
      diagnostics.push({
        code: "name-windows-reserved-warning",
        field: "name",
        message: `Legacy name "${name}" is reserved on Windows.`,
        severity: "warning",
      });
    }
  }
  return diagnostics;
}

function isCsvLike(value: unknown): value is string | readonly unknown[] {
  return typeof value === "string" || Array.isArray(value);
}

function parseList(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    return trimmed.split(",").map((item) => item.trim()).filter(Boolean);
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== "string" && typeof item !== "number" && typeof item !== "boolean") {
        return undefined;
      }
      const text = String(item).trim();
      if (text) out.push(text);
    }
    return out;
  }
  return undefined;
}

export interface ToolsValidationResult {
  state: "default" | "none" | "list" | "wildcard" | "invalid";
  tools?: string[];
  error?: string;
}

/** Single source of truth for persisted `tools` semantics (D6/A4). */
export function validateToolsValue(
  value: unknown,
  options: ToolsValidationOptions = {},
): ToolsValidationResult {
  if (value === undefined || value === null) return { state: "default" };
  const extensionTools = new Set((options.extensionTools ?? []).filter((name) => typeof name === "string"));
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return { state: "none", tools: [] };
    if (trimmed.toLowerCase() === "all") {
      return {
        state: "invalid",
        error: "tools: all is not a valid tool name; omit tools for default access or use '*' / an explicit list",
      };
    }
    const parts = trimmed.split(",").map((item) => item.trim()).filter(Boolean);
    return validateToolParts(parts, extensionTools);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return { state: "none", tools: [] };
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item !== "string") {
        return { state: "invalid", error: "tools entries must be built-in tool name strings" };
      }
      const trimmed = item.trim();
      if (trimmed) parts.push(trimmed);
    }
    return validateToolParts(parts, extensionTools);
  }
  return { state: "invalid", error: "tools must be a comma-separated string or a list" };
}

function validateToolParts(
  parts: string[],
  extensionTools: ReadonlySet<string> = new Set(),
): ToolsValidationResult {
  if (parts.length === 0) return { state: "none", tools: [] };
  if (parts.includes("none")) {
    if (parts.length !== 1) {
      return { state: "invalid", error: "tools: none cannot be combined with other tools" };
    }
    return { state: "none", tools: [] };
  }
  const unknown = parts.filter(
    (part) => part !== "*" && !BUILTIN_TOOL_NAMES.includes(part) && !extensionTools.has(part),
  );
  if (unknown.length > 0) {
    return {
      state: "invalid",
      error: `Unknown tool name(s): ${unknown.join(", ")}. Valid built-in tools: ${BUILTIN_TOOL_NAMES.join(", ")}`,
    };
  }
  if (parts.includes("*")) return { state: "wildcard", tools: [...new Set(parts)] };
  return { state: "list", tools: [...new Set(parts)] };
}

export function isBooleanLike(value: unknown): boolean {
  return (
    value === true ||
    value === false ||
    value === "true" ||
    value === "false" ||
    value === "True" ||
    value === "False" ||
    value === "TRUE" ||
    value === "FALSE"
  );
}

function validatePathListValue(
  field: "extensions" | "skills",
  value: unknown,
): RoleFieldDiagnostic | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === true || value === false) return undefined;
  if (typeof value === "string") {
    if (value === "none" || value === "inherit") return undefined;
    if (value.trim().startsWith("[")) {
      return {
        code: "invalid-list",
        field,
        message: `${field} must be true, false, "none", or a comma-separated list of names.`,
        severity: "error",
      };
    }
    return undefined;
  }
  if (Array.isArray(value)) {
    if (value.some((entry) => typeof entry !== "string" || entry.trim().length === 0)) {
      return {
        code: "invalid-list",
        field,
        message: `${field} list entries must be non-empty strings.`,
        severity: "error",
      };
    }
    return undefined;
  }
  return {
    code: "invalid-list",
    field,
    message: `${field} must be inherit (true), disabled (false), or a list of names.`,
    severity: "error",
  };
}

export function splitRoleModelRef(
  value: unknown,
): { provider: string; modelId: string; ref: string } | { error: string } {
  if (typeof value !== "string") {
    return { error: "Model must be a string in provider/modelId form." };
  }
  const ref = value.trim();
  if (!ref || ref !== value) {
    return { error: "Model must be provider/modelId without surrounding whitespace." };
  }
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) {
    return { error: "Model must be provider/modelId (the first '/' splits provider from model ID)." };
  }
  const provider = ref.slice(0, slash);
  const modelId = ref.slice(slash + 1);
  if (!provider || !modelId) {
    return { error: "Model must have a non-empty provider and model ID." };
  }
  if (/\s/.test(ref)) {
    return { error: "Model must not contain whitespace." };
  }
  return { provider, modelId, ref };
}

export function validateRoleFields(
  data: Record<string, unknown>,
  options: RoleValidationOptions = {},
): RoleFieldDiagnostic[] {
  const policy = options.policy ?? "legacy";
  const diagnostics: RoleFieldDiagnostic[] = [];
  const error = (field: string | undefined, code: string, message: string, suggestion?: string) => {
    diagnostics.push({
      code,
      ...(field ? { field } : {}),
      message,
      severity: "error",
      ...(suggestion ? { suggestion } : {}),
    });
  };
  const warning = (field: string | undefined, code: string, message: string, suggestion?: string) => {
    diagnostics.push({
      code,
      ...(field ? { field } : {}),
      message,
      severity: "warning",
      ...(suggestion ? { suggestion } : {}),
    });
  };

  if (policy === "blueprint") {
    for (const key of Object.keys(data)) {
      if (!KNOWN_FIELDS.has(key)) error(key, "unknown-field", `Unknown role field "${key}".`);
    }
  }

  if (policy === "create" && options.roleName !== undefined) {
    diagnostics.push(...validateRoleName(options.roleName, { mode: "create" }));
  }

  // description
  if (data.description !== undefined) {
    if (typeof data.description !== "string") {
      error("description", "invalid-description", "Description must be a string.");
    } else if (data.description.length > MAX_PROMPT_LENGTH) {
      error("description", "description-too-long", "Description is too long.");
    } else if (policy === "create" && data.description.trim() === "") {
      error("description", "description-required", "Description is required.");
    }
  } else if (policy === "create") {
    error("description", "description-required", "Description is required.");
  }

  if (data.display_name !== undefined) {
    if (typeof data.display_name !== "string") {
      error("display_name", "invalid-display-name", "Display name must be a string.");
    } else if (data.display_name.length > MAX_NAME_LENGTH) {
      error("display_name", "display-name-too-long", `Display name exceeds ${MAX_NAME_LENGTH} characters.`);
    }
  }

  if (data.tools !== undefined) {
    const result = validateToolsValue(data.tools, { extensionTools: options.extensionTools });
    if (result.state === "invalid") {
      error(
        "tools",
        "invalid-tools",
        result.error ?? "Invalid tools value.",
        /tools: all/i.test(result.error ?? "")
          ? "Remove the tools field, use tools: none, or replace it with an explicit built-in tool list."
          : undefined,
      );
    } else if (result.state === "wildcard") {
      warning("tools", "wildcard-tools", "Wildcard '*' grants every built-in tool.", "Prefer an explicit list for least privilege.");
    }
    if (result.tools && result.tools.length > MAX_TOOLS_COUNT) {
      error("tools", "too-many-tools", `Too many tools specified (max ${MAX_TOOLS_COUNT}).`);
    }
  }

  if (data.disallowed_tools !== undefined) {
    const list = parseList(data.disallowed_tools);
    if (!list) {
      error("disallowed_tools", "invalid-disallowed-tools", "disallowed_tools must be a list of tool names.");
    } else {
      if (list.length > MAX_TOOLS_COUNT) {
        error("disallowed_tools", "too-many-tools", `Too many disallowed tools (max ${MAX_TOOLS_COUNT}).`);
      }
      const extensionToolSet = new Set(options.extensionTools ?? []);
      const unknown = list.filter(
        (tool) => tool !== "*" && !BUILTIN_TOOL_NAMES.includes(tool) && !extensionToolSet.has(tool),
      );
      if (unknown.length > 0) {
        error("disallowed_tools", "unknown-disallowed-tool", `Unknown disallowed tool name(s): ${unknown.join(", ")}`);
      }
    }
  }

  if (data.extensions !== undefined) {
    const issue = validatePathListValue("extensions", data.extensions);
    if (issue) diagnostics.push(issue);
  }
  if (data.skills !== undefined) {
    const issue = validatePathListValue("skills", data.skills);
    if (issue) diagnostics.push(issue);
  }
  for (const legacyKey of ["inherit_extensions", "inherit_skills"] as const) {
    if (data[legacyKey] !== undefined) {
      const issue = validatePathListValue(
        legacyKey === "inherit_extensions" ? "extensions" : "skills",
        data[legacyKey],
      );
      if (issue) diagnostics.push({ ...issue, field: legacyKey });
    }
  }

  if (data.model !== undefined) {
    const parsed = splitRoleModelRef(data.model);
    if ("error" in parsed) error("model", "invalid-model", parsed.error);
  }

  if (data.thinking !== undefined && parseThinkingLevel(data.thinking) === undefined) {
    error(
      "thinking",
      "invalid-thinking",
      `Invalid thinking level "${String(data.thinking)}". Allowed: off, minimal, low, medium, high, xhigh, max.`,
    );
  }

  if (data.max_turns !== undefined) {
    if (
      typeof data.max_turns !== "number" ||
      !Number.isInteger(data.max_turns) ||
      data.max_turns < 0
    ) {
      error("max_turns", "invalid-max-turns", "max_turns must be a non-negative integer (0 is allowed).");
    }
  }

  if (data.prompt_mode !== undefined) {
    if (data.prompt_mode !== "replace" && data.prompt_mode !== "append") {
      error("prompt_mode", "invalid-prompt-mode", 'prompt_mode must be "replace" or "append".');
    }
  }

  if (data.enabled !== undefined && !isBooleanLike(data.enabled)) {
    error("enabled", "invalid-enabled", "enabled must be true or false.");
  }

  for (const booleanField of ["inherit_context", "run_in_background", "isolated", "handoff", "template", "computer_use"] as const) {
    if (data[booleanField] !== undefined && !isBooleanLike(data[booleanField])) {
      error(booleanField, "invalid-boolean", `${booleanField} must be true or false.`);
    }
  }

  if (
    data.memory !== undefined &&
    !["user", "project", "local"].includes(String(data.memory))
  ) {
    error("memory", "invalid-memory", "memory must be user, project or local.");
  }

  if (data.isolation !== undefined && data.isolation !== "worktree") {
    error("isolation", "invalid-isolation", 'isolation must be "worktree".');
  }

  if (data.prompt_compression !== undefined) {
    if (!["minimal", "balanced", "aggressive"].includes(String(data.prompt_compression))) {
      error("prompt_compression", "invalid-compression", "prompt_compression must be minimal, balanced or aggressive.");
    }
  }

  if (data.validators !== undefined) {
    if (!Array.isArray(data.validators)) {
      error("validators", "invalid-validators", "validators must be a list of { agentId, criteria }.");
    } else {
      for (const entry of data.validators) {
        if (
          !entry ||
          typeof entry !== "object" ||
          typeof (entry as Record<string, unknown>).agentId !== "string" ||
          !((entry as Record<string, unknown>).agentId as string) ||
          !Array.isArray((entry as Record<string, unknown>).criteria) ||
          ((entry as Record<string, unknown>).criteria as unknown[]).length === 0
        ) {
          error("validators", "invalid-validators", "Each validator requires an agentId and non-empty criteria list.");
          break;
        }
      }
    }
  }

  return diagnostics;
}

function toFieldDiagnostics(doc: RoleDocument): RoleFieldDiagnostic[] {
  return doc.diagnostics.map((diagnostic: RoleDocumentDiagnostic) => ({
    code: diagnostic.code,
    message: diagnostic.message,
    severity: "error" as const,
  }));
}

/**
 * Full structural + loader-compatible validation. Both the loss-aware YAML
 * parser and Pi's native `parseFrontmatter` must accept the candidate.
 */
export function validateRoleDocument(
  value: string | RoleDocument,
  options: RoleValidationOptions = {},
): RoleFieldDiagnostic[] {
  const doc = typeof value === "string" ? parseRoleDocument(value) : value;
  if (!doc.valid) return toFieldDiagnostics(doc);

  const diagnostics: RoleFieldDiagnostic[] = [];
  // Pi native parser compatibility (dual validation before any write).
  try {
    const { frontmatter } = parseFrontmatter<Record<string, unknown>>(doc.raw);
    if (frontmatter === null || typeof frontmatter !== "object" || Array.isArray(frontmatter)) {
      diagnostics.push({
        code: "host-parser",
        message: "Pi's role parser did not produce a frontmatter mapping.",
        severity: "error",
      });
    }
  } catch (error) {
    diagnostics.push({
      code: "host-parser",
      message: `Pi's role parser rejected this content: ${(error as Error).message}`,
      severity: "error",
    });
  }

  diagnostics.push(...validateRoleFields(doc.data, options));

  if (options.policy === "blueprint" && typeof doc.data.description === "string" && doc.data.description.trim() === "") {
    diagnostics.push({
      code: "description-required",
      field: "description",
      message: "Description is required.",
      severity: "error",
    });
  }

  if (options.policy === "stub" && Object.keys(doc.data).some((key) => key !== "enabled")) {
    diagnostics.push({
      code: "stub-extra-fields",
      message: "A disabled stub may only contain enabled: false.",
      severity: "error",
    });
  }

  return diagnostics;
}

/** Validate before touching the effective role file; throws on first errors. */
export function validateRoleContent(
  content: string,
  options: RoleValidationOptions = {},
): void {
  const diagnostics = validateRoleDocument(content, { policy: "legacy", ...options });
  const errors = diagnostics.filter((diagnostic) => diagnostic.severity === "error");
  if (errors.length > 0) {
    throw new Error(errors.map((diagnostic) => diagnostic.message).join("; "));
  }
}

/**
 * Backward-compatible compare-before-replace helper. New UI paths go through
 * RoleStore (serialized, trust-aware, identity-verified); this keeps the
 * existing public export working for callers/tests that only have a path.
 */
export async function replaceRoleFile(
  path: string,
  original: string,
  content: string,
  options: RoleValidationOptions = {},
): Promise<void> {
  validateRoleContent(content, options);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", flag: "wx" });
    if (await readFile(path, "utf8") !== original) {
      throw new Error("Role changed while editing; reload and try again");
    }
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}
