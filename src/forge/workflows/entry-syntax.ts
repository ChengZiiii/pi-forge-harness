import type { AutocompleteItem } from "@earendil-works/pi-tui";

export type EntryKind = "crew" | "swarm" | "dynamic";

export type WorkflowEntryParseResult =
  | { kind: "status" }
  | { kind: "legacy" }
  | { kind: "draft"; text: string }
  | { kind: "error"; message: string };

export type DraftKind = "plan" | "goal";
export type CommandKind = EntryKind | DraftKind;
type Action = { action: string; description: string; zh?: string };

const draftActions: Action[] = [
  { action: "draft", description: "Draft literally, even if the request starts with an action", zh: "按原文起草，允许以动作名开头" },
  { action: "help", description: "Show command help" },
  { action: "list", description: "List session objects" },
  ...["show", "status", "check"].map(action => ({ action, description: "Inspect one object", zh: "查看对象详情" })),
  { action: "write", description: "Save draft: <object> <JSON>", zh: "保存草稿：<对象> <JSON>" },
  { action: "approve", description: "Approve the specified version", zh: "批准指定版本" },
  { action: "pause", description: "Pause" }, { action: "resume", description: "Resume" },
  { action: "discard", description: "Discard", zh: "丢弃指定对象或目标" },
];

const ACTION_ZH: Record<string, string> = {
  new: "按需求起草",
  help: "显示命令帮助",
  list: "列出工作流对象",
  show: "查看工作流详情",
  status: "查看运行状态",
  check: "检查工作流状态",
  update: "查看 Swarm 进度",
  begin: "使用显式方案流程",
  close: "关闭已完成运行",
  pause: "暂停指定运行",
  resume: "恢复指定运行",
  stop: "停止指定运行",
  accept: "验收已报告任务",
  rework: "授权有界任务返工",
  prepare: "准备结构化方案",
  eval: "执行只读试运行",
  template: "管理工作流模板",
  revise: "修订 Dynamic 草稿",
  continue: "继续已审阅修订",
  resize: "调整已授权运行并发",
  fill: "填写待处理请求",
  answer: "回答待处理请求",
  preview: "预览已准备方案",
  "approve-source": "仅批准来源",
  start: "按既有决定流程启动",
  defer: "暂缓已准备工作流",
  "attach-goal": "附加 Goal 监督",
  "resume-goal": "恢复 Goal 监督",
  preconfirm: "预确认一次启动决定",
  revoke: "撤销预确认",
  history: "查看运行历史",
  cancel: "取消 Dynamic 运行",
  "pause-dispatch": "暂停 Dynamic 派发",
  "resume-dispatch": "恢复 Dynamic 派发",
  "pause-supervision": "暂停 Dynamic 监督",
  "resume-supervision": "恢复 Dynamic 监督",
  switch: "切换执行模式",
  edit: "描述修改需求后选择方案版本",
};

// This is the single source for both action recognition and native completions.
// Keep it aligned with the existing explicit command handlers.
const ACTIONS: Record<CommandKind, readonly Action[]> = {
  plan: [
    { action: "progress", description: "Edit Plan progress", zh: "编辑计划进度" },
    ...draftActions,
    { action: "entry", description: "Show session mode and bindings", zh: "显示模式和绑定" },
    { action: "new", description: "Enter Plan Mode for a new object [object]", zh: "确认进入新对象的规划模式 [对象]" },
    { action: "enter", description: "Enter Plan Mode", zh: "进入规划模式" },
    { action: "edit", description: "Enter Plan Mode to edit a draft", zh: "进入规划模式编辑草稿" },
    { action: "exit", description: "Exit Plan Mode", zh: "退出规划模式" },
    ...["approve-run", "approve_run"].map(action => ({ action, description: "Approve and authorize execution", zh: "批准并授权执行" })),
    { action: "run", description: "Authorize approved plan execution", zh: "授权执行已批准计划" },
    { action: "stop", description: "Stop execution" },
    { action: "reopen", description: "Reopen as unauthorized", zh: "重开为未授权版本" },
    { action: "handoff", description: "Report for another session", zh: "生成交接报告" },
    { action: "tick", description: "Mark task complete", zh: "标记任务完成" },
    { action: "close", description: "Check acceptance evidence", zh: "核验验收证据" },
  ],
  goal: [
    ...draftActions,
    { action: "new", description: "Draft a Goal" },
    { action: "revise", description: "Revise Goal: <object> {plans,reason,version}" },
    { action: "dashboard", description: "Show Goal dashboard", zh: "查看目标面板" },
    { action: "attach", description: "Attach supervision: <object> <turns> [minutes]", zh: "挂载监督：<对象> <轮数> [分钟]" },
    { action: "detach", description: "Detach supervision", zh: "解除监督" },
    { action: "complete", description: "Run completion checks", zh: "执行完成检查" },
  ],
  crew: [
    { action: "new", description: "Draft a Crew workflow" },
    { action: "help", description: "Show command help" },
    { action: "list", description: "List workflow objects" },
    { action: "show", description: "Inspect one workflow" },
    { action: "status", description: "Inspect workflow status" },
    { action: "check", description: "Inspect workflow status" },
    { action: "begin", description: "Use the explicit Crew proposal flow" },
    { action: "close", description: "Close a completed Crew execution" },
    { action: "pause", description: "Pause the specified Crew run" },
    { action: "resume", description: "Resume the specified Crew run" },
    { action: "stop", description: "Stop the specified Crew run" },
    { action: "accept", description: "Review a reported Crew task" },
    { action: "rework", description: "Authorize bounded Crew task rework" },
  ],
  swarm: [
    { action: "new", description: "Draft a Swarm workflow" },
    { action: "help", description: "Show command help" },
    { action: "list", description: "List workflow objects" },
    { action: "show", description: "Inspect one workflow" },
    { action: "status", description: "Inspect workflow status" },
    { action: "check", description: "Inspect workflow status" },
    { action: "update", description: "Inspect Swarm progress" },
    { action: "begin", description: "Use the explicit Swarm proposal flow" },
    { action: "close", description: "Close a completed Swarm execution" },
    { action: "pause", description: "Pause the specified Swarm run" },
    { action: "resume", description: "Resume the specified Swarm run" },
    { action: "stop", description: "Stop the specified Swarm run" },
    { action: "accept", description: "Review a reported Swarm task" },
    { action: "rework", description: "Authorize bounded Swarm task rework" },
  ],
  dynamic: [
    { action: "new", description: "Draft a Dynamic workflow" },
    { action: "help", description: "Show command help" },
    { action: "prepare", description: "Prepare a structured proposal" },
    { action: "eval", description: "Run a read-only trial" },
    { action: "template", description: "Manage workflow templates" },
    { action: "revise", description: "Revise a Dynamic draft" },
    { action: "continue", description: "Continue a reviewed revision" },
    { action: "resize", description: "Resize an authorized run" },
    { action: "fill", description: "Fill a pending request" },
    { action: "answer", description: "Answer a pending request" },
    { action: "list", description: "List Dynamic runs" },
    { action: "status", description: "Inspect Dynamic status" },
    { action: "preview", description: "Preview a prepared proposal" },
    { action: "approve-source", description: "Approve a source only" },
    { action: "start", description: "Start via the existing decision flow" },
    { action: "defer", description: "Defer a prepared workflow" },
    { action: "attach-goal", description: "Attach Goal supervision" },
    { action: "resume-goal", description: "Resume Goal supervision" },
    { action: "preconfirm", description: "Preconfirm one start decision" },
    { action: "revoke", description: "Revoke preconfirmation" },
    { action: "history", description: "Inspect Dynamic history" },
    { action: "cancel", description: "Cancel a Dynamic run" },
    { action: "pause-dispatch", description: "Pause Dynamic dispatch" },
    { action: "resume-dispatch", description: "Resume Dynamic dispatch" },
    { action: "pause-supervision", description: "Pause Dynamic supervision" },
    { action: "resume-supervision", description: "Resume Dynamic supervision" },
    { action: "switch", description: "Switch execution mode" },
    { action: "edit", description: "Describe a revision, then choose its version" },
  ],
};

// Recognition and non-empty prefixes always use the complete action table.
const shortcuts = new Set(["new", "draft", "help", "list", "show", "edit", "exit", "progress", "approve", "approve-run", "run",
  "pause", "resume", "stop", "close", "complete", "start", "cancel", "pause-dispatch", "resume-dispatch", "pause-supervision", "resume-supervision"]);

function actionsFor(kind: CommandKind): readonly Action[] {
  return ACTIONS[kind];
}

function usage(kind: CommandKind): string {
  if (kind === "plan" || kind === "goal") return `/${kind} <request> | /${kind} draft <需求>${kind === "goal" ? " | /goal new <需求>" : ""} · /${kind} help`;
  return `Use /${kind} <request> or /${kind} new <request> to draft; /${kind} with no arguments shows status. /${kind} <需求> 或 /${kind} new <需求> 用于起草；/${kind} 无参数查看状态。`;
}

export function parseWorkflowEntry(kind: CommandKind, args: string): WorkflowEntryParseResult {
  const input = args.replace(/^\s+/, "");
  if (!input.trim()) return { kind: "status" };

  const separator = input.search(/\s/);
  const first = separator < 0 ? input : input.slice(0, separator);
  if ((first === "new" && kind !== "plan") || (first === "draft" && (kind === "plan" || kind === "goal"))) {
    if (separator < 0) return { kind: "error", message: usage(kind) };
    // Remove only the first separator character; later whitespace and lines
    // belong to the user's original request text.
    const text = input.slice(separator + 1);
    if (!text.trim()) return { kind: "error", message: usage(kind) };
    return { kind: "draft", text };
  }

  if (actionsFor(kind).some(item => item.action === first)) return { kind: "legacy" };
  if (input.startsWith("{") || input.startsWith("[")) {
    return {
      kind: "error",
      message: `${usage(kind)}\nStructured JSON is only accepted by the explicit legacy action that requests it; it will not be sent as a draft. 结构化 JSON 只用于明确要求它的旧命令，不会作为起草需求提交。`,
    };
  }
  // Pi already consumed the command separator. Trim only for action detection.
  return { kind: "draft", text: kind === "plan" || kind === "goal" ? args : input };
}

export function workflowArgumentCompletions(kind: CommandKind, prefix: string): AutocompleteItem[] | null {
  const leading = prefix.match(/^\s*/)?.[0].length ?? 0;
  const query = prefix.slice(leading);
  // Once an argument separator follows a word, the editor is in the user's
  // body (including `new <body>`), so never suggest over that text.
  if (/\s/.test(query)) return null;
  const items = actionsFor(kind)
    .filter(item => query ? item.action.startsWith(query) : shortcuts.has(item.action))
    .map(item => ({
      value: `${item.action} `,
      label: item.action,
      description: kind === "goal" && ["pause", "resume"].includes(item.action)
        ? `${item.description} supervision [object] / ${item.action === "pause" ? "暂停" : "恢复"}监督 [对象]`
        : `${item.description} / ${item.zh ?? ACTION_ZH[item.action] ?? item.description}`,
    }));
  return items.length ? items : null;
}

export function workflowEntryHelp(kind: CommandKind): string {
  const lines = [
    `${kind} workflow entry / ${kind} 工作流入口`,
    `  /${kind}                         show this type's current status / 查看此类型当前状态`,
    `  /${kind} <request>              draft from your request / 根据需求起草`,
    `  /${kind} new <request>          same as the shorthand / 与简写相同`,
    "Drafting does not approve or start execution; legacy commands and their argument errors stay on the explicit command path. / 起草不代表批准或启动；旧命令及其参数错误仍走显式命令路径。",
    "Slash commands receive text arguments only. Independent image attachments may not reach the command; provide a host-readable image file path in the request, or use ordinary image chat where supported. No attachment or image understanding is implied. / 斜杠命令只接收文本参数。独立图片附件可能不会传到命令；请在需求中提供宿主可读取的图片文件路径，或在宿主支持时使用普通图文对话。不保证附件透传或图片已被理解。",
  ];
  if (kind === "plan" || kind === "goal") {
    lines.splice(3, 1, usage(kind),
      `/${kind} draft <request> — escape an action name / 需求以动作名开头时使用 draft`,
      "Draft only: no mode change, authorization, dispatch or supervision. Only a successful write saves a draft. / 仅起草，不切模式、不授权、不派工、不启用监督；写入成功才保存。",
      kind === "plan" ? "/plan new [object] — confirm Plan Mode / 确认进入规划模式" : "Specify a positive turn limit / 请提供正整数轮次上限",
      ...actionsFor(kind).map(item => `/${kind} ${item.action} — ${item.description} / ${item.zh ?? ACTION_ZH[item.action] ?? item.description}`));
  }
  if (kind === "dynamic") {
    lines.splice(4, 0,
      "  /dynamic edit <request>        describe a revision, then choose the target version / /dynamic edit <修改需求> 描述修改需求后选择目标版本",
      "Edit uses its normal version-selection flow; do not hand-copy a preparation reference. / 修改已有方案时按原流程选择版本，无需手抄准备引用。",
    );
  }
  lines.push(
    '/workflow files query {"kind":"plan","status":"all"} — find originals by path and digest; no session transfer / 按路径和摘要找回原件，不接管会话',
    "Pause supervision stops Goal follow-ups; pause dispatch holds new work. Cancellation is not proof of termination. Archive only selected closed Plans. / 暂停监督只停 Goal 续跑；停派只拦新工。取消请求不证明已停机；仅归档选定的已结算 Plan。",
  );
  if (kind === "plan") lines.push("plan_write: suggest undecided changes; for an agreed withdrawal stop affected work first, then patch by task ID with a reason. / 待定改约先记建议；确定撤项先停相关工作，再按任务 ID 和理由修订。");
  if (kind === "goal") lines.push("goal_write plans[].stop: checked = tasks ticked, accepted = verified closure. Extra checks still apply. / checked 按勾选停止监督，accepted 要求验收结算；额外检查仍须通过。");
  if (kind === "crew") lines.push("Adaptive Crew: use run_update after the wave settles. Withdrawal is not acceptance. / 可调整的 Crew：本波结清后按反馈安排下一波，撤项不算验收。");
  if (kind === "swarm") lines.push("Adaptive Swarm: use run_update to revise unissued tasks; retain active attempts. / 可调整的 Swarm：按反馈调整未派任务，保留在途尝试。");
  if (kind === "dynamic") lines.push("/dynamic template list <keyword> → prepare with template:{name,scope,revision}, values and current bindings. / 按关键词找模板，选定名称、范围和版本，重新绑定后预览。");
  return lines.join("\n");
}
