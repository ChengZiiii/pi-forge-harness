/**
 * role-resolution.ts — pure trusted role resolution and effective capability snapshots.
 *
 * Precedence is strict and fail-closed: trusted project > global > builtin.
 * Ambiguous same-precedence names (including case-only collisions) are rejected
 * rather than chosen by iteration order. Disabled, missing, and invalid roles
 * block resolution with explicit error messages.
 *
 * Parent, host, and task restrictions are subtractive only: allowlists are
 * intersected, denylists are unioned, and extension/skill permissions are
 * intersected. Extension injection and memory can never add a tool that the
 * role, parent, or host did not already allow, and read-only memory never
 * introduces write/edit tools.
 *
 * This module intentionally has no runtime imports from the rest of `src/` so
 * it can be imported directly by isolated Node tests (`node --test`). The
 * type-only import from `../types.js` is erased by TypeScript and Node's type
 * stripping. Constants mirror `agent-types.ts` / `readonly-helpers.ts`.
 */

import { createHash } from "node:crypto";
import type { AgentConfig, IsolationMode, MemoryScope } from "../types.js";

// ---- Constants mirroring existing role/tool semantics ----

/**
 * The single authoritative built-in tool catalog (unify-tools-and-permission-modes
 * 2.1): the seven tools Pi 1.10.0 actually ships and registers on every session
 * (`createAllToolDefinitions` in dist/core/tools: read, bash, edit, write, grep,
 * find, ls — probe-verified by executing find/ls offline). `find`/`ls` were
 * restored by 2.1; audit B8 had dropped them when the host did not yet provide
 * them. `powershell` stays out: Windows-only host variant, not part of the
 * cross-platform Forge tool surface.
 *
 * This constant lives HERE — the only zero-runtime-import module in `src/` — so
 * both the isolated `node --test` resolution engine and `agent-types.ts` (which
 * re-exports it as `BUILTIN_TOOL_NAMES`) consume one definition. No other file
 * may inline a copy of this list.
 */
export const BUILTIN_TOOL_NAMES: readonly string[] = ["read", "bash", "edit", "write", "grep", "find", "ls"];

/** Tools that may remain under a read-only/planning floor (includes search aliases). */
export const READ_ONLY_TOOL_NAMES: readonly string[] = ["read", "grep", "find", "ls"];

/** Canonical thinking levels (matches `THINKING_LEVELS`); "none" normalizes to "off". */
export const REASONING_LEVELS: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

const BUILTIN_TOOL_SET: ReadonlySet<string> = new Set(BUILTIN_TOOL_NAMES);
const READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(READ_ONLY_TOOL_NAMES);
/** Same orchestration tools excluded from worker sessions in agent-runner.ts. */
const EXCLUDED_CHILD_TOOL_NAMES: readonly string[] = ["Agent", "get_subagent_result", "steer_subagent", "answer_worker_question", "send_subagent_message", "respond_to_coordinator"];

const UNSAFE_ROLE_NAME_RE = /[/\\]|\.\.|[\x00-\x1F]/;
const MAX_ROLE_NAME_LENGTH = 100;
const MAX_TOOL_NAME_LENGTH = 100;
const MAX_NAMED_ITEM_LENGTH = 200;
const MAX_PROMPT_LENGTH = 100000;

const MODEL_RE = /^[^\s/]+\/[^\s]+$/;

// ---- Public types ----

export type RoleSourceName = "project" | "global" | "builtin";
export type RolePermission = true | string[] | false;
export type RolePermissionInput = true | readonly string[] | false;
export type RoleModelMode = "pinned" | "task" | "host" | "inherit";

export type RoleResolutionErrorCode =
  | "invalid_sources"
  | "invalid_role"
  | "role_missing"
  | "role_disabled"
  | "ambiguous_role"
  | "invalid_model"
  | "model_unavailable"
  | "invalid_restriction";

/** Explicit, typed resolution failure. Messages are stable and user-facing. */
export class RoleResolutionError extends Error {
  code: RoleResolutionErrorCode;
  roleName?: string;
  source?: RoleSourceName;

  constructor(
    code: RoleResolutionErrorCode,
    message: string,
    details: { roleName?: string; source?: RoleSourceName } = {},
  ) {
    super(message);
    this.name = "RoleResolutionError";
    this.code = code;
    this.roleName = details.roleName;
    this.source = details.source;
  }
}

export interface RoleSourceEntry {
  /** Name for the entry. For arrays, defaults to `config.name`. */
  name?: string;
  config: AgentConfig;
  /** Optional origin label for diagnostics. */
  path?: string;
}

export type RoleSourceCollection =
  | readonly AgentConfig[]
  | readonly RoleSourceEntry[]
  | ReadonlyMap<string, AgentConfig>
  | Record<string, AgentConfig>
  | AgentConfig;

export type RoleSourceLoader = () => RoleSourceCollection;
export type RoleSourceInput = RoleSourceCollection | RoleSourceLoader;

export interface RoleSourceSet {
  builtin?: RoleSourceInput;
  global?: RoleSourceInput;
  project?: RoleSourceInput;
  /**
   * Project roles are only applied when this is not `false`. Callers that read
   * from an unverified project directory MUST pass the real trust result
   * (`false` when unknown) or omit `project` entirely.
   */
  projectTrusted?: boolean;
}

export type AsyncRoleSourceLoader = () => RoleSourceCollection | Promise<RoleSourceCollection>;
export type AsyncRoleSourceInput = RoleSourceCollection | AsyncRoleSourceLoader;

export interface AsyncRoleSourceSet {
  builtin?: AsyncRoleSourceInput;
  global?: AsyncRoleSourceInput;
  project?: AsyncRoleSourceInput;
  projectTrusted?: boolean;
}

export interface ParentRestrictions {
  /** Parent allowlist floor: effective tools are intersected. */
  allowedTools?: readonly string[];
  /** Parent denylist: always removed. */
  deniedTools?: readonly string[];
  /** Parent's effective extension permission; only shrinks the role's permission. */
  extensions?: RolePermissionInput;
  /** Parent's effective skills permission; only shrinks the role's permission. */
  skills?: RolePermissionInput;
  /** Parent's current model; materialized when the role inherits its model. */
  model?: string;
  /** Parent's current reasoning level (used only when the role does not pin one). */
  reasoning?: string;
  /** Parent budget ceiling; only lowers the role budget. */
  maxTurns?: number;
  /** Planning/read-only floor: only read-only tools may remain. */
  readOnly?: boolean;
  planMode?: boolean;
}

export interface HostRestrictions {
  /** Host capability allowlist; effective tools are intersected with it. */
  allowedTools?: readonly string[];
  /** Host-level denylist. */
  deniedTools?: readonly string[];
  /** Tools that extensions would inject. Never allowed to expand role/parent tools. */
  extensionTools?: readonly string[];
  /** Master extension switch. `false` disables extensions and extension injection. */
  extensionsEnabled?: boolean;
  /** Host extension permission (intersected with role/parent/task). */
  extensions?: RolePermissionInput;
  extensionsAllowed?: readonly string[];
  extensionsDenied?: readonly string[];
  availableExtensions?: readonly string[];
  skillsEnabled?: boolean;
  skills?: RolePermissionInput;
  skillsAllowed?: readonly string[];
  skillsDenied?: readonly string[];
  availableSkills?: readonly string[];
  /** Global host model override (same semantics as `subagentModel` setting). */
  modelOverride?: string;
  reasoning?: string;
  /** Available `"provider/model"` strings or predicate; unsupported pins are rejected. */
  availableModels?: readonly string[] | ((model: string) => boolean);
  maxTurns?: number;
  readOnly?: boolean;
  planMode?: boolean;
}

export interface TaskRestrictions {
  /** Workflow task scope allowlist; intersection only. */
  allowedTools?: readonly string[];
  /** Workflow task scope denylist. */
  deniedTools?: readonly string[];
  extensions?: RolePermissionInput;
  skills?: RolePermissionInput;
  /** Task model is rejected when it conflicts with a pinned role model. */
  model?: string;
  reasoning?: string;
  maxTurns?: number;
  readOnly?: boolean;
  planMode?: boolean;
}

export interface RoleResolveInput {
  /** Role name; undefined selects the default role (`general-purpose`). */
  role?: string;
  /** Default role name when `role` is undefined. Defaults to `"general-purpose"`. */
  defaultRole?: string;
  sources?: RoleSourceSet;
  // Convenience aliases for the source buckets (sources.* wins when both exist).
  project?: RoleSourceInput;
  global?: RoleSourceInput;
  builtin?: RoleSourceInput;
  projectTrusted?: boolean;
  parent?: ParentRestrictions;
  host?: HostRestrictions;
  task?: TaskRestrictions;
}

export interface AsyncRoleResolveInput extends Omit<RoleResolveInput, "sources" | "project" | "global" | "builtin"> {
  sources?: AsyncRoleSourceSet;
  project?: AsyncRoleSourceInput;
  global?: AsyncRoleSourceInput;
  builtin?: AsyncRoleSourceInput;
}

export interface RoleSnapshot {
  /** Canonical role ID as declared by the winning source. */
  roleName: string;
  source: RoleSourceName;
  enabled: boolean;
  /** Actual resolved "provider/model" (inherited value materialized when available). */
  model?: string;
  modelMode: RoleModelMode;
  provider?: string;
  modelId?: string;
  /** "off", a thinking level, or undefined for inherit. */
  reasoning?: string;
  /** Effective allowed tool names, sorted and deduplicated. */
  tools: string[];
  /** Fixed tool scope suppresses implicit Worker desktop and reply tools. */
  toolsSpecified: boolean;
  /** Explicit deny set (role + parent + host + task), sorted and deduplicated. */
  deniedTools: string[];
  skills: RolePermission;
  extensions: RolePermission;
  prompt?: string;
  promptMode?: "replace" | "append";
  /** Role version when configured, otherwise the prompt content hash. */
  promptVersion?: string;
  promptHash?: string;
  /** Stable digest of the normalized role definition (not the effective snapshot). */
  configDigest?: string;
  maxTurns?: number;
  isolation?: IsolationMode;
  memory?: MemoryScope;
  /** Worker desktop tools enabled by this role (default true, subtractive). */
  computerUse?: boolean;
  description?: string;
  displayName?: string;
  version?: string;
  deniedSkills?: string[];
  deniedExtensions?: string[];
  /** Lower-precedence sources that also define this role name. */
  shadowedSources?: RoleSourceName[];
  /** Stable SHA-256 digest of the effective snapshot fields. */
  digest: string;
}

export interface RoleRevalidationResult {
  ok: boolean;
  reason?: string;
  snapshot?: RoleSnapshot;
  changed?: string[];
}

// ---- Internal normalized shapes ----

interface NormalizedEntry {
  name: string;
  config: unknown;
}

interface SourceTables {
  project: NormalizedEntry[];
  global: NormalizedEntry[];
  builtin: NormalizedEntry[];
}

interface NormalizedRole {
  name: string;
  source: RoleSourceName;
  pinnedModel?: string;
  rawModel: string;
  reasoning?: string;
  toolsOmitted: boolean;
  toolsSpecified: boolean;
  rawToolSpec: string[] | null;
  toolsExplicit: string[];
  denials: string[];
  extensions: RolePermission;
  skills: RolePermission;
  prompt: string;
  promptMode: "replace" | "append";
  promptHash: string;
  promptVersion: string;
  maxTurns?: number;
  isolation?: IsolationMode;
  memory?: MemoryScope;
  computerUse: boolean;
  description: string;
  displayName?: string;
  version?: string;
  useContextMode: boolean;
}

interface ParsedModel {
  kind: "unset" | "inherit" | "pinned";
  model?: string;
}

interface NormalizedParent {
  allowedTools?: string[];
  deniedTools: string[];
  extensions?: RolePermission;
  skills?: RolePermission;
  model?: string;
  reasoning?: string;
  maxTurns?: number;
  readOnly: boolean;
}

interface NormalizedHost {
  allowedTools?: string[];
  deniedTools: string[];
  extensionTools: string[];
  extensionsEnabled?: boolean;
  extensions?: RolePermission;
  extensionsAllowed?: string[];
  extensionsDenied?: string[];
  availableExtensions?: string[];
  skillsEnabled?: boolean;
  skills?: RolePermission;
  skillsAllowed?: string[];
  skillsDenied?: string[];
  availableSkills?: string[];
  modelOverride?: ParsedModel;
  reasoning?: string;
  availableModels?: readonly string[] | ((model: string) => boolean);
  maxTurns?: number;
  readOnly: boolean;
}

interface NormalizedTask {
  allowedTools?: string[];
  deniedTools: string[];
  extensions?: RolePermission;
  skills?: RolePermission;
  model?: ParsedModel;
  reasoning?: string;
  maxTurns?: number;
  readOnly: boolean;
}

// ---- Pure helpers ----

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function sortUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPromiseLike(value: unknown): boolean {
  return Boolean(
    value !== null
      && (typeof value === "object" || typeof value === "function")
      && typeof (value as { then?: unknown }).then === "function",
  );
}

function isMapLike(value: unknown): value is ReadonlyMap<string, AgentConfig> {
  return Boolean(
    value !== null
      && typeof value === "object"
      && !Array.isArray(value)
      && typeof (value as { get?: unknown }).get === "function"
      && typeof (value as { has?: unknown }).has === "function"
      && typeof (value as { entries?: unknown }).entries === "function",
  );
}

function isRoleSnapshotLike(value: unknown): value is RoleSnapshot {
  return Boolean(
    isRecord(value)
      && typeof value.roleName === "string"
      && typeof value.digest === "string"
      && !("sources" in value),
  );
}

function normalizeToolName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_TOOL_NAME_LENGTH) return undefined;
  if (/\s|[\x00-\x1F]/.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeNamedItem(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_NAMED_ITEM_LENGTH) return undefined;
  if (/[\x00-\x1F]/.test(trimmed)) return undefined;
  return trimmed;
}

function invalidRole(name: string, detail: string, source?: RoleSourceName): RoleResolutionError {
  return new RoleResolutionError("invalid_role", `invalid role "${name}": ${detail}`, { roleName: name, source });
}

function invalidRestriction(label: string, detail: string): RoleResolutionError {
  return new RoleResolutionError("invalid_restriction", `invalid ${label}: ${detail}`);
}

function normalizePermission(value: RolePermission): RolePermission {
  if (value === true || value === false) return value;
  const normalized = sortUnique(value);
  return normalized.length > 0 ? normalized : false;
}

function clonePermission(value: RolePermission): RolePermission {
  return value === true || value === false ? value : [...value];
}

function intersectPermission(a: RolePermission, b: RolePermission): RolePermission {
  if (a === false || b === false) return false;
  if (a === true) return normalizePermission(b);
  if (b === true) return normalizePermission(a);
  const bSet = new Set(b);
  return normalizePermission(a.filter((item) => bSet.has(item)));
}

function normalizePermissionForDigest(value: unknown): true | false | string[] {
  if (value === true) return true;
  if (value === false || value === undefined) return false;
  if (!Array.isArray(value)) return false;
  const normalized = sortUnique(value.filter((item): item is string => typeof item === "string"));
  return normalized.length > 0 ? normalized : false;
}

function parsePermission(
  value: unknown,
  field: string,
  fail: (detail: string) => RoleResolutionError,
): RolePermission {
  if (value === true || value === false) return value;
  if (!Array.isArray(value)) throw fail(`${field} must be true, false, or a list of names`);
  const names: string[] = [];
  for (const item of value) {
    const name = normalizeNamedItem(item);
    if (!name) throw fail(`${field} contains invalid name ${JSON.stringify(item)}`);
    names.push(name);
  }
  const normalized = sortUnique(names);
  return normalized.length > 0 ? normalized : false;
}

function parseToolList(
  value: unknown,
  field: string,
  fail: (detail: string) => RoleResolutionError,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw fail(`${field} must be a list of tool names`);
  const names: string[] = [];
  for (const item of value) {
    const name = normalizeToolName(item);
    if (!name) throw fail(`${field} contains invalid tool name ${JSON.stringify(item)}`);
    names.push(name);
  }
  return names;
}

function parseNameList(
  value: unknown,
  field: string,
  fail: (detail: string) => RoleResolutionError,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw fail(`${field} must be a list of names`);
  const names: string[] = [];
  for (const item of value) {
    const name = normalizeNamedItem(item);
    if (!name) throw fail(`${field} contains invalid name ${JSON.stringify(item)}`);
    names.push(name);
  }
  return sortUnique(names);
}

function parseRoleModel(value: unknown, roleName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || (value !== "inherit" && !MODEL_RE.test(value))) {
    throw new RoleResolutionError(
      "invalid_model",
      `invalid role "${roleName}" model "${String(value)}": expected "provider/model" or "inherit"`,
      { roleName },
    );
  }
  return value === "inherit" ? undefined : value;
}

function parseRestrictionModel(value: unknown, label: string, allowInherit: boolean): ParsedModel {
  if (value === undefined) return { kind: "unset" };
  if (typeof value !== "string") {
    throw new RoleResolutionError(
      "invalid_model",
      `invalid ${label} "${String(value)}": expected "provider/model"${allowInherit ? ' or "inherit"' : ""}`,
    );
  }
  if (value === "inherit") {
    if (!allowInherit) {
      throw new RoleResolutionError("invalid_model", `invalid ${label} "inherit": expected "provider/model"`);
    }
    return { kind: "inherit" };
  }
  if (!MODEL_RE.test(value)) {
    throw new RoleResolutionError(
      "invalid_model",
      `invalid ${label} "${value}": expected "provider/model"${allowInherit ? ' or "inherit"' : ""}`,
    );
  }
  return { kind: "pinned", model: value };
}

function parseReasoningValue(
  value: unknown,
  fail: (detail: string) => RoleResolutionError,
): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") throw fail("thinking value must be a string");
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "inherit") return undefined;
  // Pi uses "off" for disabled thinking; treat legacy/alias "none" as off too.
  if (trimmed === "none") return "off";
  if (REASONING_LEVELS.includes(trimmed)) return trimmed;
  throw fail(`thinking "${value}" is invalid (expected ${REASONING_LEVELS.join(", ")}, or inherit)`);
}

function parseMaxTurns(
  value: unknown,
  fail: (detail: string) => RoleResolutionError,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw fail("maxTurns must be a non-negative integer");
  }
  // 0 is the existing unlimited marker (matches normalizeMaxTurns).
  return value === 0 ? undefined : value;
}

function parseOptionalBoolean(
  value: unknown,
  field: string,
  fail: (detail: string) => RoleResolutionError,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") throw fail(`${field} must be a boolean`);
  return value;
}

function optionalStringField(
  record: Record<string, unknown>,
  field: string,
  roleName: string,
  source?: RoleSourceName,
): string | undefined {
  const value = record[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalidRole(roleName, `${field} must be a string`, source);
  return value;
}

// ---- Source normalization ----

function requireEntryName(value: unknown, source: RoleSourceName): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new RoleResolutionError("invalid_role", `invalid role entry in ${source}: name is required`, { source });
  }
  return value;
}

function looksLikeSingleAgentConfig(record: Record<string, unknown>): boolean {
  return typeof record.name === "string" && (
    "description" in record
    || "systemPrompt" in record
    || "builtinToolNames" in record
    || "extensions" in record
    || "skills" in record
    || "promptMode" in record
  );
}

function normalizeCollection(collection: unknown, sourceName: RoleSourceName): NormalizedEntry[] {
  if (collection === undefined || collection === null) return [];
  if (typeof collection === "function") {
    const loaded = (collection as RoleSourceLoader)();
    if (isPromiseLike(loaded)) {
      throw new RoleResolutionError(
        "invalid_sources",
        `role source "${sourceName}" loader returned a Promise; use resolveRoleAsync()`,
        { source: sourceName },
      );
    }
    return normalizeCollection(loaded, sourceName);
  }
  const entries: NormalizedEntry[] = [];
  if (Array.isArray(collection)) {
    for (const item of collection) {
      if (!isRecord(item)) {
        throw new RoleResolutionError("invalid_sources", `role source "${sourceName}" contains an invalid entry`, { source: sourceName });
      }
      const candidate = item as Record<string, unknown>;
      if ("config" in candidate && isRecord(candidate.config)) {
        const config = candidate.config as Record<string, unknown>;
        const rawName = candidate.name !== undefined ? candidate.name : config.name;
        entries.push({ name: requireEntryName(rawName, sourceName), config });
      } else {
        entries.push({ name: requireEntryName(candidate.name, sourceName), config: candidate });
      }
    }
    return entries;
  }
  if (isMapLike(collection)) {
    for (const [key, config] of collection.entries()) {
      entries.push({ name: requireEntryName(key, sourceName), config });
    }
    return entries;
  }
  if (isRecord(collection)) {
    if (looksLikeSingleAgentConfig(collection)) {
      entries.push({ name: requireEntryName(collection.name, sourceName), config: collection });
      return entries;
    }
    for (const key of Object.keys(collection)) {
      entries.push({ name: requireEntryName(key, sourceName), config: collection[key] });
    }
    return entries;
  }
  throw new RoleResolutionError("invalid_sources", `role source "${sourceName}" must be a list, map, object, or loader`, { source: sourceName });
}

async function normalizeCollectionAsync(collection: unknown, sourceName: RoleSourceName): Promise<NormalizedEntry[]> {
  if (typeof collection === "function") {
    const loaded = await (collection as AsyncRoleSourceLoader)();
    return normalizeCollection(loaded, sourceName);
  }
  return normalizeCollection(collection, sourceName);
}

// ---- Role validation / normalization ----

function normalizeRole(entry: NormalizedEntry, source: RoleSourceName): NormalizedRole {
  const name = entry.name;
  if (name.length > MAX_ROLE_NAME_LENGTH || UNSAFE_ROLE_NAME_RE.test(name)) {
    throw new RoleResolutionError("invalid_role", `invalid role "${name}": name contains unsafe characters`, { roleName: name, source });
  }
  if (!isRecord(entry.config)) {
    throw invalidRole(name, "configuration must be an object", source);
  }
  const config = entry.config;

  if (config.enabled !== undefined && typeof config.enabled !== "boolean") {
    throw invalidRole(name, `enabled must be a boolean (received ${typeof config.enabled})`, source);
  }
  if (config.enabled === false) {
    throw new RoleResolutionError("role_disabled", `role "${name}" is disabled`, { roleName: name, source });
  }
  if (config.name !== undefined && typeof config.name !== "string") {
    throw invalidRole(name, "name must be a string", source);
  }

  const description = optionalStringField(config, "description", name, source) ?? "";
  const displayName = optionalStringField(config, "displayName", name, source);
  const version = optionalStringField(config, "version", name, source);

  const pinnedModel = parseRoleModel(config.model, name);
  const rawModel = pinnedModel ?? "inherit";

  const rawReasoningInput = config.thinking !== undefined ? config.thinking : config.reasoning;
  const reasoning = parseReasoningValue(rawReasoningInput, (detail) => invalidRole(name, detail, source));

  const failRole = (detail: string) => invalidRole(name, detail, source);
  const rawToolList = parseToolList(config.builtinToolNames, "tools", failRole);
  if (config.toolsSpecified !== undefined && typeof config.toolsSpecified !== "boolean") {
    throw failRole("toolsSpecified must be a boolean");
  }
  // Parsed roles materialize defaults. Match the Worker fallback for legacy configs.
  const toolsSpecified = config.toolsSpecified ?? (config.builtinToolNames !== undefined);
  let toolsOmitted = false;
  let rawToolSpec: string[] | null = null;
  let toolsExplicit: string[] = [];
  if (rawToolList === undefined) {
    toolsOmitted = true;
  } else if (rawToolList.includes("none")) {
    if (rawToolList.length !== 1) throw failRole(`"tools" cannot combine "none" with other tools`);
    rawToolSpec = ["none"];
    toolsExplicit = [];
  } else if (rawToolList.includes("*")) {
    rawToolSpec = sortUnique(rawToolList);
    const concrete = rawToolList.filter((tool) => tool !== "*");
    toolsExplicit = sortUnique([...BUILTIN_TOOL_NAMES, ...concrete]);
  } else {
    rawToolSpec = sortUnique(rawToolList);
    toolsExplicit = sortUnique(rawToolList);
  }

  const rawDenied = parseToolList(config.disallowedTools, "disallowed tools", failRole) ?? [];
  let denials: string[];
  if (rawDenied.includes("none")) {
    if (rawDenied.length !== 1) throw failRole(`"disallowed_tools" cannot combine "none" with other tools`);
    denials = [];
  } else {
    denials = sortUnique(rawDenied);
  }

  const extensions = config.extensions === undefined
    ? true
    : parsePermission(config.extensions, "extensions", failRole);
  const skills = config.skills === undefined
    ? true
    : parsePermission(config.skills, "skills", failRole);

  const prompt = optionalStringField(config, "systemPrompt", name, source) ?? "";
  if (prompt.length > MAX_PROMPT_LENGTH) {
    throw failRole(`system prompt exceeds ${MAX_PROMPT_LENGTH} characters`);
  }
  const promptModeRaw = config.promptMode === undefined ? "replace" : config.promptMode;
  if (promptModeRaw !== "replace" && promptModeRaw !== "append") {
    throw failRole('promptMode must be "replace" or "append"');
  }
  const promptMode = promptModeRaw;

  const maxTurns = parseMaxTurns(config.maxTurns, failRole);

  const memoryRaw = config.memory;
  if (memoryRaw !== undefined && memoryRaw !== "user" && memoryRaw !== "project" && memoryRaw !== "local") {
    throw failRole('memory must be "user", "project", or "local"');
  }
  const memory = memoryRaw as MemoryScope | undefined;

  const isolationRaw = config.isolation;
  if (isolationRaw !== undefined && isolationRaw !== "worktree") {
    throw failRole('isolation must be "worktree"');
  }
  const isolation = isolationRaw as IsolationMode | undefined;

  if (config.useContextMode !== undefined && typeof config.useContextMode !== "boolean") {
    throw failRole("useContextMode must be a boolean");
  }
  const useContextMode = config.useContextMode === true;
  if (config.computerUse !== undefined && typeof config.computerUse !== "boolean") {
    throw failRole("computerUse must be a boolean");
  }
  const computerUse = config.computerUse !== false;

  const promptHash = sha256Hex(prompt);
  const promptVersion = version && version.trim() ? version : promptHash;

  return {
    name,
    source,
    pinnedModel,
    rawModel,
    reasoning,
    toolsOmitted,
    toolsSpecified,
    rawToolSpec,
    toolsExplicit,
    denials,
    extensions,
    skills,
    prompt,
    promptMode,
    promptHash,
    promptVersion,
    maxTurns,
    isolation,
    memory,
    computerUse,
    description,
    displayName,
    version,
    useContextMode,
  };
}

// ---- Restriction validation / normalization ----

function normalizeParent(value: unknown): NormalizedParent {
  if (value === undefined) return { deniedTools: [], readOnly: false };
  if (!isRecord(value)) throw invalidRestriction("parent restriction", "must be an object");
  const fail = (detail: string) => invalidRestriction("parent restriction", detail);
  const record = value as Record<string, unknown>;
  const allowedTools = parseToolList(record.allowedTools, "allowedTools", fail);
  const deniedTools = parseToolList(record.deniedTools, "deniedTools", fail) ?? [];
  const extensions = record.extensions === undefined ? undefined : parsePermission(record.extensions, "extensions", fail);
  const skills = record.skills === undefined ? undefined : parsePermission(record.skills, "skills", fail);
  const model = parseRestrictionModel(record.model, "parent model", false).model;
  const reasoning = parseReasoningValue(record.reasoning, fail);
  const maxTurns = parseMaxTurns(record.maxTurns, fail);
  const readOnly = Boolean(
    parseOptionalBoolean(record.readOnly, "readOnly", fail)
    || parseOptionalBoolean(record.planMode, "planMode", fail),
  );
  return {
    allowedTools,
    deniedTools: sortUnique(deniedTools),
    extensions,
    skills,
    model,
    reasoning,
    maxTurns,
    readOnly,
  };
}

function normalizeHost(value: unknown): NormalizedHost {
  if (value === undefined) return { deniedTools: [], extensionTools: [], readOnly: false };
  if (!isRecord(value)) throw invalidRestriction("host restriction", "must be an object");
  const fail = (detail: string) => invalidRestriction("host restriction", detail);
  const record = value as Record<string, unknown>;
  const allowedTools = parseToolList(record.allowedTools, "allowedTools", fail);
  const deniedTools = parseToolList(record.deniedTools, "deniedTools", fail) ?? [];
  const extensionTools = parseToolList(record.extensionTools, "extensionTools", fail) ?? [];
  const extensionsEnabled = parseOptionalBoolean(record.extensionsEnabled, "extensionsEnabled", fail);
  const extensions = record.extensions === undefined ? undefined : parsePermission(record.extensions, "extensions", fail);
  const extensionsAllowed = parseNameList(record.extensionsAllowed, "extensionsAllowed", fail);
  const extensionsDenied = parseNameList(record.extensionsDenied, "extensionsDenied", fail);
  const availableExtensions = parseNameList(record.availableExtensions, "availableExtensions", fail);
  const skillsEnabled = parseOptionalBoolean(record.skillsEnabled, "skillsEnabled", fail);
  const skills = record.skills === undefined ? undefined : parsePermission(record.skills, "skills", fail);
  const skillsAllowed = parseNameList(record.skillsAllowed, "skillsAllowed", fail);
  const skillsDenied = parseNameList(record.skillsDenied, "skillsDenied", fail);
  const availableSkills = parseNameList(record.availableSkills, "availableSkills", fail);
  const modelOverride = parseRestrictionModel(record.modelOverride, "model override", true);
  const reasoning = parseReasoningValue(record.reasoning, fail);
  const maxTurns = parseMaxTurns(record.maxTurns, fail);
  const readOnly = Boolean(
    parseOptionalBoolean(record.readOnly, "readOnly", fail)
    || parseOptionalBoolean(record.planMode, "planMode", fail),
  );

  let availableModels: readonly string[] | ((model: string) => boolean) | undefined;
  if (record.availableModels !== undefined) {
    if (typeof record.availableModels === "function") {
      availableModels = record.availableModels as (model: string) => boolean;
    } else if (Array.isArray(record.availableModels)) {
      const models: string[] = [];
      for (const item of record.availableModels) {
        if (typeof item !== "string" || item.trim() === "") {
          throw fail("availableModels must contain non-empty model strings");
        }
        models.push(item);
      }
      availableModels = models;
    } else {
      throw fail("availableModels must be a list of model strings or a function");
    }
  }

  return {
    allowedTools,
    deniedTools: sortUnique(deniedTools),
    extensionTools: sortUnique(extensionTools),
    extensionsEnabled,
    extensions,
    extensionsAllowed,
    extensionsDenied,
    availableExtensions,
    skillsEnabled,
    skills,
    skillsAllowed,
    skillsDenied,
    availableSkills,
    modelOverride,
    reasoning,
    availableModels,
    maxTurns,
    readOnly,
  };
}

function normalizeTask(value: unknown): NormalizedTask {
  if (value === undefined) return { deniedTools: [], readOnly: false };
  if (!isRecord(value)) throw invalidRestriction("task restriction", "must be an object");
  const fail = (detail: string) => invalidRestriction("task restriction", detail);
  const record = value as Record<string, unknown>;
  const allowedTools = parseToolList(record.allowedTools, "allowedTools", fail);
  const deniedTools = parseToolList(record.deniedTools, "deniedTools", fail) ?? [];
  const extensions = record.extensions === undefined ? undefined : parsePermission(record.extensions, "extensions", fail);
  const skills = record.skills === undefined ? undefined : parsePermission(record.skills, "skills", fail);
  const model = parseRestrictionModel(record.model, "task model", true);
  const reasoning = parseReasoningValue(record.reasoning, fail);
  const maxTurns = parseMaxTurns(record.maxTurns, fail);
  const readOnly = Boolean(
    parseOptionalBoolean(record.readOnly, "readOnly", fail)
    || parseOptionalBoolean(record.planMode, "planMode", fail),
  );
  return {
    allowedTools,
    deniedTools: sortUnique(deniedTools),
    extensions,
    skills,
    model,
    reasoning,
    maxTurns,
    readOnly,
  };
}

// ---- Resolution engine ----

function selectRole(
  tables: SourceTables,
  requested: string,
  projectTrusted: boolean,
): { entry: NormalizedEntry; source: RoleSourceName; shadowedSources: RoleSourceName[] } {
  const order: RoleSourceName[] = ["project", "global", "builtin"];
  const available = order.filter((source) => source !== "project" || projectTrusted);
  const lower = requested.toLowerCase();
  for (let index = 0; index < available.length; index++) {
    const source = available[index];
    const matches = tables[source].filter((entry) => entry.name.toLowerCase() === lower);
    if (matches.length > 1) {
      const names = sortUnique(matches.map((entry) => entry.name));
      throw new RoleResolutionError(
        "ambiguous_role",
        `ambiguous role "${requested}" in ${source}: ${names.map((name) => `"${name}"`).join(", ")}`,
        { roleName: requested, source },
      );
    }
    if (matches.length === 1) {
      const shadowedSources = available
        .slice(index + 1)
        .filter((lowerSource) => tables[lowerSource].some((entry) => entry.name.toLowerCase() === lower));
      return { entry: matches[0], source, shadowedSources };
    }
  }
  throw new RoleResolutionError(
    "role_missing",
    `role "${requested}" not found in project, global, or builtin sources`,
    { roleName: requested },
  );
}

function resolveRequestedRole(role: unknown, defaultRole: unknown): string {
  const selected = role === undefined
    ? (defaultRole === undefined ? "general-purpose" : defaultRole)
    : role;
  if (typeof selected !== "string" || selected.trim() === "") {
    throw new RoleResolutionError(
      "invalid_role",
      `invalid role "${String(selected)}": role name must be a non-empty string`,
    );
  }
  return selected;
}

function resolveModelForRole(
  role: NormalizedRole,
  parent: NormalizedParent,
  host: NormalizedHost,
  task: NormalizedTask,
): { model?: string; modelMode: RoleModelMode } {
  if (role.pinnedModel) {
    if (task.model?.kind === "pinned" && task.model.model !== role.pinnedModel) {
      throw new RoleResolutionError(
        "invalid_model",
        `role "${role.name}" model is pinned to "${role.pinnedModel}"; cannot override with task model "${task.model.model}"`,
        { roleName: role.name },
      );
    }
    return { model: role.pinnedModel, modelMode: "pinned" };
  }
  if (task.model?.kind === "pinned" && task.model.model) {
    return { model: task.model.model, modelMode: "task" };
  }
  if (host.modelOverride?.kind === "pinned" && host.modelOverride.model) {
    return { model: host.modelOverride.model, modelMode: "host" };
  }
  // Role un-pinned; host override is unset/inherit; materialize the parent
  // model when configured so the snapshot carries the actual resolved value.
  return { model: parent.model, modelMode: "inherit" };
}

function splitModel(model: string | undefined): { provider?: string; modelId?: string } {
  if (!model) return {};
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) return {};
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

function assertModelAvailable(model: string | undefined, roleName: string, host: NormalizedHost): void {
  if (!model || host.availableModels === undefined) return;
  const checker = host.availableModels;
  let available: boolean;
  if (typeof checker === "function") {
    try {
      available = Boolean(checker(model));
    } catch (error) {
      throw new RoleResolutionError(
        "model_unavailable",
        `model availability check failed for "${model}": ${error instanceof Error ? error.message : String(error)}`,
        { roleName },
      );
    }
  } else {
    const lower = model.toLowerCase();
    available = checker.some((candidate) => candidate.toLowerCase() === lower);
  }
  if (!available) {
    throw new RoleResolutionError(
      "model_unavailable",
      `model "${model}" for role "${roleName}" is unavailable`,
      { roleName },
    );
  }
}

function computePermission(
  rolePermission: RolePermission,
  parentPermission: RolePermission | undefined,
  hostPermission: RolePermission | undefined,
  taskPermission: RolePermission | undefined,
  hostEnabled: boolean | undefined,
  hostAllowed: string[] | undefined,
  hostDenied: string[] | undefined,
  hostAvailable: string[] | undefined,
): { permission: RolePermission; denied: string[] } {
  let current = clonePermission(rolePermission);
  if (parentPermission !== undefined) current = intersectPermission(current, parentPermission);
  if (hostPermission !== undefined) current = intersectPermission(current, hostPermission);
  if (taskPermission !== undefined) current = intersectPermission(current, taskPermission);
  if (hostEnabled === false) current = false;
  if (hostAllowed !== undefined) current = intersectPermission(current, normalizePermission(hostAllowed));
  const denied = hostDenied ? sortUnique(hostDenied) : [];
  if (denied.length > 0 && current !== false) {
    if (current === true) {
      if (hostAvailable) {
        const deniedSet = new Set(denied);
        current = normalizePermission(hostAvailable.filter((name) => !deniedSet.has(name)));
      }
      // Without a known universe, keep `true` and record the deny list in the snapshot.
    } else {
      const deniedSet = new Set(denied);
      current = normalizePermission(current.filter((name) => !deniedSet.has(name)));
    }
  }
  return { permission: normalizePermission(current), denied };
}

function computeTools(
  role: NormalizedRole,
  extensions: RolePermission,
  parent: NormalizedParent,
  host: NormalizedHost,
  task: NormalizedTask,
): { tools: string[]; deniedTools: string[] } {
  const allow = new Set<string>();
  if (role.toolsOmitted) {
    for (const name of BUILTIN_TOOL_NAMES) allow.add(name);
    if (extensions !== false) {
      for (const name of host.extensionTools) allow.add(name);
    }
  } else {
    for (const name of role.toolsExplicit) allow.add(name);
    // Explicit tool lists already contain their allowed names; extension
    // injection may never add a tool that is not in that list.
    if (extensions !== false) {
      for (const name of host.extensionTools) {
        if (allow.has(name)) allow.add(name);
      }
    }
  }

  // Disabled extensions cannot be re-enabled by role config: drop tools that
  // are known extension-provided (not built-ins) when extensions are off.
  if (extensions === false) {
    for (const name of host.extensionTools) {
      if (!BUILTIN_TOOL_SET.has(name)) allow.delete(name);
    }
  }

  // Memory is a role capability. Read-only memory only introduces `read`, never
  // write/edit. All later restriction steps still subtract from it.
  if (role.memory) allow.add("read");

  for (const allowedList of [parent.allowedTools, host.allowedTools, task.allowedTools]) {
    if (allowedList !== undefined) {
      const allowedSet = new Set(allowedList);
      for (const name of [...allow]) {
        if (!allowedSet.has(name)) allow.delete(name);
      }
    }
  }

  const denied = new Set<string>([
    ...role.denials,
    ...parent.deniedTools,
    ...host.deniedTools,
    ...task.deniedTools,
  ]);
  // A bare "*" deny is the documented all-tools denial (same semantics as
  // agent-runner's permitted/denied intersections and the /agent projection).
  if (denied.has("*")) return { tools: [], deniedTools: sortUnique([...denied]) };
  for (const name of denied) allow.delete(name);
  for (const name of EXCLUDED_CHILD_TOOL_NAMES) allow.delete(name);

  if (parent.readOnly || host.readOnly || task.readOnly) {
    for (const name of [...allow]) {
      if (!READ_ONLY_TOOL_SET.has(name)) allow.delete(name);
    }
  }

  return { tools: sortUnique([...allow]), deniedTools: sortUnique([...denied]) };
}

function minPositiveTurns(values: Array<number | undefined>): number | undefined {
  const positive = values.filter((value): value is number => typeof value === "number" && value > 0);
  return positive.length > 0 ? Math.min(...positive) : undefined;
}

function computeConfigDigest(role: NormalizedRole): string {
  const payload = {
    roleName: role.name,
    description: role.description,
    displayName: role.displayName ?? null,
    systemPrompt: role.prompt,
    promptMode: role.promptMode,
    model: role.rawModel,
    reasoning: role.reasoning ?? "inherit",
    tools: role.toolsOmitted ? null : role.rawToolSpec,
    toolsSpecified: role.toolsSpecified,
    disallowedTools: role.denials,
    extensions: normalizePermissionForDigest(role.extensions),
    skills: normalizePermissionForDigest(role.skills),
    maxTurns: role.maxTurns ?? null,
    memory: role.memory ?? null,
    isolation: role.isolation ?? null,
    version: role.version ?? null,
    useContextMode: role.useContextMode,
    computerUse: role.computerUse,
  };
  return sha256Hex(canonicalJson(payload));
}

/**
 * Stable SHA-256 digest of the effective snapshot fields.
 *
 * `digest` itself, `promptVersion`, `configDigest`, `description`, and
 * `shadowedSources` are excluded so informational/lower-precedence metadata does
 * not cause false drift during revalidation.
 */
export function digestRoleSnapshot(snapshot: Omit<RoleSnapshot, "digest"> | RoleSnapshot): string {
  const model = snapshot.model;
  let provider = snapshot.provider;
  let modelId = snapshot.modelId;
  if (model !== undefined && (provider === undefined || modelId === undefined)) {
    const split = splitModel(model);
    provider = provider ?? split.provider;
    modelId = modelId ?? split.modelId;
  }
  const prompt = snapshot.prompt ?? "";
  const promptHash = snapshot.promptHash ?? sha256Hex(prompt);
  const payload = {
    roleName: snapshot.roleName,
    source: snapshot.source,
    enabled: snapshot.enabled,
    model: model ?? null,
    modelMode: snapshot.modelMode ?? null,
    provider: provider ?? null,
    modelId: modelId ?? null,
    reasoning: snapshot.reasoning ?? null,
    tools: sortUnique(snapshot.tools ?? []),
    toolsSpecified: snapshot.toolsSpecified,
    deniedTools: sortUnique(snapshot.deniedTools ?? []),
    skills: normalizePermissionForDigest(snapshot.skills),
    extensions: normalizePermissionForDigest(snapshot.extensions),
    promptHash,
    promptMode: snapshot.promptMode ?? null,
    maxTurns: snapshot.maxTurns ?? null,
    isolation: snapshot.isolation ?? null,
    memory: snapshot.memory ?? null,
    computerUse: snapshot.computerUse !== false,
    deniedSkills: sortUnique(snapshot.deniedSkills ?? []),
    deniedExtensions: sortUnique(snapshot.deniedExtensions ?? []),
  };
  return sha256Hex(canonicalJson(payload));
}

function buildSnapshot(params: {
  role: NormalizedRole;
  source: RoleSourceName;
  shadowedSources: RoleSourceName[];
  parent: NormalizedParent;
  host: NormalizedHost;
  task: NormalizedTask;
}): RoleSnapshot {
  const { role, source, shadowedSources, parent, host, task } = params;
  const resolvedModel = resolveModelForRole(role, parent, host, task);
  assertModelAvailable(resolvedModel.model, role.name, host);
  const split = splitModel(resolvedModel.model);
  const reasoning = role.reasoning ?? task.reasoning ?? host.reasoning ?? parent.reasoning;

  const extensionResult = computePermission(
    role.extensions,
    parent.extensions,
    host.extensions,
    task.extensions,
    host.extensionsEnabled,
    host.extensionsAllowed,
    host.extensionsDenied,
    host.availableExtensions,
  );
  const skillResult = computePermission(
    role.skills,
    parent.skills,
    host.skills,
    task.skills,
    host.skillsEnabled,
    host.skillsAllowed,
    host.skillsDenied,
    host.availableSkills,
  );
  const toolResult = computeTools(role, extensionResult.permission, parent, host, task);
  const maxTurns = minPositiveTurns([role.maxTurns, parent.maxTurns, host.maxTurns, task.maxTurns]);

  const base: Omit<RoleSnapshot, "digest"> = {
    roleName: role.name,
    source,
    enabled: true,
    modelMode: resolvedModel.modelMode,
    tools: toolResult.tools,
    toolsSpecified: role.toolsSpecified,
    deniedTools: toolResult.deniedTools,
    skills: skillResult.permission,
    extensions: extensionResult.permission,
    prompt: role.prompt,
    promptMode: role.promptMode,
    promptVersion: role.promptVersion,
    promptHash: role.promptHash,
    configDigest: computeConfigDigest(role),
  };
  if (resolvedModel.model !== undefined) base.model = resolvedModel.model;
  if (split.provider !== undefined) base.provider = split.provider;
  if (split.modelId !== undefined) base.modelId = split.modelId;
  if (reasoning !== undefined) base.reasoning = reasoning;
  if (maxTurns !== undefined) base.maxTurns = maxTurns;
  if (role.isolation !== undefined) base.isolation = role.isolation;
  if (role.memory !== undefined) base.memory = role.memory;
  base.computerUse = role.computerUse;
  if (role.description) base.description = role.description;
  if (role.displayName !== undefined) base.displayName = role.displayName;
  if (role.version !== undefined) base.version = role.version;
  if (skillResult.denied.length > 0) base.deniedSkills = skillResult.denied;
  if (extensionResult.denied.length > 0) base.deniedExtensions = extensionResult.denied;
  if (shadowedSources.length > 0) base.shadowedSources = [...shadowedSources];

  const digest = digestRoleSnapshot(base);
  return { ...base, digest };
}

function resolveFromTables(params: {
  input: Record<string, unknown>;
  requestedRole: string;
  tables: SourceTables;
  projectTrusted: boolean;
}): RoleSnapshot {
  const { input, requestedRole, tables, projectTrusted } = params;
  const selection = selectRole(tables, requestedRole, projectTrusted);
  const role = normalizeRole(selection.entry, selection.source);
  const parent = normalizeParent(input.parent);
  const host = normalizeHost(input.host);
  const task = normalizeTask(input.task);
  return buildSnapshot({
    role,
    source: selection.source,
    shadowedSources: selection.shadowedSources,
    parent,
    host,
    task,
  });
}

// ---- Public entry points ----

/**
 * Resolve a role name against injected trusted sources and build its effective
 * capability snapshot. Pure and deterministic; performs no I/O or model calls.
 */
export function resolveRole(input: RoleResolveInput): RoleSnapshot {
  if (!isRecord(input)) {
    throw new RoleResolutionError("invalid_sources", "role resolution input must be an object");
  }
  const record = input as unknown as Record<string, unknown>;
  const sourcesInput = record.sources;
  if (sourcesInput !== undefined && !isRecord(sourcesInput)) {
    throw new RoleResolutionError("invalid_sources", "role sources must be an object");
  }
  const sourceSet = (sourcesInput ?? {}) as Record<string, unknown>;
  const projectInput = sourceSet.project !== undefined ? sourceSet.project : record.project;
  const globalInput = sourceSet.global !== undefined ? sourceSet.global : record.global;
  const builtinInput = sourceSet.builtin !== undefined ? sourceSet.builtin : record.builtin;
  const projectTrustedRaw = record.projectTrusted !== undefined
    ? record.projectTrusted
    : sourceSet.projectTrusted;
  if (projectTrustedRaw !== undefined && typeof projectTrustedRaw !== "boolean") {
    throw new RoleResolutionError("invalid_sources", "projectTrusted must be a boolean");
  }
  // Explicitly injected project sources are trusted unless the caller says
  // otherwise. Filesystem adapters must pass their real trust result here.
  const projectTrusted = projectTrustedRaw !== false;
  const requestedRole = resolveRequestedRole(record.role, record.defaultRole);
  const tables: SourceTables = {
    project: projectTrusted ? normalizeCollection(projectInput, "project") : [],
    global: normalizeCollection(globalInput, "global"),
    builtin: normalizeCollection(builtinInput, "builtin"),
  };
  return resolveFromTables({ input: record, requestedRole, tables, projectTrusted });
}

/** Convenience alias for {@link resolveRole}; returns the snapshot with digest. */
export function snapshotRole(input: RoleResolveInput): RoleSnapshot {
  return resolveRole(input);
}

/** Async variant supporting loader callbacks that return Promises. */
export async function resolveRoleAsync(input: AsyncRoleResolveInput): Promise<RoleSnapshot> {
  if (!isRecord(input)) {
    throw new RoleResolutionError("invalid_sources", "role resolution input must be an object");
  }
  const record = input as unknown as Record<string, unknown>;
  const sourcesInput = record.sources;
  if (sourcesInput !== undefined && !isRecord(sourcesInput)) {
    throw new RoleResolutionError("invalid_sources", "role sources must be an object");
  }
  const sourceSet = (sourcesInput ?? {}) as Record<string, unknown>;
  const projectInput = sourceSet.project !== undefined ? sourceSet.project : record.project;
  const globalInput = sourceSet.global !== undefined ? sourceSet.global : record.global;
  const builtinInput = sourceSet.builtin !== undefined ? sourceSet.builtin : record.builtin;
  const projectTrustedRaw = record.projectTrusted !== undefined
    ? record.projectTrusted
    : sourceSet.projectTrusted;
  if (projectTrustedRaw !== undefined && typeof projectTrustedRaw !== "boolean") {
    throw new RoleResolutionError("invalid_sources", "projectTrusted must be a boolean");
  }
  const projectTrusted = projectTrustedRaw !== false;
  const requestedRole = resolveRequestedRole(record.role, record.defaultRole);
  const tables: SourceTables = {
    project: projectTrusted ? await normalizeCollectionAsync(projectInput, "project") : [],
    global: await normalizeCollectionAsync(globalInput, "global"),
    builtin: await normalizeCollectionAsync(builtinInput, "builtin"),
  };
  return resolveFromTables({ input: record, requestedRole, tables, projectTrusted });
}

/** Async convenience alias for {@link resolveRoleAsync}. */
export function snapshotRoleAsync(input: AsyncRoleResolveInput): Promise<RoleSnapshot> {
  return resolveRoleAsync(input);
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = sortUnique(a ?? []);
  const right = sortUnique(b ?? []);
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

function diffStringLists(a: readonly string[] | undefined, b: readonly string[] | undefined): string {
  const left = sortUnique(a ?? []);
  const right = sortUnique(b ?? []);
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  const added = right.filter((value) => !leftSet.has(value));
  const removed = left.filter((value) => !rightSet.has(value));
  const parts: string[] = [];
  if (added.length > 0) parts.push(`added: ${added.join(", ")}`);
  if (removed.length > 0) parts.push(`removed: ${removed.join(", ")}`);
  return parts.join("; ") || "changed";
}

function samePermission(a: unknown, b: unknown): boolean {
  return canonicalJson(normalizePermissionForDigest(a)) === canonicalJson(normalizePermissionForDigest(b));
}

function formatPermission(value: unknown): string {
  const normalized = normalizePermissionForDigest(value);
  if (normalized === true) return "all";
  if (normalized === false) return "none";
  return `[${normalized.join(", ")}]`;
}

function formatModelForReason(snapshot: RoleSnapshot): string {
  return snapshot.model === undefined ? "inherit/unset" : snapshot.model;
}

/**
 * Re-check a queued role snapshot against the current resolution (or a fresh
 * resolution input). Detects disabled roles, changes in provider/model, tools,
 * permissions, reasoning, prompt, and other effective fields. On any drift the
 * caller must block/rebind instead of silently applying the new configuration.
 */
export function revalidateRoleSnapshot(
  queued: RoleSnapshot,
  currentResolution: RoleSnapshot | RoleResolveInput,
): RoleRevalidationResult {
  if (!isRecord(queued)) {
    return { ok: false, reason: "queued role snapshot is invalid", changed: ["snapshot"] };
  }
  let current: RoleSnapshot;
  try {
    current = isRoleSnapshotLike(currentResolution)
      ? currentResolution
      : resolveRole(currentResolution as RoleResolveInput);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof RoleResolutionError ? error.code : undefined;
    return {
      ok: false,
      reason: message,
      changed: code === "role_disabled" ? ["disabled"] : ["role"],
    };
  }
  if (current.enabled === false) {
    return {
      ok: false,
      reason: `role "${current.roleName}" is disabled`,
      changed: ["disabled"],
      snapshot: current,
    };
  }

  const changed: string[] = [];
  const details: string[] = [];
  const add = (key: string, detail: string): void => {
    changed.push(key);
    details.push(detail);
  };

  if (Boolean(queued.enabled) !== Boolean(current.enabled)) {
    add("disabled", `enabled (${String(queued.enabled)} -> ${String(current.enabled)})`);
  }
  if (queued.roleName !== current.roleName) {
    add("roleName", `role name ("${queued.roleName}" -> "${current.roleName}")`);
  }
  if (queued.source !== current.source) {
    add("source", `source (${queued.source} -> ${current.source})`);
  }
  if (queued.model !== current.model || queued.provider !== current.provider || queued.modelId !== current.modelId) {
    add("provider/model", `provider/model ("${formatModelForReason(queued)}" -> "${formatModelForReason(current)}")`);
  }
  if (queued.modelMode !== current.modelMode) {
    add("modelMode", `model mode (${queued.modelMode} -> ${current.modelMode})`);
  }
  if ((queued.reasoning ?? null) !== (current.reasoning ?? null)) {
    add("reasoning", `reasoning ("${queued.reasoning ?? "inherit"}" -> "${current.reasoning ?? "inherit"}")`);
  }
  if (queued.toolsSpecified !== current.toolsSpecified) {
    add("toolsSpecified", `toolsSpecified (${queued.toolsSpecified} -> ${current.toolsSpecified})`);
  }
  if (!sameStringList(queued.tools, current.tools)) {
    add("tools", `tools (${diffStringLists(queued.tools, current.tools)})`);
  }
  if (!sameStringList(queued.deniedTools, current.deniedTools)) {
    add("deniedTools", `denied tools (${diffStringLists(queued.deniedTools, current.deniedTools)})`);
  }
  if (!samePermission(queued.skills, current.skills) || !sameStringList(queued.deniedSkills, current.deniedSkills)) {
    add("skills", `skills (${formatPermission(queued.skills)} -> ${formatPermission(current.skills)})`);
  }
  if (!samePermission(queued.extensions, current.extensions) || !sameStringList(queued.deniedExtensions, current.deniedExtensions)) {
    add("extensions", `extensions (${formatPermission(queued.extensions)} -> ${formatPermission(current.extensions)})`);
  }
  const queuedPromptHash = queued.promptHash ?? sha256Hex(queued.prompt ?? "");
  const currentPromptHash = current.promptHash ?? sha256Hex(current.prompt ?? "");
  if (queuedPromptHash !== currentPromptHash || (queued.promptMode ?? "replace") !== (current.promptMode ?? "replace")) {
    add("prompt", "prompt changed");
  }
  if ((queued.maxTurns ?? null) !== (current.maxTurns ?? null)) {
    add("maxTurns", `max turns (${queued.maxTurns ?? "unlimited"} -> ${current.maxTurns ?? "unlimited"})`);
  }
  if ((queued.isolation ?? null) !== (current.isolation ?? null)) {
    add("isolation", `isolation (${queued.isolation ?? "none"} -> ${current.isolation ?? "none"})`);
  }
  if ((queued.memory ?? null) !== (current.memory ?? null)) {
    add("memory", `memory (${queued.memory ?? "none"} -> ${current.memory ?? "none"})`);
  }
  if ((queued.computerUse !== false) !== (current.computerUse !== false)) {
    add("computerUse", `desktop tools (${queued.computerUse !== false ? "enabled" : "disabled"} -> ${current.computerUse !== false ? "enabled" : "disabled"})`);
  }
  const queuedDigest = queued.digest ?? digestRoleSnapshot(queued);
  if (changed.length === 0 && queuedDigest !== current.digest) {
    add("digest", `digest (${queuedDigest} -> ${current.digest})`);
  }

  if (changed.length > 0) {
    return {
      ok: false,
      reason: `role snapshot for "${queued.roleName}" changed after queueing: ${details.join("; ")}`,
      changed,
      snapshot: current,
    };
  }
  return { ok: true, snapshot: current };
}
