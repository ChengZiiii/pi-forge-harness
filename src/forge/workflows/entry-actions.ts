import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { t } from "../../i18n.js";
import { showWorkflowPreview } from "../../ui/workflow-preview.js";
import { showWorkflowProject } from "../../ui/workflow-project.js";
import { showWorkflowStatus } from "../../ui/workflow-status.js";
import { resolvePermission } from "../permission-mode.js";
import type { Preview } from "./dynamic/program.js";
import type { SourceDraft } from "./dynamic/typed-adapter.js";
import type { EntryKind } from "./entry-syntax.js";
import type { registerWorkflows, WorkflowState } from "./index.js";
import type { PreparedWorkflow } from "./launch-control.js";
import { WorkflowLaunchService } from "./launch-service.js";
import { ordinaryReceipts } from "./work-context.js";

// Pi's print UI drops notifications. Keep JSON and RPC protocol streams untouched.
export function workflowDiagnostic(ctx: ExtensionContext, text: string, level: "info" | "warning" | "error") {
  if (ctx.mode === "print") process.stderr.write(text + "\n");
  else ctx.ui?.notify(text, level);
}

export function topLevelKind(state: WorkflowState) {
  return state.composite?.record.proposal.adapterId?.startsWith("dynamic.") ? "dynamic" : state.mode;
}

type Workflows = ReturnType<typeof registerWorkflows>;
type Alive = () => boolean;
type Control = "pause-dispatch" | "resume-dispatch" | "cancel";
type Decision = "approve-source" | "start" | "defer";
type Draft = { preview: Preview; sourceDraft?: SourceDraft; previousRef?: string };
const editHint = () => t("Submit /dynamic edit <changes> in chat, then choose the version to revise.", "在聊天框提交 /dynamic edit <修改需求>，再选择要修改的版本。");

export function workflowEntryActions(workflows: Workflows, actions: {
  main: (ctx: ExtensionContext) => void;
  decide: (ctx: ExtensionContext, action: Decision, ref: string, alive: Alive) => Promise<void>;
  control: (ctx: ExtensionContext, action: Control, object: string, alive: Alive) => Promise<void>;
  runLimit?: (ctx: ExtensionContext, root: string, alive: Alive) => Promise<void>;
  planProgress?: (ctx: ExtensionContext, object: string, alive: Alive) => Promise<void>;
  workers?: () => import("../../types.js").AgentRecord[];
  workerSeatHeld?: (id: string, kind: "crew" | "swarm") => boolean;
  stopWorker?: (ctx: ExtensionContext, id: string) => Promise<boolean>;
}) {
  // Only the original validated interpreter input can be saved as a template.
  // Proposal text is a display projection, not a reversible program encoding.
  const drafts = new Map<string, Draft>();
  let active: symbol | undefined;
  let generation = 0;
  const reset = () => { generation++; active = undefined; drafts.clear(); };
  const scope = (ctx: ExtensionContext) => {
    const sid = ctx.sessionManager.getSessionId(), project = ctx.cwd, epoch = generation;
    return () => generation === epoch && ctx.sessionManager.getSessionId() === sid && project === ctx.cwd;
  };
  async function panel(ctx: ExtensionContext, render: (alive: Alive) => Promise<void>, caller?: Alive) {
    if (active) throw new Error(t("Close the current workflow panel first.", "请先关闭当前工作流面板。"));
    const ticket = active = Symbol(), current = scope(ctx);
    const alive = () => ticket === active && current() && (!caller || caller());
    try {
      if (alive()) await render(alive);
    } finally { if (ticket === active) active = undefined; }
  }
  function currentDraft(ctx: ExtensionContext, ref: string, kind: EntryKind = "dynamic") {
    actions.main(ctx);
    const sid = ctx.sessionManager.getSessionId(), service = workflows.getLaunchService();
    const record = service?.getPrepared(ref);
    const actual = record?.proposal.adapterId?.startsWith("dynamic.") ? "dynamic" : record?.proposal.mode;
    if (!record || record.sessionId !== sid || actual !== kind ||
        service?.preparedFor(sid, record.objectId)?.ref !== ref ||
        (service instanceof WorkflowLaunchService && !service.inspectorPreparations(sid).some(p => p.ref === ref))) {
      throw new Error(t("Preparation changed. Return to the original session or prepare again.", "方案已变化，请回到原会话或重新准备。"));
    }
    return record;
  }
  function editable(ctx: ExtensionContext, ref: string) {
    const p = currentDraft(ctx, ref);
    if (workflows.snapshot(p.sessionId).some(s => s.object === p.objectId && s.executionAuthorization)) {
      throw new Error(t("Already started. Use /dynamic revise for a running workflow.", "该对象已启动。运行中工作流请使用 /dynamic revise。"));
    }
    return p;
  }
  async function preview(ctx: ExtensionContext, ref: string, alive: Alive, previousRef = drafts.get(ref)?.previousRef) {
    if (!alive()) return;
    const p = currentDraft(ctx, ref);
    const old = previousRef && workflows.getLaunchService()?.getPrepared(previousRef);
    const previous = old && old.sessionId === p.sessionId && old.objectId === p.objectId && old.targetId === p.targetId ? old : undefined;
    await showWorkflowPreview(ctx, p, {
      alive, previous,
      async decide(action) {
        if (!alive()) return;
        currentDraft(ctx, ref);
        await actions.decide(ctx, action, ref, alive);
      },
      async saveTemplate(name) {
        if (!alive()) return;
        currentDraft(ctx, ref);
        const draft = drafts.get(ref);
        if (!draft || workflows.getMode(p.sessionId).mode !== "normal") throw new Error(t("Prepare again in normal mode before saving.", "请在普通模式下重新准备后保存。"));
        if (resolvePermission({ sessionId: p.sessionId, project: ctx.cwd, projectTrusted: true }).mode === "readOnly") {
          throw new Error(t("Project is read-only; template not saved.", "项目只读，未保存模板。"));
        }
        const saved = workflows.dynamicStore(p.sessionId).save(name, draft.preview, undefined, draft.sourceDraft);
        const lines = saved.files.map(file => `${file.path} · ${file.error ?? t("saved", "已保存")}`);
        ctx.ui.notify([`${t("Template library saved", "模板库已保存")} · ${saved.revision}`, ...lines].join("\n"),
          saved.files.some(file => file.error) ? "warning" : "info");
        return "reported" as const;
      },
      async modify() {
        if (!alive()) return;
        editable(ctx, ref);
        ctx.ui.notify(editHint(), "info");
      },
    });
  }
  async function showStatus(ctx: ExtensionContext, kind: EntryKind | "plan" | "goal", caller?: Alive) {
    if (!ctx.hasUI) { workflowDiagnostic(ctx, `/${kind} list · /${kind} help`, "info"); return; }
    await panel(ctx, async alive => {
      actions.main(ctx);
      await showWorkflowStatus(ctx, kind, workflows, {
        alive,
        workers: () => ordinaryReceipts(ctx, actions.workers?.()),
        workerSeatHeld: actions.workerSeatHeld,
        stopWorker: actions.stopWorker ? id => actions.stopWorker!(ctx, id) : undefined,
        async preview(ref) {
          if (!alive()) return;
          if (kind === "plan" || kind === "goal") return;
          if (kind === "dynamic") return preview(ctx, ref, alive);
          const p = currentDraft(ctx, ref, kind);
          const clean = (value: string) => value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ");
          const lines = [`${kind} · ${p.objectId} · ${p.digest.slice(0, 10)}`, clean(p.proposal.objective),
            ...p.proposal.tasks.map(task => `${task.id} · ${clean(task.agent)} · ${clean(task.description)} · ${task.dependencies.join(", ") || "—"}`),
            `/workflow start ${p.ref}`];
          await ctx.ui.select(lines.join("\n"), [t("Back", "返回")]);
        },
        async project() {
          if (!alive()) return;
          actions.main(ctx);
          await showWorkflowProject(ctx, kind, workflows, alive);
        },
        async planProgress(object) {
          if (alive()) await actions.planProgress?.(ctx, object, alive);
        },
        async runLimit(root) {
          if (alive()) await actions.runLimit?.(ctx, root, alive);
        },
        async control(action, object) {
          if (!alive()) return;
          actions.main(ctx);
          const state = workflows.getState(ctx.sessionManager.getSessionId(), object);
          if (topLevelKind(state) !== kind) throw new Error(t("Workflow type changed; reopen status.", "工作流类型已变化，请重新打开状态页。"));
          await actions.control(ctx, action, object, alive);
        },
      });
    }, caller);
  }
  async function selectEdit(ctx: ExtensionContext, text: string) {
    if (!text.trim() || !ctx.hasUI) throw new Error(editHint());
    let target: PreparedWorkflow | undefined;
    await panel(ctx, async alive => {
      actions.main(ctx);
      const sid = ctx.sessionManager.getSessionId(), service = workflows.getLaunchService();
      const records = service instanceof WorkflowLaunchService ? service.inspectorPreparations(sid) : [];
      const running = new Set(workflows.snapshot(sid).filter(s => s.executionAuthorization).map(s => s.object));
      const options = records.filter(p => p.proposal.adapterId?.startsWith("dynamic.") && !running.has(p.objectId));
      if (!options.length) throw new Error(t("No pending Dynamic proposal. Check /dynamic in the original session.", "没有可修改的待启动方案，请回原会话查看 /dynamic。"));
      const labels = options.map((p, i) => {
        const title = String(JSON.parse(p.proposal.objective).objective).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ");
        return `${i + 1}. ${p.digest.slice(0, 10)} · ${p.objectId} · ${title}`;
      });
      const selected = await ctx.ui.select(t("Choose the version to revise", "选择要修改的方案版本"), labels);
      const match = selected && options[labels.indexOf(selected)];
      if (match && alive()) target = editable(ctx, match.ref);
    });
    return target;
  }
  return { showStatus, busy: () => !!active, reset, scope, editable, selectEdit,
    remember(p: PreparedWorkflow, draft: Draft, replaced?: string) {
      if (replaced) drafts.delete(replaced);
      drafts.set(p.ref, draft);
    },
    showPreview: (ctx: ExtensionContext, ref: string, previous?: string) => panel(ctx, alive => preview(ctx, ref, alive, previous)),
  };
}
