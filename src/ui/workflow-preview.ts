import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PreparedWorkflow, WorkflowProposal } from "../forge/workflows/launch-control.js";
import { supportsCustomUi } from "./host-capability.js";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type TUI } from "./tui-shim.js";
import { t } from "../i18n.js";

export type WorkflowPreviewAction = "approve-source" | "start" | "defer";
export type WorkflowPreviewActions = {
  alive: () => boolean;
  decide: (action: WorkflowPreviewAction) => Promise<void>;
  saveTemplate: (name: string) => Promise<void | "reported">;
  modify: () => Promise<void>;
  previous?: PreparedWorkflow;
};

type DynamicEnvelope = {
  objective?: unknown;
  programDigest?: unknown;
  bindingsDigest?: unknown;
  bounds?: unknown;
  limits?: unknown;
  body?: unknown;
  final?: unknown;
  checks?: unknown;
  artifacts?: unknown;
  bindings?: unknown;
  frozen?: unknown;
};
type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => Boolean(value && typeof value === "object" && !Array.isArray(value));
const clean = (value: unknown): string => {
  if (typeof value !== "string") return "";
  return value.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\b([A-Z0-9_]*(?:API[_-]?KEY|TOKEN|PASSWORD|SECRET)[A-Z0-9_]*)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16})\b/g, "[redacted]");
};
const display = (value: unknown, fallback = t("(not specified)", "（未指定）")) => {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? t("yes", "是") : t("no", "否");
  const text = clean(value).trim();
  return text || fallback;
};
const entries = (value: unknown): Array<[string, unknown]> => isRow(value) ? Object.entries(value) : [];
const asLines = (value: unknown): string[] => Array.isArray(value) ? value.filter(item => typeof item === "string").map(item => display(item)) : [];
const idFor = (value: unknown, fallback: string) => typeof value === "string" && value.trim() ? clean(value) : fallback;

function readDynamicEnvelope(proposal: WorkflowProposal): DynamicEnvelope | undefined {
  if (!proposal.adapterId?.startsWith("dynamic.")) return undefined;
  try {
    const value: unknown = JSON.parse(proposal.objective);
    if (!isRow(value) || typeof value.programDigest !== "string" || typeof value.bindingsDigest !== "string" || !Array.isArray(value.body)) return undefined;
    return value as DynamicEnvelope;
  } catch { return undefined; }
}

function taskLabel(id: string, tasks: Map<string, WorkflowProposal["tasks"][number]>) {
  const task = tasks.get(id);
  return task ? `${display(task.description, id)} (${id})` : id;
}

function renderDynamicStep(step: unknown, depth = 0): string[] {
  if (!isRow(step)) return [`${"  ".repeat(depth)}${t("Unrecognized step shape", "无法识别的步骤结构")}`];
  const op = idFor(step.op, t("step", "步骤"));
  const id = idFor(step.id, op);
  const pad = "  ".repeat(Math.min(depth, 8));
  const one = (key: string) => display(step[key]);
  const nested = (items: unknown, level = depth + 1) => Array.isArray(items)
    ? items.flatMap(item => renderDynamicStep(item, level))
    : [`${"  ".repeat(Math.min(level, 8))}${t("No prepared steps", "没有已准备的步骤")}`];
  switch (op) {
    case "stage": {
      const args = entries(step.args).map(([key, value]) => `${clean(key)}=${display(value)}`).join(", ") || t("none", "无");
      return [`${pad}• ${t("Workflow stage", "工作流阶段")}: ${one("group")}`,
        `${pad}  ${t("Arguments", "参数")}: ${args}`,
        `${pad}  ${t("Stage reference", "阶段标识")}: ${id}`];
    }
    case "parallel": {
      return [`${pad}• ${t("Parallel branches (runtime limits and resource claims still apply)", "并行分支（仍受运行时上限和资源声明约束）")} · ${id}`];
    }
    case "if":
      return [`${pad}• ${t("Conditional; outcome is not known before execution", "条件分支；执行前结果未知")} · ${id}: ${one("test")}`,
        `${pad}  ${t("Then", "满足条件")}:`, ...nested(step.then), `${pad}  ${t("Else", "否则")}:`, ...nested(step.else)];
    case "repeat":
      return [`${pad}• ${t("Repeat (actual count is runtime-dependent)", "循环（实际次数由运行时决定）")} · ${id} · ${t("maximum", "上限")} ${one("max")} · ${t("until", "结束条件")} ${one("until")}`,
        ...nested(step.body)];
    case "map":
      return [`${pad}• ${t("Map over runtime values", "映射运行时数据")} · ${id} · ${t("input", "输入")} ${one("over")} · ${t("maximum items", "项目上限")} ${one("max")} · ${t("parallel cap", "并行上限")} ${one("parallel")}`,
        ...nested(step.body)];
    case "hole":
      return [`${pad}• ${t("Not-yet-filled branch; details remain unknown until an explicit fill", "尚待补写的分支；明确补写前详情未知")} · ${id}`,
        `${pad}  ${t("Inputs", "输入")}: ${entries(step.inputs).map(([key, value]) => `${clean(key)}=${display(value)}`).join(", ") || t("none", "无")}`,
        `${pad}  ${t("Groups", "任务组")}: ${asLines(step.groups).map(clean).join(", ") || t("none", "无")}; ${t("step limit", "步骤上限")} ${one("maxSteps")}; ${t("fill limit", "补写上限")} ${one("maxFills")}`];
    case "consume": {
      const routes = isRow(step.routes) ? step.routes : undefined;
      return [`${pad}• ${t("Consume / route", "消费 / 路由")} · ${id} · ${t("channel", "通道")} ${one("channel")} · ${t("parallel cap", "并行上限")} ${one("parallel")} · ${t("maximum", "上限")} ${one("max")}`,
        ...(routes ? [`${pad}  ${t("Routing cases", "路由条件")}: ${entries(routes.cases).map(([key, value]) => `${clean(key)} → ${display(value)}`).join("; ") || t("none", "无")}; ${t("default", "默认")} ${display(routes.default)}`] : [])];
    }
    case "emit": return [`${pad}• ${t("Emit to channel", "写入通道")} · ${id} · ${one("channel")} ← ${one("value")}`];
    case "ask": return [`${pad}• ${t("Ask / wait for input", "提问 / 等待输入")} · ${id} · ${one("ref")}`];
    case "check": return [`${pad}• ${t("Check", "检查")} · ${id} · ${one("ref")}`];
    default: {
      const attrs = ["module", "path", "pattern", "max", "ref", "equalsExit", "over", "field", "compare", "value", "order"]
        .filter(key => step[key] !== undefined).map(key => `${key}=${display(step[key])}`);
      return [`${pad}• ${clean(op)} · ${id}${attrs.length ? ` · ${attrs.join(" · ")}` : ""}`];
    }
  }
}

function groupTaskDescription(groupName: string, taskName: string, envelope: DynamicEnvelope): string | undefined {
  const bindings = isRow(envelope.bindings) ? envelope.bindings : {};
  const groups = isRow(bindings.groups) ? bindings.groups : {};
  const group = isRow(groups[groupName]) ? groups[groupName] as Row : undefined;
  const tasks = group && isRow(group.tasks) ? group.tasks : {};
  const task = isRow(tasks[taskName]) ? tasks[taskName] as Row : undefined;
  return typeof task?.description === "string" ? clean(task.description) : undefined;
}

function stageDependencies(step: unknown, envelope: DynamicEnvelope): string[] {
  if (!isRow(step) || step.op !== "stage" || typeof step.group !== "string") return [];
  const groupName = step.group;
  const bindings = isRow(envelope.bindings) ? envelope.bindings : {};
  const groups = isRow(bindings.groups) ? bindings.groups : {};
  const group = isRow(groups[groupName]) ? groups[groupName] as Row : undefined;
  const tasks = group && isRow(group.tasks) ? group.tasks : {};
  const result: string[] = [];
  for (const [argument, expression] of entries(step.args)) {
    if (typeof expression !== "string") continue;
    const parts = expression.split(".");
    if (parts.length < 2) continue;
    const taskName = parts[0] === groupName ? parts[1] : parts[0];
    if (typeof tasks[taskName] === "undefined") continue;
    const description = groupTaskDescription(groupName, taskName, envelope);
    if (description) result.push(`${description} (${t("input", "输入")}: ${clean(argument)})`);
  }
  return [...new Set(result)];
}

function renderDynamicSequence(steps: unknown[], depth = 0, envelope?: DynamicEnvelope): string[] {
  const lines: string[] = [];
  let pendingJoin: string[] = [];
  for (const step of steps) {
    if (isRow(step) && step.op === "stage") {
      const dependencies = envelope ? stageDependencies(step, envelope) : [];
      const joins = [...pendingJoin, ...dependencies];
      if (joins.length > 1) lines.push(`${"  ".repeat(Math.min(depth, 8))}${t("Joins after all prerequisites", "汇合：等待所有前置项完成")}: ${[...new Set(joins)].join("; ")}`);
      else if (joins.length === 1) lines.push(`${"  ".repeat(Math.min(depth, 8))}${t("Depends on", "依赖")}: ${joins[0]}`);
      lines.push(...renderDynamicStep(step, depth));
      pendingJoin = [];
    } else if (isRow(step) && step.op === "parallel") {
      const branches = entries(step.branches);
      const names = branches.map(([name]) => clean(name));
      lines.push(...renderDynamicStep(step, depth));
      for (const [name, branch] of branches) {
        lines.push(`${"  ".repeat(Math.min(depth + 1, 8))}├─ ${clean(name)}`);
        if (Array.isArray(branch)) lines.push(...renderDynamicSequence(branch, depth + 2, envelope));
      }
      pendingJoin = names.map(name => `${t("parallel branch", "并行分支")} ${name}`);
    } else if (isRow(step) && ["if", "repeat", "map"].includes(String(step.op))) {
      lines.push(...renderDynamicStep(step, depth));
      for (const key of ["then", "else", "body"]) if (Array.isArray(step[key])) lines.push(...renderDynamicSequence(step[key] as unknown[], depth + 1, envelope));
    } else lines.push(...renderDynamicStep(step, depth));
  }
  return lines;
}

function dynamicLines(envelope: DynamicEnvelope): string[] {
  const lines: string[] = [t("Dynamic program outline", "Dynamic 程序结构")];
  const limits = isRow(envelope.limits) ? envelope.limits : {};
  const bounds = isRow(envelope.bounds) ? envelope.bounds : {};
  const budget = [
    limits.steps !== undefined ? `${t("step cap", "步骤上限")} ${display(limits.steps)}` : "",
    limits.parallel !== undefined ? `${t("parallel cap", "并行上限")} ${display(limits.parallel)}` : "",
    limits.attempts !== undefined ? `${t("attempt cap", "尝试上限")} ${display(limits.attempts)}` : "",
    limits.seconds !== undefined ? `${t("time cap", "时间上限")} ${display(limits.seconds)} ${t("seconds", "秒")}` : "",
    limits.fills !== undefined ? `${t("fill cap", "补写上限")} ${display(limits.fills)}` : "",
  ].filter(Boolean);
  if (budget.length) lines.push(`  ${t("Frozen limits", "冻结上限")}: ${budget.join(" · ")}`);
  const planned = ["steps", "attempts", "fills"].filter(key => bounds[key] !== undefined).map(key => `${key}=${display(bounds[key])}`);
  if (planned.length) lines.push(`  ${t("Static upper-bound analysis", "静态上界分析")}: ${planned.join(" · ")}`);
  if (Array.isArray(envelope.body)) lines.push(...renderDynamicSequence(envelope.body));
  const finals = asLines(envelope.final);
  if (finals.length) lines.push(`${t("Final checks", "最终检查")}: ${finals.map(clean).join(", ")}`);
  for (const [key, check] of entries(envelope.checks)) {
    if (!isRow(check)) { lines.push(`${t("Check", "检查")} ${clean(key)}: ${display(check)}`); continue; }
    const artifacts = asLines(check.artifacts).map(clean);
    lines.push(`${t("Frozen check", "冻结检查")} ${clean(key)}: ${t("entry", "入口")} ${display(check.entry)} · ${t("cwd", "目录")} ${display(check.cwd)} · ${t("timeout", "超时")} ${display(check.timeout)}s`);
    if (Array.isArray(check.args) && check.args.length) lines.push(`  ${t("Arguments", "参数")}: ${check.args.map(value => display(value)).join(" ")}`);
    if (artifacts.length) lines.push(`  ${t("Expected artifacts", "预期成果")}: ${artifacts.join(", ")}`);
  }
  const artifacts = entries(envelope.artifacts);
  if (artifacts.length) {
    lines.push(t("Declared artifact paths", "已声明成果路径"));
    for (const [key, path] of artifacts) lines.push(`  • ${clean(key)} → ${display(path)}`);
  }
  if (envelope.body && Array.isArray(envelope.body) && envelope.body.some(step => containsOperation(step, "hole"))) {
    lines.push(t("Some work is intentionally not fully known until an explicit fill; this preview does not fill or execute it.", "部分工作须经明确补写后才完整可知；此预览不会补写或执行。"));
  }
  lines.push(t("Conditions, loop counts, runtime data and generated descendants are not executed or predicted here.", "此处不执行或预测条件结果、循环次数、运行时数据及生成的后续节点。"));
  return lines;
}

function containsOperation(value: unknown, op: string): boolean {
  if (Array.isArray(value)) return value.some(item => containsOperation(item, op));
  if (!isRow(value)) return false;
  if (value.op === op) return true;
  return Object.values(value).some(child => containsOperation(child, op));
}

function sourceLabel(prepared: PreparedWorkflow): string {
  const basis = prepared.basis;
  switch (basis.kind) {
    case "plan": return `Plan ${basis.objectId} · revision ${basis.revision}`;
    case "openspec": return `OpenSpec ${basis.changeId} · ${basis.revision}`;
    case "file": return `File ${basis.path}`;
    case "session": return `Session message ${basis.messageId}`;
  }
}

/** Use frozen task bindings, never turn module candidates into scheduler claims. */
function dispatchScope(envelope: DynamicEnvelope | undefined, id: string): string[] {
  const bindings = envelope?.bindings;
  const [prefix, group, name] = id.split(".");
  if (prefix !== "g" || !isRow(bindings) || !isRow(bindings.groups)) return [];
  const definition = bindings.groups[group];
  if (!isRow(definition) || !isRow(definition.tasks)) return [];
  const task = definition.tasks[name];
  if (!isRow(task) || !Array.isArray(task.resources)) return [];
  const paths = asLines(task.resources);
  const lines = paths.length ? [`${t("Fixed write claims", "固定写入声明")}: ${paths.join("; ")}`] : [];
  if (typeof task.moduleArg === "string") {
    lines.push(`${t("Module candidates; add only the selected mapping at dispatch", "模块候选；派发时仅追加所选映射")} (${display(task.moduleArg)}):`);
    for (const [key, files] of entries(bindings.modules)) lines.push(`  ${display(key)} → ${asLines(files).join("; ")}`);
  } else if (!paths.length) lines.push(t("Fallback: exclusive project root (.)", "回退：独占项目根目录 (.)"));
  return lines;
}

function taskGraphLines(proposal: WorkflowProposal, dynamic?: DynamicEnvelope): string[] {
  const tasks = new Map(proposal.tasks.map(task => [task.id, task]));
  const lines = [t("Prepared stages and dependencies", "已准备阶段与依赖")];
  if (dynamic) lines.push(t("Resource claims coordinate dispatch; they do not grant file write permission.", "资源声明仅协调派发，不授予文件写入权限。"));
  for (const task of proposal.tasks) {
    const deps = task.dependencies;
    const graph = deps.length ? deps.map(id => taskLabel(id, tasks)).join(", ") : t("no prerequisite", "无前置依赖");
    const structure = deps.length > 1 ? t("join after all listed prerequisites", "汇合：等待所列前置项全部完成") : deps.length ? t("depends on", "依赖") : t("no task dependency", "无任务依赖");
    lines.push(`  • ${display(task.description, task.id)}`);
    lines.push(`    ${structure}: ${graph}`);
    lines.push(`    ${t("Role", "角色")}: ${display(task.agent)} · ${t("Acceptance", "验收")}: ${task.acceptance.map(value => display(value)).join("; ")}`);
    if (task.wave !== undefined) lines.push(`    ${t("Wave", "波次")}: ${task.wave}`);
    const claims = task.claims ?? [];
    const scope = dispatchScope(dynamic, task.id);
    if (scope.length) lines.push(...scope.map(line => `    ${line}`));
    else lines.push(claims.length
      ? `    ${t("Declared scope", "声明范围")}: ${claims.map(claim => `${claim.mode} ${display(claim.path)}`).join("; ")}`
      : `    ${t("Declared scope", "声明范围")}: ${t("no path claim is recorded for this task", "此任务没有记录路径范围声明")}`);
    if (task.checks?.length) lines.push(`    ${t("Frozen checks", "冻结检查")}: ${task.checks.map(check => `${display(check.file)} contains ${display(check.text)}`).join("; ")}`);
    lines.push(`    ${t("Stage reference", "阶段标识")}: ${task.id}`);
  }
  lines.push(t("Parallelism is shown only where the Dynamic program explicitly declares parallel branches; the prepared task list alone does not prove stages can run together.",
    "仅在 Dynamic 程序明确声明并行分支时展示并行；仅凭准备任务列表不能断定阶段可同时运行。"));
  return lines;
}

function changedTaskSummary(current: PreparedWorkflow, previous: PreparedWorkflow): string[] {
  const oldTasks = new Map(previous.proposal.tasks.map(task => [task.id, task]));
  const newTasks = new Map(current.proposal.tasks.map(task => [task.id, task]));
  const oldDynamic = readDynamicEnvelope(previous.proposal);
  const newDynamic = readDynamicEnvelope(current.proposal);
  const lines = [t("Version comparison with the selected previous preparation", "与所选上一份准备记录比较")];
  const oldTitle = display(oldDynamic?.objective ?? previous.proposal.objective);
  const newTitle = display(newDynamic?.objective ?? current.proposal.objective);
  if (oldTitle !== newTitle) lines.push(`  ${t("Title", "标题")}: ${oldTitle} → ${newTitle}`);
  else lines.push(`  ${t("Title", "标题")}: ${oldTitle} → ${newTitle} (${t("unchanged", "未变")})`);
  const oldLimits = isRow(oldDynamic?.limits) ? oldDynamic.limits : {};
  const newLimits = isRow(newDynamic?.limits) ? newDynamic.limits : {};
  for (const [field, label] of [["parallel", t("parallel cap", "并发上限")], ["steps", t("step cap", "步骤上限")], ["attempts", t("attempt cap", "尝试上限")], ["seconds", t("time cap (seconds)", "时间上限（秒）")], ["fills", t("fill cap", "补写上限")]] as const) {
    if (oldLimits[field] !== undefined || newLimits[field] !== undefined) {
      lines.push(`  ${label}: ${display(oldLimits[field])} → ${display(newLimits[field])}`);
    }
  }
  if (!newDynamic && (previous.proposal.seats !== current.proposal.seats || previous.proposal.maxTurns !== current.proposal.maxTurns || previous.proposal.maxMinutes !== current.proposal.maxMinutes)) {
    lines.push(`  ${t("Capacity / budget", "容量 / 预算")}: ${previous.proposal.seats}/${display(previous.proposal.maxTurns)}/${display(previous.proposal.maxMinutes)} → ${current.proposal.seats}/${display(current.proposal.maxTurns)}/${display(current.proposal.maxMinutes)}`);
  }
  for (const [id, task] of newTasks) {
    const old = oldTasks.get(id);
    if (!old) { lines.push(`  + ${id}: ${display(task.description)}`); continue; }
    const fields: string[] = [];
    const before = dispatchScope(oldDynamic, id), after = dispatchScope(newDynamic, id);
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      lines.push(`  ~ ${id} · ${t("Dispatch scope", "派发范围")}`,
        ...before.map(line => `    − ${line}`), ...after.map(line => `    + ${line}`));
    }
    if (old.description !== task.description) fields.push(t("description", "说明"));
    if (old.agent !== task.agent) fields.push(t("role", "角色"));
    if (old.dependencies.join("\0") !== task.dependencies.join("\0")) fields.push(t("dependencies", "依赖"));
    if ((old.claims ?? []).map(c => `${c.mode}:${c.path}`).join("\0") !== (task.claims ?? []).map(c => `${c.mode}:${c.path}`).join("\0")) fields.push(t("scope", "范围"));
    if (old.acceptance.join("\0") !== task.acceptance.join("\0")) fields.push(t("acceptance", "验收"));
    if (fields.length) lines.push(`  ~ ${id}: ${fields.join(", ")}`);
  }
  for (const id of oldTasks.keys()) if (!newTasks.has(id)) lines.push(`  − ${id}`);
  if (lines.length === 1) lines.push(`  ${t("No task-field differences", "任务字段无差异")}`);
  if (current.digest !== previous.digest) lines.push(`  ${t("Preparation digest differs; prior decisions do not transfer.", "准备摘要不同；旧决定不会转移。")}`);
  return lines;
}

function stageNames(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(stageNames);
  if (!isRow(value)) return [];
  const own = value.op === "stage" && typeof value.group === "string" ? [clean(value.group)] : [];
  return [...own, ...Object.values(value).flatMap(stageNames)];
}

function readableStageName(name: string): string {
  const known: Record<string, [string, string]> = {
    scan: ["scan", "检查"], inspect: ["inspect", "检查"], load: ["load", "加载"], cache: ["cache", "缓存"],
    review: ["review", "审阅"], summarize: ["summarize", "汇总"], summary: ["summary", "汇总"],
    test: ["test", "测试"], build: ["build", "构建"], report: ["report", "报告"],
  };
  const label = known[name.toLowerCase()];
  return label ? t(label[0], label[1]) : name;
}

function summaryLines(prepared: PreparedWorkflow, scope: string): string[] {
  const proposal = prepared.proposal;
  const dynamic = readDynamicEnvelope(proposal);
  const lines = [
    `${t("Dynamic workflow", "Dynamic 工作流")} · ${display(dynamic?.objective ?? proposal.objective)}`,
    t("Prepared only · not started · no work has executed", "仅完成准备 · 尚未启动 · 未执行任何工作"),
    `${t("Source", "来源")}: ${sourceLabel(prepared)}`,
  ];
  if (dynamic && isRow(dynamic.limits) && dynamic.limits.parallel !== undefined) {
    lines.push(`${t("Dynamic concurrency cap", "Dynamic 并发上限")}: ${display(dynamic.limits.parallel)}`);
  } else lines.push(`${t("Execution capacity cap", "执行容量上限")}: ${display(proposal.seats)}`);
  if (dynamic && isRow(dynamic.limits) && dynamic.limits.seconds !== undefined) lines.push(`${t("Time cap", "时间上限")}: ${display(dynamic.limits.seconds)} ${t("seconds", "秒")}`);
  else if (proposal.maxMinutes !== undefined) lines.push(`${t("Time cap", "时间上限")}: ${display(proposal.maxMinutes)} ${t("minutes", "分钟")}`);
  if (dynamic) {
    const stages = [...new Set(stageNames(dynamic.body))];
    if (stages.length) lines.push(`${t("Prepared stages", "已准备阶段")}: ${stages.map(readableStageName).join(" · ")}`);
    const parallels = collectParallel(dynamic.body);
    if (parallels.length) lines.push(`${t("Declared parallel sections", "已声明并行部分")}: ${parallels.map(count => `${count} ${t("branches", "个分支")}`).join(", ")}`);
    if (containsOperation(dynamic.body, "hole")) lines.push(t("Some branch details remain unknown until an explicit fill.", "部分分支须经明确补写后才完整可知。"));
  } else {
    const tasks = proposal.tasks.slice(0, 4);
    if (tasks.length) {
      lines.push(t("Prepared work", "已准备工作"));
      for (const task of tasks) lines.push(`  • ${display(task.description, task.id)}`);
      if (proposal.tasks.length > tasks.length) lines.push(t("More stages are available in full details.", "更多阶段见完整详情。"));
    }
  }
  lines.push(t("Choose View full details to review every dependency, scope, role and check.", "选择“查看完整详情”可审阅全部依赖、范围、角色与检查。"));
  if (scope.split("\n").length > lines.length) lines.push(t("The complete scope remains available by scrolling through full details.", "完整范围可在完整详情中逐页查看。"));
  return lines;
}

function collectParallel(value: unknown): number[] {
  if (Array.isArray(value)) return value.flatMap(collectParallel);
  if (!isRow(value)) return [];
  const own = value.op === "parallel" ? [entries(value.branches).length] : [];
  return [...own, ...Object.values(value).flatMap(collectParallel)];
}

/** Readable, non-JSON execution scope shared by Dynamic preview and confirmation. */
export function workflowScopeText(prepared: PreparedWorkflow): string {
  const proposal = prepared.proposal;
  const dynamic = readDynamicEnvelope(proposal);
  const lines = [
    `${t("Dynamic workflow scope", "Dynamic 工作流范围")} · ${display(proposal.objective && dynamic?.objective ? dynamic.objective : proposal.objective)}`,
    `${t("Status", "状态")}: ${t("not started; this preview has not executed anything", "尚未开始；此预览没有执行任何工作")}`,
    `${t("Preparation", "准备引用")}: ${prepared.ref} · ${t("object", "对象")} ${prepared.objectId} · ${t("target", "目标")} ${prepared.targetId}`,
    `${t("Source", "来源")}: ${sourceLabel(prepared)}`,
    `${t("Execution capacity", "执行容量")}: ${proposal.seats} ${t("seat(s), maximum", "席位上限")}`,
  ];
  if (proposal.maxTurns !== undefined) lines.push(`${t("Attempt/turn cap", "尝试 / 轮次上限")}: ${proposal.maxTurns}`);
  if (proposal.maxMinutes !== undefined) lines.push(`${t("Time cap", "时间上限")}: ${proposal.maxMinutes} ${t("minutes", "分钟")}`);
  if (dynamic?.programDigest) lines.push(`${t("Program version", "程序版本")} ${String(dynamic.programDigest).slice(0, 16)} · ${t("bindings version", "绑定版本")} ${String(dynamic.bindingsDigest).slice(0, 16)}`);
  lines.push(...taskGraphLines(proposal, dynamic));
  if (dynamic) lines.push(...dynamicLines(dynamic));
  if (proposal.kind === "composite" && !dynamic) lines.push(t("Composite adapter stages are represented only by the prepared task list above; no additional stage details are available in this record.", "此记录只提供上方准备任务列表；没有更多复合阶段详情。"));
  if (proposal.supervision === "none") lines.push(t("Goal supervision: not attached by this preparation.", "Goal 监督：此准备记录未附加。"));
  else lines.push(t("Goal supervision is part of this proposal; its frozen checks are listed above where present.", "此方案包含 Goal 监督；存在的冻结检查已在上方列出。"));
  if (prepared.digest) lines.push(`${t("Prepared version digest", "准备版本摘要")}: ${prepared.digest}`);
  if (prepared.createdAt) lines.push(`${t("Prepared at", "准备时间")}: ${new Date(prepared.createdAt).toISOString()}`);
  return lines.join("\n");
}

export function fullScopeWithPrevious(prepared: PreparedWorkflow, previous?: PreparedWorkflow): string {
  const scope = workflowScopeText(prepared);
  return previous ? `${scope}\n\n${changedTaskSummary(prepared, previous).join("\n")}` : scope;
}

type ActionChoice = "details" | "modify" | "template" | WorkflowPreviewAction;
const actions: Array<{ id: ActionChoice; en: string; zh: string }> = [
  { id: "details", en: "View full details", zh: "查看完整详情" },
  { id: "modify", en: "Modify selected draft", zh: "修改所选方案" },
  { id: "template", en: "Save as template", zh: "保存为模板" },
  { id: "approve-source", en: "Approve source only (no execution)", zh: "仅批准来源（不执行）" },
  { id: "defer", en: "Defer; do not execute", zh: "暂缓；不执行" },
  { id: "start", en: "Start execution", zh: "开始执行" },
];
const actionLabel = (item: typeof actions[number]) => t(item.en, item.zh);
const safeAlive = (alive: () => boolean) => { try { return alive() === true; } catch { return false; } };
const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") => {
  try { ctx.ui?.notify?.(message, level); } catch { /* Optional feedback channel. */ }
};
function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return clean(raw).replace(/\s+/g, " ").trim().slice(0, 320) || t("unknown error", "未知错误");
}

// Keep each choice intact when packing rows, including its selection marker.
function choiceRows(labels: string[], selected: number, width: number): string[] {
  const rows: string[] = [];
  for (const [index, label] of labels.entries()) {
    const button = index === selected ? `[${label}]` : ` ${label} `;
    const last = rows.at(-1);
    if (last && visibleWidth(last) + 2 + visibleWidth(button) <= width) rows[rows.length - 1] += `  ${button}`;
    else rows.push(...wrapTextWithAnsi(button, width));
  }
  return rows;
}

class OverlayPage {
  offset = 0;
  maxOffset = 0;
  pageSize = 1;

  layout(height: number, width: number, title: string, content: string[], choices: string[], help: string[]) {
    const header = wrapTextWithAnsi(title, width);
    const lines = content.flatMap(line => wrapTextWithAnsi(line, width));
    // Pi clips excess rows from the bottom. Keep controls fixed and scroll any excess title with the body.
    const fixed = Math.max(0, height - choices.length - help.length - 2);
    lines.unshift(...header.splice(fixed));
    this.pageSize = Math.max(1, height - header.length - choices.length - help.length - 1);
    this.maxOffset = Math.max(0, lines.length - this.pageSize);
    this.offset = Math.min(this.offset, this.maxOffset);
    const end = Math.min(this.offset + this.pageSize, lines.length);
    return [...header, ...lines.slice(this.offset, end), `(${this.offset + 1}-${end}/${lines.length})`, ...choices, ...help];
  }
}

class PreviewComponent extends OverlayPage {
  private details = false;
  private selected = 0;
  private readonly summary: string[];
  private readonly full: string[];
  constructor(private readonly tui: TUI, prepared: PreparedWorkflow, scope: string, private readonly alive: () => boolean, private readonly done: (value: ActionChoice | undefined) => void) {
    super();
    this.summary = summaryLines(prepared, scope);
    this.full = scope.split("\n");
  }
  invalidate() {}
  handleInput(data: string) {
    if (!safeAlive(this.alive)) return this.done(undefined);
    if (matchesKey(data, "escape") || matchesKey(data, "q")) return this.done(undefined);
    if (matchesKey(data, "left") || matchesKey(data, "h")) this.selected = (this.selected + actions.length - 1) % actions.length;
    else if (matchesKey(data, "right") || matchesKey(data, "l")) this.selected = (this.selected + 1) % actions.length;
    else if (matchesKey(data, "up") || matchesKey(data, "k")) this.offset = Math.max(0, this.offset - 1);
    else if (matchesKey(data, "down") || matchesKey(data, "j")) this.offset = Math.min(this.maxOffset, this.offset + 1);
    else if (matchesKey(data, "pageUp")) this.offset = Math.max(0, this.offset - this.pageSize);
    else if (matchesKey(data, "pageDown")) this.offset = Math.min(this.maxOffset, this.offset + this.pageSize);
    else if (matchesKey(data, "enter")) {
      const selected = actions[this.selected]!;
      if (selected.id === "details") { this.details = !this.details; this.offset = 0; }
      else return this.done(selected.id);
    }
    this.tui.requestRender();
  }
  render(width: number): string[] {
    if (!safeAlive(this.alive) || width < 1) return [];
    const cols = Math.max(1, width - 1);
    const height = this.tui.terminal.rows || 24;
    const title = t("Dynamic workflow · prepared preview · not started", "Dynamic 工作流 · 准备预览 · 尚未执行");
    const header = visibleWidth(title) <= cols ? title : t("Dynamic prepared preview · not started", "Dynamic 准备预览 · 尚未执行");
    const help = wrapTextWithAnsi(t("↑↓ scroll  ←→ action  Enter select  Esc close", "↑↓ 滚动  ←→ 选择操作  Enter 选定  Esc 关闭"), cols);
    const labels = actions.map(actionLabel);
    const choices = width < 72
      ? labels.flatMap((label, i) => wrapTextWithAnsi(`${i === this.selected ? "▶ " : "  "}${label}`, cols))
      : choiceRows(labels, this.selected, cols);
    const available = Math.max(1, height - help.length - 3);
    const start = Math.max(0, Math.min(choices.length - available, choices.findIndex(line => line.includes(width < 72 ? "▶" : "["))));
    return this.layout(height, cols, header, this.details ? this.full : this.summary, choices.slice(start, start + available), help);
  }
}

class ScopeConfirmationComponent extends OverlayPage {
  private selected: 0 | 1 = 1;
  constructor(private readonly tui: TUI, private readonly title: string, private readonly prompt: string,
    private readonly alive: () => boolean, private readonly done: (approved: boolean) => void) { super(); }
  invalidate() {}
  handleInput(data: string) {
    if (!safeAlive(this.alive) || matchesKey(data, "escape") || matchesKey(data, "q")) return this.done(false);
    if (matchesKey(data, "left") || matchesKey(data, "right") || matchesKey(data, "tab")) this.selected = this.selected === 0 ? 1 : 0;
    else if (matchesKey(data, "up") || matchesKey(data, "k")) this.offset = Math.max(0, this.offset - 1);
    else if (matchesKey(data, "down") || matchesKey(data, "j")) this.offset = Math.min(this.maxOffset, this.offset + 1);
    else if (matchesKey(data, "pageUp")) this.offset = Math.max(0, this.offset - this.pageSize);
    else if (matchesKey(data, "pageDown")) this.offset = Math.min(this.maxOffset, this.offset + this.pageSize);
    else if (matchesKey(data, "enter")) return this.done(this.selected === 0 && safeAlive(this.alive));
    this.tui.requestRender();
  }
  render(width: number): string[] {
    if (!safeAlive(this.alive) || width < 1) return [];
    const cols = Math.max(1, width - 1);
    const buttons = [t("Confirm this exact scope", "确认此范围"), t("Cancel", "取消")];
    const help = t("Default is Cancel · ↑↓ scroll · ←→/Tab choose · Enter confirm · Esc cancel", "默认取消 · ↑↓ 滚动 · ←→/Tab 选择 · Enter 确认 · Esc 取消");
    const hints = visibleWidth(help) <= cols ? help : t("Default is Cancel · ↑↓ scroll\n←→/Tab choose · Enter confirm · Esc cancel", "默认取消 · ↑↓ 滚动\n←→/Tab 选择 · Enter 确认 · Esc 取消");
    return this.layout(this.tui.terminal.rows || 24, cols, this.title, this.prompt.split("\n"),
      choiceRows(buttons, this.selected, cols), wrapTextWithAnsi(hints, cols));
  }
}

let activeRelease: (() => void) | undefined;
function acquire(ctx: ExtensionContext, alive: () => boolean, replace = true) {
  if (replace) activeRelease?.();
  const ownsSlot = replace;
  const controller = new AbortController();
  let close: (() => void) | undefined;
  let widgetMounted = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    controller.abort();
    try { close?.(); } catch { /* TUI may have already closed. */ }
    close = undefined;
    if (widgetMounted) {
      try { ctx.ui.setWidget("pi-forge-dynamic-preview", undefined, { placement: "aboveEditor" }); } catch { /* Optional display. */ }
      widgetMounted = false;
    }
    if (ownsSlot && activeRelease === release) activeRelease = undefined;
  };
  if (ownsSlot) activeRelease = release;
  return {
    signal: controller.signal,
    alive: () => !released && (!ownsSlot || activeRelease === release) && safeAlive(alive),
    setClose: (fn: (() => void) | undefined) => { close = fn; },
    publish: (lines: string[]) => {
      if (released || activeRelease !== release || typeof ctx.ui.setWidget !== "function") return false;
      try { ctx.ui.setWidget("pi-forge-dynamic-preview", lines, { placement: "aboveEditor" }); widgetMounted = true; return true; }
      catch { return false; }
    },
    release,
  };
}

async function runTuiPreview(ctx: ExtensionContext, prepared: PreparedWorkflow, scope: string, state: ReturnType<typeof acquire>): Promise<ActionChoice | undefined> {
  if (!supportsCustomUi(ctx)) return undefined;
  return await ctx.ui.custom<ActionChoice | undefined>((tui, _theme, _keys, done) => {
    state.setClose(() => done(undefined));
    return new PreviewComponent(tui, prepared, scope, state.alive, done);
  }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } });
}

async function runRpcPreview(ctx: ExtensionContext, scope: string, state: ReturnType<typeof acquire>): Promise<ActionChoice | undefined> {
  const lines = scope.split("\n");
  const pageSize = 12;
  let page = 0;
  let details = false;
  const pageCount = () => Math.max(1, Math.ceil(lines.length / pageSize));
  const publish = () => {
    const current = lines.slice(page * pageSize, (page + 1) * pageSize);
    state.publish([t("Dynamic workflow · prepared preview · not started", "Dynamic 工作流 · 准备预览 · 尚未执行"), ...current,
      `(${page + 1}/${pageCount()}) ${t("Use View full details to read all pages.", "选择完整详情可逐页读完。")}`]);
  };
  const options = actions.map(actionLabel);
  const navigation = [t("Previous page", "上一页"), t("Next page", "下一页"), t("Return to actions", "返回操作")];
  while (state.alive()) {
    publish();
    const title = details
      ? t(`Full details · page ${page + 1}/${pageCount()}`, `完整详情 · 第 ${page + 1}/${pageCount()} 页`)
      : t("Dynamic workflow preview · not started", "Dynamic 工作流预览 · 尚未执行");
    const selected = await ctx.ui.select(title, details ? navigation : options, { signal: state.signal });
    if (!state.alive() || selected === undefined) return undefined;
    if (details) {
      if (selected === navigation[2]) details = false;
      else if (selected === navigation[0]) page = Math.max(0, page - 1);
      else if (selected === navigation[1]) page = Math.min(pageCount() - 1, page + 1);
      continue;
    }
    const chosen = actions[options.indexOf(selected)]?.id;
    if (chosen === "details") { details = true; page = 0; continue; }
    return chosen;
  }
  return undefined;
}

async function performAction(ctx: ExtensionContext, prepared: PreparedWorkflow, scope: string, action: ActionChoice,
  callbacks: WorkflowPreviewActions): Promise<"continue" | "return"> {
  if (!safeAlive(callbacks.alive)) return "return";
  try {
    if (action === "details") return "continue";
    if (action === "modify") {
      await callbacks.modify();
      return "return";
    }
    if (action === "template") {
      const name = await ctx.ui.input(t("Template name", "模板名称"), t("Name this reusable workflow template", "为可复用工作流模板命名"));
      if (!safeAlive(callbacks.alive) || name === undefined) return "continue";
      const normalized = name.trim();
      if (!normalized) { notify(ctx, t("Template name cannot be empty.", "模板名称不能为空。"), "warning"); return "continue"; }
      const receipt = await callbacks.saveTemplate(normalized);
      if (receipt !== "reported" && safeAlive(callbacks.alive)) notify(ctx, t("Template saved; this did not start execution.", "模板已保存；此操作没有开始执行。"));
      return "continue";
    }
    await callbacks.decide(action);
    return action === "defer" || action === "start" ? "return" : "continue";
  } catch (error) {
    if (safeAlive(callbacks.alive)) notify(ctx, t(`Could not complete this workflow action: ${errorMessage(error)}`, `无法完成此工作流操作：${errorMessage(error)}`), "error");
    return "continue";
  }
}

/** Show the Dynamic preparation without granting source or execution authority. */
export async function showWorkflowPreview(ctx: ExtensionContext, prepared: PreparedWorkflow, callbacks: WorkflowPreviewActions): Promise<void> {
  if (ctx.hasUI !== true || !ctx.ui || !safeAlive(callbacks.alive)) {
    notify(ctx, t("Interactive UI is unavailable; the prepared workflow was not changed or started.", "交互界面不可用；准备记录未修改或启动。"), "warning");
    return;
  }
  const scope = fullScopeWithPrevious(prepared, callbacks.previous);
  const state = acquire(ctx, callbacks.alive);
  try {
    while (state.alive()) {
      let action: ActionChoice | undefined;
      try {
        action = supportsCustomUi(ctx) ? await runTuiPreview(ctx, prepared, scope, state) : await runRpcPreview(ctx, scope, state);
      } catch (error) {
        if (state.alive()) notify(ctx, t(`Preview display failed; no workflow action was taken: ${errorMessage(error)}`, `预览显示失败；未执行工作流操作：${errorMessage(error)}`), "error");
        return;
      } finally { state.setClose(undefined); }
      if (!state.alive() || !action) return;
      if (await performAction(ctx, prepared, scope, action, callbacks) === "return") return;
    }
  } finally { state.release(); }
}

/** One explicit, scope-specific confirmation; cancellation is the default. */
export async function confirmWorkflowScope(ctx: ExtensionContext, title: string, prompt: string, alive: () => boolean): Promise<boolean> {
  if (ctx.hasUI !== true || !ctx.ui || !safeAlive(alive)) return false;
  if (!supportsCustomUi(ctx)) {
    try {
      const answer = await ctx.ui.confirm(title, prompt);
      return answer === true && safeAlive(alive);
    } catch (error) {
      if (safeAlive(alive)) notify(ctx, t(`Confirmation failed; no approval was recorded: ${errorMessage(error)}`, `确认失败；未记录批准：${errorMessage(error)}`), "error");
      return false;
    }
  }
  const state = acquire(ctx, alive, false);
  try {
    const answer = await ctx.ui.custom<boolean>((tui, _theme, _keys, done) => {
      state.setClose(() => done(false));
      return new ScopeConfirmationComponent(tui, title, prompt, state.alive, done);
    }, { overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%" } });
    return answer === true && state.alive();
  } catch (error) {
    if (state.alive()) notify(ctx, t(`Confirmation failed; no approval was recorded: ${errorMessage(error)}`, `确认失败；未记录批准：${errorMessage(error)}`), "error");
    return false;
  } finally { state.release(); }
}

