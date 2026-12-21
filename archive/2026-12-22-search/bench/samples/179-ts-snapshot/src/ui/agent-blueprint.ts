/**
 * Deterministic parsing and host-side validation for AI-generated agent systems.
 * The architect returns JSON only; it never receives write access.
 */

import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { BUILTIN_TOOL_NAMES } from "../agent-types.js";
import { t } from "../i18n.js";
import type { ThinkingLevel } from "../types.js";

export type AgentArchitectureMode =
  | "auto"
  | "single"
  | "skill"
  | "chain"
  | "loop"
  | "scheduled"
  | "full";

export type AgentAutonomyProfile = "safe" | "read-only" | "implementation" | "full";
export type SkillGenerationPolicy = "auto" | "always" | "never";
export type ScheduleRequestMode = "none" | "optional" | "required" | "exact";

export interface ScheduleRequest {
  mode: ScheduleRequestMode;
  hint: string;
  expectedExpression?: string;
}

export interface AgentBlueprintFile {
  name: string;
  content: string;
  primary: boolean;
}

export interface SkillBlueprintFile {
  name: string;
  content: string;
}

export interface ScheduleBlueprint {
  name: string;
  description: string;
  schedule: string;
  prompt: string;
  model?: string;
  thinking?: ThinkingLevel;
  max_turns?: number;
  isolated?: boolean;
  isolation?: "worktree";
}

export interface AgentSystemBlueprint {
  summary: string;
  warnings: string[];
  agents: AgentBlueprintFile[];
  skills: SkillBlueprintFile[];
  schedule?: ScheduleBlueprint;
}

export interface GenerationPromptInput {
  requestedName: string;
  description: string;
  architecture: AgentArchitectureMode;
  autonomy: AgentAutonomyProfile;
  skillPolicy: SkillGenerationPolicy;
  scheduleRequest: ScheduleRequest;
  targetAgentDir: string;
  targetSkillDir: string;
}

export interface BlueprintSelectionContext {
  architecture: AgentArchitectureMode;
  autonomy: AgentAutonomyProfile;
  skillPolicy: SkillGenerationPolicy;
  scheduleRequest: ScheduleRequest;
}

export interface AgentDefinitionInspection {
  frontmatter: Record<string, unknown>;
  tools?: string[];
  disallowedTools: string[];
  extensions?: boolean | string;
  isolated?: boolean;
  isolation?: "worktree";
  handoff: boolean;
  validators: readonly { agentId: string; criteria: readonly string[] }[];
}

const SAFE_RESOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_AGENT_FILES = 6;
const MAX_SKILL_FILES = 8;
const MAX_FILE_CONTENT = 100_000;
const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const AGENT_FIELDS = new Set([
  "display_name",
  "description",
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
  "handoff",
  "prompt_compression",
  "validators",
  "enabled",
  "version",
  "template",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(
  value: unknown,
  field: string,
  options: { allowEmpty?: boolean; maxLength?: number } = {},
): string {
  if (typeof value !== "string") throw new Error(t(`${field} must be a string`, `${field} 必须是字符串`));
  if (!options.allowEmpty && !value.trim()) throw new Error(t(`${field} must not be empty`, `${field} 不能为空`));
  const maxLength = options.maxLength ?? MAX_FILE_CONTENT;
  if (value.length > maxLength) throw new Error(t(`${field} exceeds ${maxLength} characters`, `${field} 超过 ${maxLength} 个字符`));
  return value;
}

function requireSafeName(value: unknown, field: string): string {
  const name = requireString(value, field, { maxLength: 100 }).trim();
  if (!SAFE_RESOURCE_NAME.test(name) || name === "." || name === "..") {
    throw new Error(t(
      `${field} must use only letters, numbers, dot, underscore, and dash; no spaces or paths`,
      `${field} 只能包含字母、数字、点、下划线和连字符；不能有空格或路径`,
    ));
  }
  return name;
}

function requireBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === true || value === false) return value;
  if (typeof value === "string") {
    if (value.toLowerCase() === "true") return true;
    if (value.toLowerCase() === "false") return false;
  }
  throw new Error(t(`${field} must be a boolean`, `${field} 必须是布尔值`));
}

function parseCsv(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error(t(`${field} must be a comma-separated string`, `${field} 必须是以逗号分隔的字符串`));
  const normalized = value.trim();
  if (!normalized || normalized === "none") return [];
  return normalized.split(",").map((item) => item.trim()).filter(Boolean);
}

function parseValidators(
  value: unknown,
  field: string,
): readonly { agentId: string; criteria: readonly string[] }[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(t(`${field} must be a YAML array`, `${field} 必须是 YAML 数组`));
  return value.map((item, index) => {
    if (!isRecord(item)) throw new Error(t(`${field}[${index}] must be an object`, `${field}[${index}] 必须是对象`));
    const agentId = requireSafeName(item.agentId, `${field}[${index}].agentId`);
    if (!Array.isArray(item.criteria) || item.criteria.length === 0) {
      throw new Error(t(
        `${field}[${index}].criteria must be a non-empty string array`,
        `${field}[${index}].criteria 必须是非空字符串数组`,
      ));
    }
    const criteria = item.criteria.map((criterion, criterionIndex) =>
      requireString(criterion, `${field}[${index}].criteria[${criterionIndex}]`, { maxLength: 2_000 }).trim(),
    );
    return { agentId, criteria };
  });
}

function parseDefinition(
  content: unknown,
  field: string,
): { value: string; frontmatter: Record<string, unknown>; body: string } {
  const value = requireString(content, field);
  if (!value.trimStart().startsWith("---")) throw new Error(t(`${field} must start with YAML frontmatter`, `${field} 必须以 YAML frontmatter 开头`));

  let parsed: { frontmatter: Record<string, unknown>; body: string };
  try {
    parsed = parseFrontmatter<Record<string, unknown>>(value);
  } catch (error) {
    throw new Error(t(
      `${field} has invalid YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`,
      `${field} 的 YAML frontmatter 无效：${error instanceof Error ? error.message : String(error)}`,
    ));
  }

  if (!isRecord(parsed.frontmatter)) throw new Error(t(`${field} frontmatter must be a YAML mapping`, `${field} 的 frontmatter 必须是 YAML 映射`));
  if (!parsed.body.trim()) throw new Error(t(`${field} must contain an instruction body after frontmatter`, `${field} 在 frontmatter 后必须包含指令正文`));
  return {
    value: value.endsWith("\n") ? value : `${value}\n`,
    frontmatter: parsed.frontmatter,
    body: parsed.body,
  };
}

function validateAgentFrontmatter(frontmatter: Record<string, unknown>, field: string): AgentDefinitionInspection {
  for (const key of Object.keys(frontmatter)) {
    if (!AGENT_FIELDS.has(key)) throw new Error(t(
      `${field} contains unsupported frontmatter field "${key}"`,
      `${field} 包含不受支持的 frontmatter 字段 "${key}"`,
    ));
  }

  requireString(frontmatter.description, `${field}.description`, { maxLength: 100_000 });
  if (frontmatter.display_name !== undefined) requireString(frontmatter.display_name, `${field}.display_name`, { maxLength: 100 });
  if (frontmatter.model !== undefined) requireString(frontmatter.model, `${field}.model`, { maxLength: 200 });
  if (frontmatter.version !== undefined) requireString(frontmatter.version, `${field}.version`, { maxLength: 100 });

  const tools = parseCsv(frontmatter.tools, `${field}.tools`);
  if (tools) {
    const knownTools = new Set(BUILTIN_TOOL_NAMES);
    const unknown = tools.filter((tool) => !knownTools.has(tool));
    if (unknown.length > 0) throw new Error(t(
      `${field}.tools contains unknown built-in tool(s): ${unknown.join(", ")}`,
      `${field}.tools 包含未知的内置工具：${unknown.join(", ")}`,
    ));
  }
  const disallowedTools = parseCsv(frontmatter.disallowed_tools, `${field}.disallowed_tools`) ?? [];

  for (const key of ["extensions", "skills"] as const) {
    const value = frontmatter[key];
    if (value !== undefined && typeof value !== "boolean" && typeof value !== "string") {
      throw new Error(t(
        `${field}.${key} must be a boolean or comma-separated string`,
        `${field}.${key} 必须是布尔值或逗号分隔字符串`,
      ));
    }
  }

  if (frontmatter.thinking !== undefined) {
    const thinking = requireString(frontmatter.thinking, `${field}.thinking`, { maxLength: 20 }).trim();
    if (!THINKING_LEVELS.has(thinking)) throw new Error(t(`${field}.thinking is not supported`, `${field}.thinking 不受支持`));
  }
  if (frontmatter.max_turns !== undefined) {
    if (!Number.isInteger(frontmatter.max_turns) || (frontmatter.max_turns as number) < 0) {
      throw new Error(t(`${field}.max_turns must be a non-negative integer`, `${field}.max_turns 必须是非负整数`));
    }
  }
  if (frontmatter.prompt_mode !== undefined && frontmatter.prompt_mode !== "replace" && frontmatter.prompt_mode !== "append") {
    throw new Error(t(`${field}.prompt_mode must be replace or append`, `${field}.prompt_mode 必须是 replace 或 append`));
  }
  if (frontmatter.memory !== undefined && !["user", "project", "local"].includes(String(frontmatter.memory))) {
    throw new Error(t(`${field}.memory must be user, project, or local`, `${field}.memory 必须是 user、project 或 local`));
  }
  if (frontmatter.isolation !== undefined && frontmatter.isolation !== "worktree") {
    throw new Error(t(`${field}.isolation must be worktree`, `${field}.isolation 必须是 worktree`));
  }
  if (
    frontmatter.prompt_compression !== undefined
    && !["minimal", "balanced", "aggressive"].includes(String(frontmatter.prompt_compression))
  ) {
    throw new Error(t(
      `${field}.prompt_compression must be minimal, balanced, or aggressive`,
      `${field}.prompt_compression 必须是 minimal、balanced 或 aggressive`,
    ));
  }

  const inheritContext = requireBoolean(frontmatter.inherit_context, `${field}.inherit_context`);
  const runInBackground = requireBoolean(frontmatter.run_in_background, `${field}.run_in_background`);
  const isolated = requireBoolean(frontmatter.isolated, `${field}.isolated`);
  const handoff = requireBoolean(frontmatter.handoff, `${field}.handoff`) ?? false;
  const enabled = requireBoolean(frontmatter.enabled, `${field}.enabled`);
  const template = requireBoolean(frontmatter.template, `${field}.template`);
  void inheritContext;
  void runInBackground;
  void enabled;
  void template;

  return {
    frontmatter,
    tools,
    disallowedTools,
    extensions: frontmatter.extensions as boolean | string | undefined,
    isolated,
    isolation: frontmatter.isolation === "worktree" ? "worktree" : undefined,
    handoff,
    validators: parseValidators(frontmatter.validators, `${field}.validators`),
  };
}

function requireAgentDefinitionFile(content: unknown, field: string): string {
  const parsed = parseDefinition(content, field);
  validateAgentFrontmatter(parsed.frontmatter, `${field}.frontmatter`);
  return parsed.value;
}

function requireSkillDefinitionFile(content: unknown, expectedName: string, field: string): string {
  const parsed = parseDefinition(content, field);
  const name = requireSafeName(parsed.frontmatter.name, `${field}.frontmatter.name`);
  if (name !== expectedName) throw new Error(t(
    `${field} skill name must equal "${expectedName}"`,
    `${field} 的技能名称必须等于 "${expectedName}"`,
  ));
  requireString(parsed.frontmatter.description, `${field}.frontmatter.description`, { maxLength: 10_000 });
  return parsed.value;
}

export function inspectAgentDefinition(content: string, field = "agent"): AgentDefinitionInspection {
  const parsed = parseDefinition(content, field);
  return validateAgentFrontmatter(parsed.frontmatter, `${field}.frontmatter`);
}

/** Remove terminal control characters (including DEL/backspace leakage) and validate the filename. */
export function normalizeWizardName(raw: string): string {
  return requireSafeName(raw.replace(/[\u0000-\u001f\u007f]/g, "").trim(), t("Agent name", "代理名称"));
}

class ArchitectResponseError extends Error {}

function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new ArchitectResponseError(t("Architect returned an empty response", "架构师返回了空响应"));
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new ArchitectResponseError(t("Architect response did not contain a JSON object", "架构师响应未包含 JSON 对象"));
  }
  return unfenced.slice(start, end + 1);
}

function parseSchedule(value: unknown, requestedName: string): ScheduleBlueprint | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) throw new Error(t("schedule must be an object or null", "schedule 必须是对象或 null"));

  const result: ScheduleBlueprint = {
    name: value.name === undefined ? `${requestedName}-schedule` : requireSafeName(value.name, "schedule.name"),
    description: value.description === undefined
      ? `Scheduled execution for ${requestedName}`
      : requireString(value.description, "schedule.description", { maxLength: 500 }).trim(),
    schedule: requireString(value.schedule, "schedule.schedule", { maxLength: 200 }).trim(),
    prompt: requireString(value.prompt, "schedule.prompt", { maxLength: 50_000 }),
  };

  if (value.model !== undefined) result.model = requireString(value.model, "schedule.model", { maxLength: 200 }).trim();
  if (value.thinking !== undefined) {
    const thinking = requireString(value.thinking, "schedule.thinking", { maxLength: 20 }).trim();
    if (!THINKING_LEVELS.has(thinking)) throw new Error(t("schedule.thinking is not supported", "schedule.thinking 不受支持"));
    result.thinking = thinking as ThinkingLevel;
  }
  if (value.max_turns !== undefined) {
    if (!Number.isInteger(value.max_turns) || (value.max_turns as number) < 0) {
      throw new Error(t("schedule.max_turns must be a non-negative integer", "schedule.max_turns 必须是非负整数"));
    }
    result.max_turns = value.max_turns as number;
  }
  if (value.isolated !== undefined) result.isolated = requireBoolean(value.isolated, "schedule.isolated");
  if (value.isolation !== undefined) {
    if (value.isolation !== "worktree") throw new Error(t('schedule.isolation must be "worktree"', 'schedule.isolation 必须是 "worktree"'));
    result.isolation = "worktree";
  }
  return result;
}

export function parseAgentSystemBlueprint(raw: string, requestedName: string): AgentSystemBlueprint {
  let parsed: unknown;
  try {
    parsed = JSON.parse(extractJsonPayload(raw));
  } catch (error) {
    if (error instanceof ArchitectResponseError) throw error;
    throw new Error(t(
      `Architect returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      `架构师返回了无效的 JSON：${error instanceof Error ? error.message : String(error)}`,
    ));
  }

  if (!isRecord(parsed)) throw new Error(t("Blueprint root must be a JSON object", "蓝图根节点必须是 JSON 对象"));
  if (!Array.isArray(parsed.agents) || parsed.agents.length === 0) {
    throw new Error(t("Blueprint must contain at least one agent", "蓝图必须至少包含一个代理"));
  }
  if (parsed.agents.length > MAX_AGENT_FILES) {
    throw new Error(t(`Blueprint may contain at most ${MAX_AGENT_FILES} agents`, `蓝图最多可包含 ${MAX_AGENT_FILES} 个代理`));
  }

  const seenAgents = new Set<string>();
  const agents: AgentBlueprintFile[] = parsed.agents.map((item, index) => {
    if (!isRecord(item)) throw new Error(t(`agents[${index}] must be an object`, `agents[${index}] 必须是对象`));
    const name = requireSafeName(item.name, `agents[${index}].name`);
    if (seenAgents.has(name)) throw new Error(t(`Duplicate agent name: ${name}`, `代理名称重复：${name}`));
    seenAgents.add(name);
    return {
      name,
      content: requireAgentDefinitionFile(item.content, `agents[${index}].content`),
      primary: item.primary === true,
    };
  });

  const requested = agents.find((agent) => agent.name === requestedName);
  if (!requested) {
    throw new Error(t(
      `Blueprint must contain the requested primary agent "${requestedName}"`,
      `蓝图必须包含所请求的主代理 "${requestedName}"`,
    ));
  }
  const markedPrimary = agents.filter((agent) => agent.primary);
  if (markedPrimary.length === 0) requested.primary = true;
  else if (markedPrimary.length !== 1 || markedPrimary[0].name !== requestedName) {
    throw new Error(t(`"${requestedName}" must be the only primary agent`, `"${requestedName}" 必须是唯一的主代理`));
  }
  if (agents[0].name !== requestedName) {
    throw new Error(t(
      `"${requestedName}" must be first in agents execution order`,
      `"${requestedName}" 必须在 agents 执行顺序中排在第一位`,
    ));
  }

  for (const agent of agents) {
    const inspection = inspectAgentDefinition(agent.content, `agent ${agent.name}`);
    for (const validator of inspection.validators) {
      if (validator.agentId === agent.name) {
        throw new Error(t(`Agent "${agent.name}" cannot validate itself`, `代理 "${agent.name}" 不能校验自身`));
      }
      if (!seenAgents.has(validator.agentId)) {
        throw new Error(t(
          `Agent "${agent.name}" references unknown validator agent "${validator.agentId}"`,
          `代理 "${agent.name}" 引用了未知的校验代理 "${validator.agentId}"`,
        ));
      }
    }
  }

  const rawSkills = parsed.skills ?? [];
  if (!Array.isArray(rawSkills)) throw new Error(t("skills must be an array", "skills 必须是数组"));
  if (rawSkills.length > MAX_SKILL_FILES) {
    throw new Error(t(`Blueprint may contain at most ${MAX_SKILL_FILES} skills`, `蓝图最多可包含 ${MAX_SKILL_FILES} 个技能`));
  }
  const seenSkills = new Set<string>();
  const skills: SkillBlueprintFile[] = rawSkills.map((item, index) => {
    if (!isRecord(item)) throw new Error(t(`skills[${index}] must be an object`, `skills[${index}] 必须是对象`));
    const name = requireSafeName(item.name, `skills[${index}].name`);
    if (seenSkills.has(name)) throw new Error(t(`Duplicate skill name: ${name}`, `技能名称重复：${name}`));
    seenSkills.add(name);
    return {
      name,
      content: requireSkillDefinitionFile(item.content, name, `skills[${index}].content`),
    };
  });

  const warnings = parsed.warnings === undefined
    ? []
    : Array.isArray(parsed.warnings)
      ? parsed.warnings
        .filter((warning): warning is string => typeof warning === "string")
        .map((warning) => warning.trim())
        .filter(Boolean)
        .slice(0, 20)
      : (() => { throw new Error(t("warnings must be an array of strings", "warnings 必须是字符串数组")); })();

  return {
    summary: parsed.summary === undefined
      ? t(`Generated ${agents.length} agent(s) and ${skills.length} skill(s)`, `已生成 ${agents.length} 个代理和 ${skills.length} 个技能`)
      : requireString(parsed.summary, "summary", { maxLength: 2_000 }).trim(),
    warnings,
    agents,
    skills,
    schedule: parseSchedule(parsed.schedule, requestedName),
  };
}

export function validateBlueprintForSelections(
  blueprint: AgentSystemBlueprint,
  selection: BlueprintSelectionContext,
): string | undefined {
  if (selection.architecture === "single" && blueprint.agents.length !== 1) {
    return t("Single-agent mode must produce exactly one agent.", "单代理模式必须恰好生成一个代理。");
  }
  if (selection.architecture === "skill" && blueprint.skills.length === 0) {
    return t("Agent + skills mode must produce at least one skill.", "代理 + 技能模式必须至少生成一个技能。");
  }
  if (selection.architecture === "chain") {
    if (blueprint.agents.length < 2) return t("Handoff-chain mode must produce at least two agents.", "交接链模式必须至少生成两个代理。");
    const missingHandoff = blueprint.agents
      .slice(0, -1)
      .find((agent) => !inspectAgentDefinition(agent.content, agent.name).handoff);
    if (missingHandoff) return t(`Chain stage "${missingHandoff.name}" must set handoff: true.`, `链阶段 "${missingHandoff.name}" 必须设置 handoff: true。`);
  }
  if (selection.architecture === "loop") {
    const primary = blueprint.agents.find((agent) => agent.primary);
    if (!primary || inspectAgentDefinition(primary.content, primary.name).validators.length === 0) {
      return t("Agentic-loop mode requires adversarial validators on the primary agent.", "代理循环模式要求主代理具有对抗性校验器。");
    }
  }
  if (selection.skillPolicy === "always" && blueprint.skills.length === 0) {
    return t("The selected skill policy requires at least one generated skill.", "所选技能策略要求至少生成一个技能。");
  }
  if (selection.skillPolicy === "never" && blueprint.skills.length > 0) {
    return t("The selected skill policy forbids generated skills.", "所选技能策略禁止生成技能。");
  }

  const { scheduleRequest } = selection;
  if (scheduleRequest.mode === "none" && blueprint.schedule) {
    return t("On-demand activation forbids a generated schedule.", "按需触发禁止生成计划。");
  }
  if ((scheduleRequest.mode === "required" || scheduleRequest.mode === "exact") && !blueprint.schedule) {
    return t("The selected activation mode requires a schedule.", "所选触发方式要求生成计划。");
  }
  if (
    scheduleRequest.mode === "exact"
    && blueprint.schedule?.schedule !== scheduleRequest.expectedExpression?.trim()
  ) {
    return t(
      `Generated schedule must exactly match "${scheduleRequest.expectedExpression}".`,
      `生成的计划必须与 "${scheduleRequest.expectedExpression}" 完全匹配。`,
    );
  }
  if (selection.architecture === "scheduled" && !blueprint.schedule) {
    return t("Scheduled-agent mode must produce a schedule.", "定时代理模式必须生成计划。");
  }

  if (selection.autonomy === "read-only") {
    for (const agent of blueprint.agents) {
      const inspection = inspectAgentDefinition(agent.content, agent.name);
      if (!inspection.tools) {
        return t(`Read-only agent "${agent.name}" must declare an explicit tools allowlist.`, `只读代理 "${agent.name}" 必须声明显式的工具白名单。`);
      }
      if (inspection.tools.includes("edit") || inspection.tools.includes("write")) {
        return t(`Read-only agent "${agent.name}" may not grant edit or write.`, `只读代理 "${agent.name}" 不得授予 edit 或 write。`);
      }
      if (!inspection.disallowedTools.includes("edit") || !inspection.disallowedTools.includes("write")) {
        return t(`Read-only agent "${agent.name}" must explicitly disallow edit and write.`, `只读代理 "${agent.name}" 必须显式禁用 edit 和 write。`);
      }
      if (inspection.extensions !== false) {
        return t(`Read-only agent "${agent.name}" must set extensions: false.`, `只读代理 "${agent.name}" 必须设置 extensions: false。`);
      }
      if (inspection.isolated !== true) {
        return t(`Read-only agent "${agent.name}" must set isolated: true.`, `只读代理 "${agent.name}" 必须设置 isolated: true。`);
      }
    }
    if (blueprint.schedule && blueprint.schedule.isolated !== true) {
      return t("A schedule for a read-only system must set isolated: true.", "只读系统的计划必须设置 isolated: true。");
    }
  }

  return undefined;
}

const ARCHITECTURE_GUIDANCE: Record<AgentArchitectureMode, string> = {
  auto: "Choose the smallest architecture that fully satisfies the goal. Add supporting agents, skills, validation, or scheduling only when operationally justified.",
  single: "Create one specialist agent. Do not create companion agents.",
  skill: "Create one primary agent plus one or more reusable Agent Skills.",
  chain: "Create a bounded multi-agent handoff chain. Every non-final stage must set handoff: true and define explicit inputs, outputs, stop conditions, and failure behavior.",
  loop: "Create a closed self-validating agentic loop. The primary must declare adversarial validators, bounded retries, success criteria, and failure escalation.",
  scheduled: "Create an agent intended for autonomous timed execution and include a concrete schedule object.",
  full: "Create a production-grade autonomous system with only necessary agents, reusable skills, validators, handoffs, worktree isolation for writes, and scheduling when required.",
};

const AUTONOMY_GUIDANCE: Record<AgentAutonomyProfile, string> = {
  safe: "Use least privilege. Prefer read-only tools and isolated extensions unless writes or external tools are essential.",
  "read-only": "Every agent must use an explicit read-only tools allowlist, disallowed_tools: write, edit, extensions: false, and isolated: true. Any schedule must also set isolated: true.",
  implementation: "Implementation agents may use read, bash, grep, edit, write. Use worktree isolation for mutation and add a read-only reviewer when useful.",
  full: "Allow autonomous implementation, validation, and handoff while keeping hard budgets, bounded retries, and worktree isolation for code changes.",
};

const SKILL_GUIDANCE: Record<SkillGenerationPolicy, string> = {
  auto: "Create skills only for stable, reusable procedures or domain knowledge shared across agents.",
  always: "Create at least one reusable skill and preload it explicitly from the relevant agent frontmatter.",
  never: "Do not create skill files. Keep all required behavior in agent definitions.",
};

export function buildAgentSystemPrompt(input: GenerationPromptInput): string {
  return `You are the agent-system architect for @groeponline/pi-agent-orchestrator.

Design a complete executable custom-agent system.

REQUESTED PRIMARY AGENT NAME: ${input.requestedName}
USER GOAL:
${input.description}

ARCHITECTURE MODE:
${ARCHITECTURE_GUIDANCE[input.architecture]}

AUTONOMY PROFILE:
${AUTONOMY_GUIDANCE[input.autonomy]}

SKILL POLICY:
${SKILL_GUIDANCE[input.skillPolicy]}

ACTIVATION REQUIREMENT:
${input.scheduleRequest.hint}

TARGETS:
- Agent definitions: ${input.targetAgentDir}/<name>.md
- Skills: ${input.targetSkillDir}/<name>/SKILL.md
- You may inspect existing agents and skills with read, grep, and read-only bash.
- You must NOT call write/edit or create files yourself.

SUPPORTED AGENT FRONTMATTER:
- display_name, description, tools, disallowed_tools, extensions, skills, model
- thinking: off|minimal|low|medium|high|xhigh|max
- max_turns, prompt_mode: replace|append, inherit_context, run_in_background
- isolated, memory: user|project|local, isolation: worktree, handoff
- prompt_compression: minimal|balanced|aggressive, validators, enabled

RUNTIME RULES:
1. The first agent and only primary must be exactly "${input.requestedName}".
2. Use only supported frontmatter. Scheduling belongs only in the separate schedule object.
3. Reuse existing skills when appropriate; do not generate duplicates.
4. Every definition must contain parseable YAML frontmatter plus a substantial body.
5. Write-capable agents use isolation: worktree unless the goal explicitly requires the live checkout.
6. Obey the autonomy profile literally; host validation rejects broader permissions.
7. Chains and loops are bounded. No recursive self-spawn without a hard depth/task budget.
8. The agents array is execution order. The wizard runs explicit chains in that order.
9. Non-final chain stages set handoff: true and emit a concrete structured handoff.
10. Loop primaries declare adversarial validators and never validate themselves.
11. Scheduled prompts are self-contained. A schedule launches only the primary agent.
12. Use 1-3 agents where possible; maximum 6 agents and 8 skills.
13. Return strict JSON only: no markdown fence, commentary, or trailing text.

JSON SCHEMA:
{
  "summary": "short architecture summary",
  "warnings": ["real operational caveats only"],
  "agents": [
    {
      "name": "${input.requestedName}",
      "primary": true,
      "content": "---\\ndescription: ...\\ntools: ...\\nprompt_mode: replace\\n---\\n\\nComplete system prompt..."
    }
  ],
  "skills": [
    {
      "name": "safe-skill-name",
      "content": "---\\nname: safe-skill-name\\ndescription: ...\\n---\\n\\nComplete reusable skill instructions..."
    }
  ],
  "schedule": null
}

When scheduling is required, replace schedule:null with:
{
  "name": "${input.requestedName}-schedule",
  "description": "one line",
  "schedule": "cron, interval, +duration, or ISO timestamp exactly as requested",
  "prompt": "self-contained execution prompt",
  "model": "optional provider/modelId",
  "thinking": "optional level",
  "max_turns": 20,
  "isolated": true,
  "isolation": "worktree"
}`;
}
