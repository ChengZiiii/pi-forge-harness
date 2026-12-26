import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { t } from "../../i18n.js";
import { workflowChatAllowed } from "../../settings.js";
import type { EntryKind } from "./entry-syntax.js";

type Origin = { session: string; cwd: string; epoch: number };
type EditTarget = { objectId: string; targetId: string };
type Submission = Origin & { kind: EntryKind; previousRef?: string; target?: EditTarget; phase: "sent" | "input" | "claimed" };
type Turn = Origin & {
  submission?: Submission;
  signal?: AbortSignal;
  started: boolean;
  user: boolean;
  answering: boolean;
  ended: boolean;
  refs: Set<string>;
};

function instruction({ kind, previousRef, target }: Submission) {
  const prepare = kind === "dynamic"
    ? `Use dynamic_prepare without predecessor for ${previousRef ? "a replacement draft of the selected version" : "a new draft"}. Consult the dynamic-workflow Skill if available.`
    : `Use ${kind}_begin with a ${kind === "crew" ? "wave-based" : "dependency-ready"} task graph and the existing proposal confirmation.`;
  const binding = target ? ` Keep the selected version's exact identifiers: ${JSON.stringify(target)}.` : "";
  return `${prepare}${binding} Discover deferred tools with tool_search if available. Do not enable missing capabilities. Prepare only; do not dispatch or start work. Report missing information or unavailable tools.`;
}

export function createEntryTurns(pi: ExtensionAPI, ui: {
  preview(ctx: ExtensionContext, ref: string, previousRef?: string): Promise<void>;
  busy(): boolean;
}) {
  // Pi's sendUserMessage returns void (including on asynchronous preflight failure).
  // Scope the ticket to the actual prompt chain, never to a pending session slot.
  const delivery = new AsyncLocalStorage<Submission>();
  // Each real Pi tool execution gets its own context. Don't attach a late result
  // to a later chat merely because both ran in the same session.
  const preparing = new WeakMap<ExtensionContext, Turn>();
  let epoch = 0, generation = 0, promptOpen = false;
  let chat: Origin | undefined;
  let turn: Turn | undefined;
  const origin = (ctx: ExtensionContext): Origin => ({ session: ctx.sessionManager.getSessionId(), cwd: ctx.cwd, epoch });
  const same = (ctx: ExtensionContext, owner: Origin) => owner.epoch === epoch && owner.cwd === ctx.cwd && owner.session === ctx.sessionManager.getSessionId();
  const reset = () => { epoch++; generation++; chat = turn = undefined; promptOpen = false; };
  const idle = (ctx: ExtensionContext) => ctx.isIdle() && !ctx.hasPendingMessages() && !ctx.signal?.aborted;
  function current(ctx: ExtensionContext) {
    if (!turn?.user || turn.ended || !same(ctx, turn) || !turn.signal || turn.signal.aborted || turn.signal !== ctx.signal ||
        turn.submission !== delivery.getStore()) return;
    return turn;
  }

  pi.on?.("session_start", reset);
  pi.on?.("session_shutdown", reset);
  pi.on?.("session_before_switch", reset);
  pi.on?.("session_tree", reset);
  pi.on?.("ui_prompt_start", () => { promptOpen = true; });
  pi.on?.("ui_prompt_end", () => { promptOpen = false; });
  pi.on?.("input", (event, ctx) => {
    if (event.streamingBehavior || !ctx.isIdle()) return;
    generation++;
    const ticket = delivery.getStore();
    if (event.source === "extension" && ticket?.phase === "sent" && same(ctx, ticket)) ticket.phase = "input";
    // This flag only suppresses UI for implicit extension prompts. It never grants creation.
    chat = event.source === "interactive" || event.source === "rpc" ? origin(ctx) : undefined;
  });
  pi.on?.("before_agent_start", (event, ctx) => {
    generation++;
    const ordinary = chat;
    chat = turn = undefined;
    if (event.messageType !== "user") return;
    const ticket = delivery.getStore();
    if (ticket) {
      if (ticket.phase !== "input" || !same(ctx, ticket)) return;
      ticket.phase = "claimed";
      event.systemPromptOptions.sections.forge_workflow_entry = instruction(ticket);
    } else if (!ordinary || !same(ctx, ordinary)) return;
    turn = { ...origin(ctx), submission: ticket, started: false, user: false, answering: false, ended: false, refs: new Set() };
  });
  pi.on?.("agent_start", (_event, ctx) => {
    // Pi can start another loop without before_agent_start (retry / Goal / wake).
    if (!turn || turn.started || !same(ctx, turn) || turn.submission !== delivery.getStore()) { turn = undefined; return; }
    turn.started = true;
    turn.signal = ctx.signal;
  });
  pi.on?.("message_start", ({ message }, ctx) => {
    if (!turn?.started || turn.ended || !same(ctx, turn)) return;
    // Pi can append context-only custom messages to the initial user prompt.
    // A later steer/follow-up must not inherit the initial creation permission.
    if (message.role === "assistant") turn.answering = true;
    if (message.role === "user" && !turn.user) turn.user = true;
    else if (message.role === "user" || (message.role === "custom" &&
        (turn.answering || message.customType === "forge-wake" || message.customType === "forge-workflow-gap"))) turn = undefined;
  });
  pi.on?.("agent_end", ({ messages }, ctx) => {
    const active = current(ctx);
    if (!active || messages.some(m => m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted"))) {
      turn = undefined;
      return;
    }
    active.ended = true;
  });
  pi.on?.("agent_settled", ({ aborted }, ctx) => {
    const done = turn;
    if (!done || !same(ctx, done) || done.submission !== delivery.getStore()) return;
    turn = undefined;
    if (!done.ended || aborted || done.signal?.aborted || (!done.refs.size && done.submission?.kind !== "dynamic")) return;
    const version = generation;
    const recover = () => ctx.ui.notify(t("Review pending proposals with /dynamic.", "请用 /dynamic 查看待启动方案。"), "info");
    // Let Pi release settlement and dispatch deferred work before opening a modal.
    setImmediate(async () => {
      if (version !== generation || !same(ctx, done) || !ctx.hasUI) return;
      if (!done.refs.size) {
        ctx.ui.notify(t("No Dynamic proposal prepared. Check the reply and retry /dynamic <request>.", "未准备出 Dynamic 方案。请查看回复后重试 /dynamic <需求>。"), "warning");
        return;
      }
      if (done.refs.size !== 1 || promptOpen || ui.busy() || !idle(ctx)) return recover();
      try { await ui.preview(ctx, [...done.refs][0], done.submission?.previousRef); }
      catch { if (version === generation && same(ctx, done)) recover(); }
    });
  });

  return {
    async submit(ctx: ExtensionContext, kind: EntryKind, text: string, previousRef?: string, selected?: EditTarget) {
      if (!text.trim()) throw new Error(`/${kind} ${t("<request>", "<需求>")}`);
      if (!ctx.model) throw new Error(t("Select a model and retry.", "请先选择模型再重试。"));
      if (!idle(ctx) || ui.busy() || promptOpen) throw new Error(t("Wait for the session to be idle and retry.", "请等待当前会话空闲后重试。"));
      const target = kind === "dynamic" && previousRef && selected
        ? { objectId: selected.objectId, targetId: selected.targetId } : undefined;
      const ticket: Submission = { ...origin(ctx), kind, previousRef, target, phase: "sent" };
      const label = previousRef ? `dynamic edit ${previousRef}` : kind;
      await delivery.run(ticket, () => pi.sendUserMessage(`[${label}]\n${text}`));
    },
    requireCreation(ctx: ExtensionContext, kind: EntryKind) {
      const active = current(ctx);
      if (active?.submission?.kind !== kind && !workflowChatAllowed(kind)) {
        throw new Error(t(`Start this workflow with /${kind} <request>.`, `请用 /${kind} <需求> 发起此工作流。`));
      }
      if (kind === "dynamic" && active) preparing.set(ctx, active);
    },
    currentPreviousRef(ctx: ExtensionContext) {
      const request = current(ctx)?.submission;
      return request?.kind === "dynamic" ? request.previousRef : undefined;
    },
    prepared(ctx: ExtensionContext, ref: string) {
      const active = current(ctx);
      if (ref && active && preparing.get(ctx) === active && (!active.submission || active.submission.kind === "dynamic")) active.refs.add(ref);
    },
  };
}
