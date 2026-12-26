import type { AutocompleteItem } from "@earendil-works/pi-tui";

export type EntryKind = "crew" | "swarm" | "dynamic";

export type WorkflowEntryParseResult =
  | { kind: "status" }
  | { kind: "legacy" }
  | { kind: "draft"; text: string }
  | { kind: "error"; message: string };

type Action = { action: string; description: string };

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
const ACTIONS: Record<EntryKind, readonly Action[]> = {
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

function actionsFor(kind: EntryKind): readonly Action[] {
  return ACTIONS[kind];
}

function usage(kind: EntryKind): string {
  return `Use /${kind} <request> or /${kind} new <request> to draft; /${kind} with no arguments shows status. /${kind} <需求> 或 /${kind} new <需求> 用于起草；/${kind} 无参数查看状态。`;
}

export function parseWorkflowEntry(kind: EntryKind, args: string): WorkflowEntryParseResult {
  const input = args.replace(/^\s+/, "");
  if (!input.trim()) return { kind: "status" };

  const separator = input.search(/\s/);
  const first = separator < 0 ? input : input.slice(0, separator);
  if (first === "new") {
    if (separator < 0) return { kind: "error", message: usage(kind) };
    // Remove only the first separator character; later whitespace and lines
    // belong to the user's original request text.
    const text = input.slice(separator + 1);
    if (!text.trim()) return { kind: "error", message: usage(kind) };
    return { kind: "draft", text };
  }

  if (actionsFor(kind).some(item => item.action === first && first !== "new")) return { kind: "legacy" };
  if (input.startsWith("{") || input.startsWith("[")) {
    return {
      kind: "error",
      message: `${usage(kind)}\nStructured JSON is only accepted by the explicit legacy action that requests it; it will not be sent as a draft. 结构化 JSON 只用于明确要求它的旧命令，不会作为起草需求提交。`,
    };
  }
  return { kind: "draft", text: input };
}

export function workflowArgumentCompletions(kind: EntryKind, prefix: string): AutocompleteItem[] | null {
  const leading = prefix.match(/^\s*/)?.[0].length ?? 0;
  const query = prefix.slice(leading);
  // Once an argument separator follows a word, the editor is in the user's
  // body (including `new <body>`), so never suggest over that text.
  if (/\s/.test(query)) return null;
  const items = actionsFor(kind)
    .filter(item => item.action.startsWith(query))
    .map(item => ({
      value: `${item.action} `,
      label: item.action,
      description: `${item.description} / ${ACTION_ZH[item.action] ?? item.description}`,
    }));
  return items.length ? items : null;
}

export function workflowEntryHelp(kind: EntryKind): string {
  const lines = [
    `${kind} workflow entry / ${kind} 工作流入口`,
    `  /${kind}                         show this type's current status / 查看此类型当前状态`,
    `  /${kind} <request>              draft from your request / 根据需求起草`,
    `  /${kind} new <request>          same as the shorthand / 与简写相同`,
    "Drafting does not approve or start execution; legacy commands and their argument errors stay on the explicit command path. / 起草不代表批准或启动；旧命令及其参数错误仍走显式命令路径。",
    "Slash commands receive text arguments only. Independent image attachments may not reach the command; provide a host-readable image file path in the request, or use ordinary image chat where supported. No attachment or image understanding is implied. / 斜杠命令只接收文本参数。独立图片附件可能不会传到命令；请在需求中提供宿主可读取的图片文件路径，或在宿主支持时使用普通图文对话。不保证附件透传或图片已被理解。",
  ];
  if (kind === "dynamic") {
    lines.splice(4, 0,
      "  /dynamic edit <request>        describe a revision, then choose the target version / /dynamic edit <修改需求> 描述修改需求后选择目标版本",
      "Edit uses its normal version-selection flow; do not hand-copy a preparation reference. / 修改已有方案时按原流程选择版本，无需手抄准备引用。",
    );
  }
  return lines.join("\n");
}
