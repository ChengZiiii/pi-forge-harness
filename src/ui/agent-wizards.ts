import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "../agent-manager.js";
import { reloadCustomAgents } from "../agent-registry.js";
import { getAgentConfig } from "../agent-types.js";
import { currentTrust } from "../current-trust.js";
import type { SubagentScheduler } from "../schedule.js";
import {
  type AgentArchitectureMode,
  type AgentAutonomyProfile,
  type AgentSystemBlueprint,
  type BlueprintSelectionContext,
  buildAgentSystemPrompt,
  normalizeWizardName,
  parseAgentSystemBlueprint,
  type ScheduleRequest,
  type SkillGenerationPolicy,
  validateBlueprintForSelections,
} from "./agent-blueprint.js";
import { writeBlueprintFilesAtomically } from "./agent-blueprint-writer.js";
import {
  normalizePathForCompare,
  resolveRoleEnvironment,
} from "../forge/pool/role-target.js";
import { runNewRoleFlow } from "./role-config-ui.js";
import { t } from "../i18n.js";

interface ChoiceOption<T extends string> {
  en: string;
  zh: string;
  value: T;
}

function choiceLabels<T extends string>(options: ChoiceOption<T>[]): string[] {
  return options.map((option) => t(option.en, option.zh));
}

function pickChoice<T extends string>(choice: string | undefined, options: ChoiceOption<T>[]): T | undefined {
  if (!choice) return undefined;
  return options.find((option) => t(option.en, option.zh) === choice)?.value;
}

const ARCHITECTURE_OPTIONS: ChoiceOption<AgentArchitectureMode>[] = [
  { en: "Claude decides — smallest correct architecture", zh: "由 Claude 决定 — 最小可行架构", value: "auto" },
  { en: "Single specialist agent", zh: "单个专用代理", value: "single" },
  { en: "Agent + reusable skills", zh: "代理 + 可复用技能", value: "skill" },
  { en: "Autonomous handoff chain", zh: "自主交接链", value: "chain" },
  { en: "Self-validating agentic loop", zh: "自校验代理循环", value: "loop" },
  { en: "Timed / scheduled agent", zh: "定时 / 计划代理", value: "scheduled" },
  { en: "Full autonomous system", zh: "完整自主系统", value: "full" },
];

const AUTONOMY_OPTIONS: ChoiceOption<AgentAutonomyProfile>[] = [
  { en: "Safe least-privilege defaults", zh: "安全的最小权限默认值", value: "safe" },
  { en: "Strictly read-only", zh: "严格只读", value: "read-only" },
  { en: "Implementation in isolated worktrees", zh: "在隔离工作树中实现", value: "implementation" },
  { en: "Full autonomy with budgets and validation", zh: "带预算与校验的完全自主", value: "full" },
];

const SKILL_OPTIONS: ChoiceOption<SkillGenerationPolicy>[] = [
  { en: "Claude decides when a reusable skill is justified", zh: "由 Claude 决定何时需要可复用技能", value: "auto" },
  { en: "Always create reusable skills", zh: "总是创建可复用技能", value: "always" },
  { en: "Do not create skills", zh: "不创建技能", value: "never" },
];

type ActivationKind = "none" | "oneshot" | "recurring" | "cron" | "auto";

const ACTIVATION_OPTIONS: ChoiceOption<ActivationKind>[] = [
  { en: "On demand only", zh: "仅按需运行", value: "none" },
  { en: "Run once — ISO date/time or +duration", zh: "运行一次 — ISO 日期/时间或 +时长", value: "oneshot" },
  { en: "Repeat on interval — e.g. 30m, 2h", zh: "按间隔重复 — 例如 30m、2h", value: "recurring" },
  { en: "Cron schedule — e.g. 0 9 * * 1-5", zh: "Cron 计划 — 例如 0 9 * * 1-5", value: "cron" },
  { en: "Let Claude propose timing when the goal requires it", zh: "目标需要时由 Claude 提议时间", value: "auto" },
];

function mapChoice<T>(choice: string | undefined, options: Record<string, T>): T | undefined {
  return choice ? options[choice] : undefined;
}

interface WizardSessionBinding {
  projectCwd: string;
  agentDir: string;
  projectAgentsDir: string;
  globalAgentsDir: string;
  initiallyTrusted: boolean;
  isSessionCurrent(): boolean;
  isProjectTrusted(): boolean;
}

function bindWizardSession(ctx: ExtensionCommandContext): WizardSessionBinding {
  const env = resolveRoleEnvironment(ctx);
  const projectCwd = env.cwd;
  const initiallyTrusted = env.projectTrusted;
  let sessionId: string | undefined;
  try { sessionId = ctx.sessionManager?.getSessionId?.(); } catch { /* fail closed below */ }
  const isSessionCurrent = () => {
    if (sessionId === undefined) return true;
    try {
      return ctx.sessionManager?.getSessionId?.() === sessionId
        && normalizePathForCompare(ctx.cwd) === normalizePathForCompare(projectCwd);
    } catch {
      return false;
    }
  };
  return {
    projectCwd,
    agentDir: env.agentDir,
    projectAgentsDir: env.projectAgentsDir,
    globalAgentsDir: env.globalAgentsDir,
    initiallyTrusted,
    isSessionCurrent,
    isProjectTrusted: () => initiallyTrusted && isSessionCurrent() && currentTrust(ctx, env.agentDir),
  };
}

function agentPath(targetDir: string, name: string): string {
  return join(targetDir, `${name}.md`);
}

function skillPath(targetDir: string, name: string): string {
  return join(targetDir, "..", "skills", name, "SKILL.md");
}

function formatBlueprintSummary(blueprint: AgentSystemBlueprint): string {
  const agents = blueprint.agents
    .map((agent) => `${agent.name}${agent.primary ? " (primary)" : ""}`)
    .join(", ");
  const skills = blueprint.skills.length > 0
    ? blueprint.skills.map((skill) => skill.name).join(", ")
    : t("none", "无");
  const lines = [
    blueprint.summary,
    "",
    t(`Agents: ${agents}`, `代理：${agents}`),
    t(`Skills: ${skills}`, `技能：${skills}`),
    t(`Schedule: ${blueprint.schedule?.schedule ?? "none"}`, `计划：${blueprint.schedule?.schedule ?? "无"}`),
  ];
  if (blueprint.warnings.length > 0) lines.push("", t(`Warnings: ${blueprint.warnings.join(" | ")}`, `警告：${blueprint.warnings.join(" | ")}`));
  return lines.join("\n");
}

async function collectScheduleRequest(
  ctx: ExtensionCommandContext,
  architecture: AgentArchitectureMode,
): Promise<ScheduleRequest | null> {
  const activation = pickChoice(
    await ctx.ui.select(t("Activation", "触发方式"), choiceLabels(ACTIVATION_OPTIONS)),
    ACTIVATION_OPTIONS,
  );
  if (!activation) return null;

  if (activation === "none") {
    if (architecture === "scheduled") {
      return {
        mode: "required",
        hint: "A concrete schedule is required. Infer the safest useful cadence from the user's goal.",
      };
    }
    return { mode: "none", hint: "On demand only. Return schedule: null." };
  }

  if (activation === "auto") {
    return architecture === "scheduled"
      ? {
        mode: "required",
        hint: "A concrete schedule is required. Choose the safest useful cadence from the user's goal.",
      }
      : {
        mode: "optional",
        hint: "Propose a schedule only when recurrence or timing is materially required by the goal.",
      };
  }

  const defaults: Record<string, string> = {
    oneshot: "+10m",
    recurring: "1h",
    cron: "0 9 * * 1-5",
  };
  const expression = (await ctx.ui.input(t("Schedule expression", "计划表达式"), defaults[activation]))?.trim();
  if (!expression) return null;

  const kind = activation === "oneshot"
    ? "one-shot"
    : activation === "recurring"
      ? "recurring interval"
      : "cron";
  return {
    mode: "exact",
    expectedExpression: expression,
    hint: `Create a ${kind} schedule using exactly "${expression}". Do not substitute another cadence.`,
  };
}

function preflightOverwrite(
  ctx: ExtensionCommandContext,
  targetDir: string,
  blueprint: AgentSystemBlueprint,
): Promise<boolean> {
  const existing = [
    ...blueprint.agents.map((agent) => agentPath(targetDir, agent.name)),
    ...blueprint.skills.map((skill) => skillPath(targetDir, skill.name)),
  ].filter(existsSync);
  if (existing.length === 0) return Promise.resolve(true);

  const preview = existing.length <= 8
    ? existing.join("\n")
    : t(`${existing.slice(0, 8).join("\n")}\n…and ${existing.length - 8} more`, `${existing.slice(0, 8).join("\n")}\n…另有 ${existing.length - 8} 项`);
  return ctx.ui.confirm(
    t(
      `Overwrite ${existing.length} existing resource${existing.length === 1 ? "" : "s"}?`,
      `覆盖 ${existing.length} 个现有资源？`,
    ),
    preview,
  );
}

async function persistBlueprint(
  binding: WizardSessionBinding,
  targetDir: string,
  blueprint: AgentSystemBlueprint,
): Promise<void> {
  const projectTarget = isProjectTarget(binding, targetDir);
  if (!binding.isSessionCurrent()) {
    throw new Error(t("The original session changed; no agent files were written.", "原会话已更改；未写入代理文件。"));
  }
  if (projectTarget && !binding.isProjectTrusted()) {
    throw new Error(t("Project trust was revoked; no project files were written.", "项目授权已撤销；未写入项目文件。"));
  }

  const transaction = writeBlueprintFilesAtomically(targetDir, blueprint);
  try {
    await reloadCustomAgents(binding.projectCwd, {
      projectTrusted: binding.isProjectTrusted(),
      agentDir: binding.agentDir,
    });
    if (projectTarget && !binding.isProjectTrusted()) {
      throw new Error(t("Project trust was revoked while loading generated agents.", "加载生成的代理时项目授权已撤销。"));
    }
    const unavailable = blueprint.agents.filter((agent) => {
      const config = getAgentConfig(agent.name);
      return !config || config.enabled === false;
    });
    if (unavailable.length > 0) {
      throw new Error(t(`Generated agent(s) failed runtime loading: ${unavailable.map((agent) => agent.name).join(", ")}`, `生成的代理运行时加载失败：${unavailable.map((agent) => agent.name).join(", ")}`));
    }
    transaction.finalize();
  } catch (error) {
    transaction.rollback();
    try {
      await reloadCustomAgents(binding.projectCwd, {
        projectTrusted: binding.isProjectTrusted(),
        agentDir: binding.agentDir,
      });
    } catch {
      // Preserve the original persistence/validation error.
    }
    throw error;
  }
}

async function generateValidatedBlueprint(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  name: string,
  generatePrompt: string,
  selection: BlueprintSelectionContext,
): Promise<AgentSystemBlueprint | undefined> {
  ctx.ui.notify(t("Architecting agent system...", "正在设计代理系统…"), "info");
  let record = await manager.spawnAndWait(pi, ctx, "Explore", generatePrompt, {
    description: `Architect ${name} agent system`,
    maxTurns: 10,
    isolated: true,
    inheritContext: false,
  });

  for (let attempt = 1; attempt <= 3; attempt++) {
    if (record.status === "error") {
      ctx.ui.notify(t(`Generation failed: ${record.error ?? "unknown error"}`, `生成失败：${record.error ?? "未知错误"}`), "warning");
      return undefined;
    }

    const output = record.result?.trim() ?? "";
    let rejection = "";
    if (!output) {
      rejection = t("The response was empty.", "响应为空。");
    } else {
      try {
        const blueprint = parseAgentSystemBlueprint(output, name);
        rejection = validateBlueprintForSelections(blueprint, selection) ?? "";
        if (!rejection) return blueprint;
      } catch (error) {
        rejection = error instanceof Error ? error.message : String(error);
      }
    }

    if (attempt === 3) {
      ctx.ui.notify(t(`Claude could not produce a valid blueprint: ${rejection}`, `Claude 无法生成有效蓝图：${rejection}`), "warning");
      if (output) await ctx.ui.editor(t("Rejected architect output", "被拒绝的架构输出"), output);
      return undefined;
    }

    ctx.ui.notify(t(`Blueprint rejected (${attempt}/3): ${rejection} Asking Claude to repair it...`, `蓝图被拒绝（${attempt}/3）：${rejection} 正在请 Claude 修复…`), "warning");
    let repaired;
    try {
      repaired = await manager.resume(
        record.id,
        `Your previous blueprint was rejected by the host validator.

REJECTION:
${rejection}

Return a COMPLETE replacement blueprint as strict JSON only. Preserve primary name "${name}". Obey the selected architecture, autonomy, skill policy, and activation requirement literally. Do not use a markdown fence and do not call tools.`,
      );
    } catch (error) {
      ctx.ui.notify(t(`Claude session could not be safely resumed: ${error instanceof Error ? error.message : String(error)}`, `无法安全恢复 Claude 会话：${error instanceof Error ? error.message : String(error)}`), "warning");
      return undefined;
    }
    if (!repaired) {
      ctx.ui.notify(t("Claude session could not be resumed for blueprint repair.", "无法恢复 Claude 会话以修复蓝图。"), "warning");
      return undefined;
    }
    record = repaired;
  }
  return undefined;
}

async function activateSchedule(
  ctx: ExtensionCommandContext,
  scheduler: SubagentScheduler | undefined,
  blueprint: AgentSystemBlueprint,
): Promise<boolean> {
  const schedule = blueprint.schedule;
  const primary = blueprint.agents.find((agent) => agent.primary)?.name;
  if (!schedule || !primary) return false;

  if (!scheduler?.isActive()) {
    ctx.ui.notify(
      t(`Schedule "${schedule.schedule}" was generated but the scheduler is not active in this session.`, `已生成计划「${schedule.schedule}」，但此会话中的调度器未启用。`),
      "warning",
    );
    return false;
  }

  const activate = await ctx.ui.confirm(
    t("Activate generated schedule?", "激活生成的计划？"),
    t(`${schedule.name}\n${schedule.schedule}\nAgent: ${primary}\n\n${schedule.description}`, `${schedule.name}\n${schedule.schedule}\n代理：${primary}\n\n${schedule.description}`),
  );
  if (!activate) return false;

  try {
    await scheduler.addJob({
      name: schedule.name,
      description: schedule.description,
      schedule: schedule.schedule,
      subagent_type: primary,
      prompt: schedule.prompt,
      model: schedule.model,
      thinking: schedule.thinking,
      max_turns: schedule.max_turns,
      isolated: schedule.isolated,
      isolation: schedule.isolation,
    });
    ctx.ui.notify(t(`Activated schedule "${schedule.name}".`, `已激活计划「${schedule.name}」。`), "info");
    return true;
  } catch (error) {
    ctx.ui.notify(
      t(`Agent files were created, but schedule activation failed: ${error instanceof Error ? error.message : String(error)}`, `代理文件已创建，但计划激活失败：${error instanceof Error ? error.message : String(error)}`),
      "warning",
    );
    return false;
  }
}

async function runPrimaryNow(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  blueprint: AgentSystemBlueprint,
  fallbackPrompt: string,
): Promise<void> {
  const primary = blueprint.agents.find((agent) => agent.primary)?.name;
  if (!primary) return;
  const initialPrompt = await ctx.ui.editor(
    t(`Initial task for ${primary}`, `${primary} 的初始任务`),
    blueprint.schedule?.prompt ?? fallbackPrompt,
  );
  if (!initialPrompt?.trim()) return;

  ctx.ui.notify(t(`Starting ${primary}...`, `正在启动 ${primary}…`), "info");
  const record = await manager.spawnAndWait(pi, ctx, primary, initialPrompt.trim(), {
    description: t(`Run generated agent ${primary}`, `运行生成的代理 ${primary}`),
  });
  ctx.ui.notify(
    record.status === "error"
      ? t(`Agent failed: ${record.error ?? "unknown error"}`, `代理失败：${record.error ?? "未知错误"}`)
      : t(`${primary} finished with status ${record.status}.`, `${primary} 已完成，状态：${record.status}。`),
    record.status === "error" ? "warning" : "info",
  );
}

async function runCompleteChainNow(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  blueprint: AgentSystemBlueprint,
  fallbackPrompt: string,
): Promise<void> {
  const initialPrompt = await ctx.ui.editor(t("Initial task for the generated chain", "生成的代理链的初始任务"), fallbackPrompt);
  if (!initialPrompt?.trim()) return;

  let previousOutput = "";
  for (let index = 0; index < blueprint.agents.length; index++) {
    const agent = blueprint.agents[index];
    const stagePrompt = `Execute stage ${index + 1}/${blueprint.agents.length} of this generated chain.

ORIGINAL TASK:
${initialPrompt.trim()}

${previousOutput
  ? `PREVIOUS STAGE OUTPUT / HANDOFF:\n${previousOutput}`
  : "This is the first stage; there is no previous handoff."}

Complete your role, verify its exit criteria, and emit a concrete handoff for the next stage.`;

    ctx.ui.notify(t(`Running chain stage ${index + 1}/${blueprint.agents.length}: ${agent.name}`, `正在运行链阶段 ${index + 1}/${blueprint.agents.length}：${agent.name}`), "info");
    const record = await manager.spawnAndWait(pi, ctx, agent.name, stagePrompt, {
      description: t(`Chain stage ${index + 1}: ${agent.name}`, `链阶段 ${index + 1}：${agent.name}`),
    });
    if (record.status === "error" || !record.result?.trim()) {
      ctx.ui.notify(t(`Chain stopped at ${agent.name}: ${record.error ?? "agent returned no output"}`, `代理链在 ${agent.name} 停止：${record.error ?? "代理未返回输出"}`), "warning");
      return;
    }
    previousOutput = record.result;
  }

  await ctx.ui.editor(t("Chain result", "代理链结果"), previousOutput);
  ctx.ui.notify(t(`Completed ${blueprint.agents.length}-stage agent chain.`, `已完成 ${blueprint.agents.length} 阶段代理链。`), "info");
}

export async function showCreateWizard(
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  manager: AgentManager,
  scheduler?: SubagentScheduler,
): Promise<void> {
  const binding = bindWizardSession(ctx);
  const locationActions = new Map<string, string>();
  const locationOptions: string[] = [];
  if (binding.isProjectTrusted()) {
    const projectOption = t("Project (.pi/agents/)", "项目（.pi/agents/）");
    locationActions.set(projectOption, binding.projectAgentsDir);
    locationOptions.push(projectOption);
  }
  const personalOption = t(`Personal (${binding.globalAgentsDir})`, `个人（${binding.globalAgentsDir}）`);
  locationActions.set(personalOption, binding.globalAgentsDir);
  locationOptions.push(personalOption);
  const location = await ctx.ui.select(t("Choose location", "选择位置"), locationOptions);
  if (!location) return;
  const targetDir = locationActions.get(location);
  if (!targetDir) return;
  if (isProjectTarget(binding, targetDir) && !binding.isProjectTrusted()) {
    ctx.ui.notify(t("Project trust was revoked; project agent creation was cancelled.", "项目授权已撤销；已取消创建项目代理。"), "warning");
    return;
  }
  // Choosing a trusted location goes straight to the generation description.
  // Manual single-role configuration lives in the Role Pool (New role), so no
  // duplicate method branch is offered here.
  await runGenerateWizard(ctx, targetDir, pi, manager, scheduler, binding);
}

export async function showGenerateWizard(
  ctx: ExtensionCommandContext,
  targetDir: string,
  pi: ExtensionAPI,
  manager: AgentManager,
  scheduler?: SubagentScheduler,
): Promise<void> {
  await runGenerateWizard(ctx, targetDir, pi, manager, scheduler, bindWizardSession(ctx));
}

function isProjectTarget(binding: WizardSessionBinding, targetDir: string): boolean {
  return normalizePathForCompare(targetDir) === normalizePathForCompare(binding.projectAgentsDir);
}

async function runGenerateWizard(
  ctx: ExtensionCommandContext,
  targetDir: string,
  pi: ExtensionAPI,
  manager: AgentManager,
  scheduler: SubagentScheduler | undefined,
  binding: WizardSessionBinding,
): Promise<void> {
  if (isProjectTarget(binding, targetDir) && !binding.isProjectTrusted()) {
    ctx.ui.notify(t("Project is not trusted; cannot create project agents.", "项目未受信任；无法创建项目代理。"), "warning");
    return;
  }
  const description = await ctx.ui.editor(
    t("Describe the outcome, inputs, tools, success criteria, constraints, and failure behavior", "描述预期结果、输入、工具、成功标准、约束和失败时的行为"),
    "",
  );
  if (!description?.trim()) return;

  const rawName = await ctx.ui.input(t("Primary agent name (filename, no spaces)", "主代理名称（作为文件名，不能有空格）"));
  if (!rawName) return;
  let name: string;
  try {
    name = normalizeWizardName(rawName);
  } catch (error) {
    ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
    return;
  }

  const architecture = pickChoice(
    await ctx.ui.select(t("Architecture", "架构"), choiceLabels(ARCHITECTURE_OPTIONS)),
    ARCHITECTURE_OPTIONS,
  );
  if (!architecture) return;
  const autonomy = pickChoice(
    await ctx.ui.select(t("Autonomy and permissions", "自治与权限"), choiceLabels(AUTONOMY_OPTIONS)),
    AUTONOMY_OPTIONS,
  );
  if (!autonomy) return;
  const skillPolicy = pickChoice(
    await ctx.ui.select(t("Reusable skills", "可复用技能"), choiceLabels(SKILL_OPTIONS)),
    SKILL_OPTIONS,
  );
  if (!skillPolicy) return;
  const scheduleRequest = await collectScheduleRequest(ctx, architecture);
  if (!scheduleRequest) return;

  const selection: BlueprintSelectionContext = {
    architecture,
    autonomy,
    skillPolicy,
    scheduleRequest,
  };
  const generatePrompt = buildAgentSystemPrompt({
    requestedName: name,
    description: description.trim(),
    architecture,
    autonomy,
    skillPolicy,
    scheduleRequest,
    targetAgentDir: targetDir,
    targetSkillDir: join(targetDir, "..", "skills"),
  });
  const blueprint = await generateValidatedBlueprint(ctx, pi, manager, name, generatePrompt, selection);
  if (!blueprint) return;

  if (!(await ctx.ui.confirm(t("Create this agent system?", "创建此代理系统？"), formatBlueprintSummary(blueprint)))) return;
  if (!(await preflightOverwrite(ctx, targetDir, blueprint))) return;

  try {
    await persistBlueprint(binding, targetDir, blueprint);
  } catch (error) {
    ctx.ui.notify(
      t(`Failed to create agent system; all file changes were rolled back: ${error instanceof Error ? error.message : String(error)}`, `创建代理系统失败；所有文件更改已回滚：${error instanceof Error ? error.message : String(error)}`),
      "warning",
    );
    return;
  }

  const scheduled = await activateSchedule(ctx, scheduler, blueprint);
  const warningText = blueprint.warnings.length > 0
    ? t(`\nWarnings: ${blueprint.warnings.join(" | ")}`, `\n警告：${blueprint.warnings.join(" | ")}`)
    : "";
  ctx.ui.notify(
    t(
      `Created ${blueprint.agents.length} agent(s) and ${blueprint.skills.length} skill(s)${scheduled ? " with an active schedule" : ""}.${warningText}`,
      `已创建 ${blueprint.agents.length} 个代理和 ${blueprint.skills.length} 个技能${scheduled ? "，并启用计划" : ""}。${warningText}`,
    ),
    blueprint.warnings.length > 0 ? "warning" : "info",
  );

  const nextActions = new Map<string, "finish" | "primary" | "chain" | "schedule">();
  const finishLabel = t("Finish", "完成");
  const primaryLabel = t("Run primary agent now", "立即运行主代理");
  const chainLabel = t("Run complete chain now", "立即运行完整代理链");
  const scheduleLabel = t("Activate generated schedule", "激活生成的计划");
  nextActions.set(finishLabel, "finish");
  nextActions.set(primaryLabel, "primary");
  const nextOptions = [finishLabel, primaryLabel];
  if (blueprint.agents.length > 1) {
    nextActions.set(chainLabel, "chain");
    nextOptions.push(chainLabel);
  }
  if (blueprint.schedule && scheduler?.isActive() && !scheduled) {
    nextActions.set(scheduleLabel, "schedule");
    nextOptions.push(scheduleLabel);
  }
  const nextChoice = await ctx.ui.select(t("Next action", "下一步"), nextOptions);
  const nextAction = nextChoice ? nextActions.get(nextChoice) : undefined;
  if (nextAction === "primary") {
    await runPrimaryNow(ctx, pi, manager, blueprint, description.trim());
  } else if (nextAction === "chain") {
    await runCompleteChainNow(ctx, pi, manager, blueprint, description.trim());
  } else if (nextAction === "schedule") {
    await activateSchedule(ctx, scheduler, blueprint);
  }
}

export async function showManualWizard(ctx: ExtensionCommandContext, targetDir: string): Promise<void> {
  const env = resolveRoleEnvironment(ctx);
  const wanted = normalizePathForCompare(targetDir);
  let scope: "project" | "global" | undefined;
  if (wanted === normalizePathForCompare(env.projectAgentsDir)) scope = "project";
  else if (wanted === normalizePathForCompare(env.globalAgentsDir)) scope = "global";
  if (scope === "project" && !env.projectTrusted) {
    ctx.ui.notify(t("Project is not trusted; cannot create a project role.", "项目未受信任；无法创建项目角色。"), "warning");
    return;
  }
  if (scope) {
    await runNewRoleFlow(ctx, ctx.modelRegistry, {
      initialScope: scope,
      resolveEnv: () => resolveRoleEnvironment(ctx),
    });
    return;
  }
  await runNewRoleFlow(ctx, ctx.modelRegistry, { resolveEnv: () => resolveRoleEnvironment(ctx) });
}
