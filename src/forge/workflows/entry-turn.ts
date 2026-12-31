import { guidance } from "./work-context.js";
import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { t } from "../../i18n.js";
import { workflowChatAllowed } from "../../settings.js";
import { isProvablyReadOnlyCall, toolProvenance } from "../permission-gate.js";
import type { EntryKind, CommandKind } from "./entry-syntax.js";

type Origin = { session: string; cwd: string; epoch: number };
type EditTarget = { objectId: string; targetId: string };
type Submission = Origin & { kind: CommandKind; previousRef?: string; target?: EditTarget; phase: "sent" | "input" | "claimed" };
type Turn = Origin & {
  submission?: Submission;
  signal?: AbortSignal;
  started: boolean;
  user: boolean;
  answering: boolean;
  ended: boolean;
  refs: Set<string>;
  attempts: number;
  latest?: string;
};

function instruction({ kind, previousRef, target }: Submission, legacy: boolean) {
  if (kind !== "dynamic") {
    const tool = legacy ? `${kind}_write` : `workflow_create (kind=${kind}, title, goal)`;
    const draft = kind === "crew" || kind === "swarm" ? `Draft a ${kind} collaboration scheme only. Include known assignments and how to adjust after feedback.` : "Draft only.";
    const budget = kind === "goal" ? " Require an explicit positive integer maxTurns; if missing, ask for it instead of guessing or saving." : "";
    return `${draft} Save with ${tool}; discover it with tool_search if deferred.${budget} Never overwrite, switch mode, approve, dispatch or start supervision. Report the saved path only on success; explain any gaps.`;
  }
  const prepare = `Use dynamic_prepare without predecessor for ${previousRef ? "a replacement draft of the selected version" : "a new draft"}. Consult the dynamic-workflow Skill if available.`;
  const binding = target ? ` Keep the selected version's exact identifiers: ${JSON.stringify(target)}.` : "";
  return `${prepare}${binding} Discover deferred tools with tool_search if available. Do not enable missing capabilities. Prepare only; do not dispatch or start work. Report missing information or unavailable tools.`;
}

export function createEntryTurns(pi: ExtensionAPI, ui: {
  preview(ctx: ExtensionContext, ref: string, previousRef?: string): Promise<void>;
  busy(): boolean;
  valid?(ctx: ExtensionContext, ref: string): boolean;
  planMode?(ctx: ExtensionContext): boolean;
}) {
  // Pi's sendUserMessage returns void (including on asynchronous preflight failure).
  // Scope the ticket to the actual prompt chain, never to a pending session slot.
  const delivery = new AsyncLocalStorage<Submission>();
  // Each real Pi tool execution gets its own context. Don't attach a late result
  // to a later chat merely because both ran in the same session.
  const preparing = new WeakMap<ExtensionContext, { turn: Turn; sequence: number }>();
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
    const ticket = delivery.getStore();
    if (event.source === "extension" && ticket?.phase === "sent" && (ticket.kind === "plan" || ticket.kind === "goal") &&
        (!same(ctx, ticket) || event.streamingBehavior || !idle(ctx))) {
      ctx.ui.notify(t("Draft cancelled; retry in the original idle session.", "已取消起草，请在原会话空闲时重试。"), "warning");
      return { action: "handled" };
    }
    if (event.streamingBehavior || !ctx.isIdle()) return;
    generation++;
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
      if (ticket.kind === "crew" || ticket.kind === "swarm") pi.appendEntry?.("forge-cooperation-draft", { method: ticket.kind, text: event.prompt, session: ticket.session });
      const legacy = (ticket.kind === "plan" || ticket.kind === "goal") &&
        (ui.planMode?.(ctx) || !pi.getActiveTools().includes("workflow_create") && pi.getActiveTools().includes(`${ticket.kind}_write`));
      const draftTool = ticket.kind === "dynamic" ? undefined : legacy ? `${ticket.kind}_write` : "workflow_create";
      event.systemPromptOptions.sections.forge_workflow_entry = instruction(ticket, legacy) + (ticket.kind === "goal" ? "" : " " + guidance(pi, ctx, ticket.kind, draftTool));
    } else if (!ordinary || !same(ctx, ordinary)) return;
    turn = { ...origin(ctx), submission: ticket, started: false, user: false, answering: false, ended: false, refs: new Set(), attempts: 0 };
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
  // A draft is not permission to execute work, even when the request asks for it.
  // Use the existing read-only classification; Pi and Forge still apply their own gates.
  pi.on?.("tool_call", (event, ctx) => {
    const ticket = delivery.getStore();
    if (!ticket || ticket.kind === "dynamic") return;
    if (!same(ctx, ticket) || ctx.signal?.aborted) return { block: true, reason: "Draft session changed or cancelled" };
    if (current(ctx)?.submission !== ticket) return;
    if ((event.toolName === "workflow_create" && event.input.kind === ticket.kind && !ui.planMode?.(ctx)) ||
        ((ticket.kind === "plan" || ticket.kind === "goal") && event.toolName === `${ticket.kind}_write`) ||
        event.toolName === "tool_search" || isProvablyReadOnlyCall(event, toolProvenance(pi, event.toolName))) return;
    return { block: true, reason: `/${ticket.kind} is draft only; save a new ${ticket.kind} document only.` };
  });
  pi.on?.("agent_end", ({ messages }, ctx) => {
    const active = current(ctx);
    // Pi retries with agent.continue(): a new signal but no new user message or
    // before_agent_start. Keep only the original draft ticket until settlement.
    // An independent user/steer or wake still clears it in message_start.
    const last = messages.at(-1);
    if (active?.submission && active.submission.kind !== "dynamic" &&
        last?.role === "assistant" && last.stopReason === "error") {
      active.started = false;
      active.signal = undefined;
      return;
    }
    if (!active || messages.some(m => m.role === "assistant" && (m.stopReason === "error" || m.stopReason === "aborted"))) {
      turn = undefined;
      return;
    }
    // Pi validates arguments before executing an extension. Ordered tool results
    // also contain those rejected calls; they must not revive an older success.
    for (let i = messages.length - 1; i >= 0; i--) {
      const result = messages[i];
      if (result.role !== "toolResult" || result.toolName !== "dynamic_prepare") continue;
      if (result.isError) active.latest = undefined;
      break;
    }
    active.ended = true;
  });
  pi.on?.("agent_settled", ({ aborted }, ctx) => {
    const done = turn;
    if (!done || !same(ctx, done) || done.submission !== delivery.getStore()) return;
    turn = undefined;
    if (!done.ended || aborted || done.signal?.aborted || (!done.attempts && done.submission?.kind !== "dynamic")) return;
    const version = generation;
    const recover = () => ctx.ui.notify(t("Review pending proposals with /dynamic.", "请用 /dynamic 查看待启动方案。"), "info");
    // Let Pi release settlement and dispatch deferred work before opening a modal.
    setImmediate(async () => {
      if (version !== generation || !same(ctx, done) || !ctx.hasUI) return;
      const refs = [...done.refs].filter(ref => !ui.valid || ui.valid(ctx, ref));
      if (!refs.length) {
        ctx.ui.notify(t("No Dynamic proposal prepared. Check the reply and retry /dynamic <request>.", "未准备出 Dynamic 方案。请查看回复后重试 /dynamic <需求>。"), "warning");
        return;
      }
      if (!done.latest || !refs.includes(done.latest)) {
        ctx.ui.notify(t("Latest Dynamic attempt did not produce a current proposal. Find earlier versions in /dynamic.",
          "最近一次 Dynamic 准备未得到有效方案；可在 /dynamic 找回较早版本。"), "warning");
        return;
      }
      if (refs.length !== 1) {
        ctx.ui.notify(t("Multiple Dynamic proposals prepared. Choose one in /dynamic.", "已准备多个 Dynamic 方案，请在 /dynamic 选择。"), "info");
        return;
      }
      if (promptOpen || ui.busy() || !idle(ctx)) return recover();
      try {
        if (ctx.mode === "tui" && ctx.ui.getEditorText?.()) return recover();
        await ui.preview(ctx, done.latest, done.submission?.previousRef);
      }
      catch { if (version === generation && same(ctx, done)) recover(); }
    });
  });

  return {
    async submit(ctx: ExtensionContext, kind: CommandKind, text: string, previousRef?: string, selected?: EditTarget) {
      if (!text.trim()) throw new Error(`/${kind} ${t("<request>", "<需求>")}`);
      if (!ctx.model) throw new Error(t("Select a model and retry.", "请先选择模型再重试。"));
      if (!idle(ctx) || ui.busy() || promptOpen) throw new Error(t("Wait for the session to be idle and retry.", "请等待当前会话空闲后重试。"));
      const target = kind === "dynamic" && previousRef && selected
        ? { objectId: selected.objectId, targetId: selected.targetId } : undefined;
      const ticket: Submission = { ...origin(ctx), kind, previousRef, target, phase: "sent" };
      const label = previousRef ? `dynamic edit ${previousRef}` : kind;
      await delivery.run(ticket, () => pi.sendUserMessage(`[${label}]\n${text}`));
    },
    draftKind(ctx: ExtensionContext) {
      const kind = current(ctx)?.submission?.kind;
      return kind === "plan" || kind === "goal" ? kind : undefined;
    },
    requireCreation(ctx: ExtensionContext, kind: EntryKind, operation?: "template") {
      const active = current(ctx);
      if (active?.submission?.kind !== kind && !workflowChatAllowed(kind)) {
        throw new Error(t(`Start this workflow with /${kind} <request>.`, `请用 /${kind} <需求> 发起此工作流。`));
      }
      if (kind === "dynamic" && operation !== "template" && active && (!active.submission || active.submission.kind === "dynamic")) {
        // Until this particular attempt returns a live ref, even a parse failure
        // must suppress an older success. Completion order is not request order.
        active.latest = undefined;
        preparing.set(ctx, { turn: active, sequence: ++active.attempts });
      }
    },
    revisionStarted(ctx: ExtensionContext) {
      const active = current(ctx);
      // A revision cannot produce a launch ref. Supersede even an in-flight
      // draft, but don't turn a revision-only chat into a creation request.
      if (!active?.attempts) return;
      active.attempts++;
      active.latest = undefined;
    },
    currentPreviousRef(ctx: ExtensionContext) {
      const request = current(ctx)?.submission;
      return request?.kind === "dynamic" ? request.previousRef : undefined;
    },
    prepared(ctx: ExtensionContext, ref: string) {
      const active = current(ctx);
      const attempt = preparing.get(ctx);
      if (!ref || !active || attempt?.turn !== active) return;
      active.refs.add(ref);
      if (attempt.sequence === active.attempts) active.latest = ref;
    },
  };
}
