import { activePreferences } from "./forge/preference-binding.js";
/**
 * output-handler.ts — Entry point for the /agents command.
 *
 * The first screen is a single standard `ctx.ui.select` with a plain-text
 * three-line summary and six stable options, shared by native TUI and RPC
 * clients (e.g. FrostPi). Category pages reuse existing focused modules under
 * src/ui/ and degrade explicitly when a host cannot render custom components.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AgentManager } from "./agent-manager.js";
import { randomUUID } from "node:crypto";
import type { CoordinatorMessaging } from "./messaging/service.js";
import {
  isSchedulingBlocked,
  isShowAgentTopWidget,
  setShowAgentTopWidget,
} from "./agent-registry.js";
import { t } from "./i18n.js";
import { resolveRoleEnvironment } from "./forge/pool/role-target.js";
import { reloadRoleRegistry } from "./forge/pool/role-receipt.js";
import { buildAgentTreeJson, buildAgentTreeMermaid, buildAgentTreeText } from "./agent-tree.js";
import type { SubagentScheduler } from "./schedule.js";
import type { SettingsGetters, SettingsSetters } from "./settings.js";
import { type SwarmCoordinator, uiCreateOrJoinSwarm } from "./swarm-join.js";
import type { AgentRecord } from "./types.js";
import { showWorkflowInspector } from "./ui/workflow-inspector.js";
import { showAgentDashboard } from "./ui/agent-dashboard.js";
import { showAgentPermissions } from "./ui/agent-detail.js";
import { showAllAgentsList, showRunningAgents } from "./ui/agent-list-views.js";
import type { AgentActivity } from "./ui/agent-ui-types.js";
import { viewAgentConversation } from "./ui/agent-viewer.js";
import { showCreateWizard } from "./ui/agent-wizards.js";
import { showHealth } from "./ui/health-view.js";
import { showSchedulesMenu } from "./ui/schedule-menu.js";
import { notifyApplied, showSettings } from "./ui/settings-menu.js";
import {
  buildOverviewSelect,
  type AgentsOverviewSnapshot,
  type AgentsOverviewSource,
  type OverviewActionId,
} from "./agents-overview.js";
import { renderWorkflowPanel } from "./forge/workflows/commands.js";
import { showBackgroundCommandsMenu } from "./forge/shell/background-ui.js";
import { renderGoalDashboard } from "./forge/workflows/goal-dashboard.js";
import type { WorkflowState } from "./forge/workflows/index.js";
import {
  isNonInteractiveHost,
  notifyNativeTuiOnly,
  supportsCustomUi,
} from "./ui/host-capability.js";

/** Dependencies injected into the agents menu so callers don't pass 11 positional args. */
export interface AgentsMenuDeps {
  pi: ExtensionAPI;
  manager: AgentManager;
  scheduler: SubagentScheduler;
  agentActivity: Map<string, AgentActivity>;
  /**
   * Optional swarm coordinator — present when the swarm peer is wired in
   * (default for `index.ts`). The health check uses it to surface swarm
   * counts + delivery totals; the rest of the menu ignores it. Absent
   * (e.g. in unit tests that build a minimal `AgentsMenuDeps`) the
   * health report marks the swarm section as "not configured".
   */
  swarmJoin?: SwarmCoordinator | null;
  /**
   * Read-side accessors for the settings that the /agents menu can change
   * (default max turns, grace turns, join mode, scheduling).
   */
  settingsGetters: SettingsGetters;
  /** Write-side counterpart of `settingsGetters`. */
  settingsSetters: SettingsSetters;
  /** UI-layer refresh after Agent top widget toggle (keeps registry free of UI hooks). */
  onAgentTopWidgetToggle?: () => void;
  /** Session-scoped coordinator messaging service for dashboard steering. */
  messaging?: CoordinatorMessaging;
  /** Narrow read-only snapshot provider injected by extension-main. */
  overview?: AgentsOverviewSource;
}

function sessionIdOf(ctx: ExtensionCommandContext): string | undefined {
  try {
    return ctx.sessionManager?.getSessionId?.();
  } catch {
    return undefined;
  }
}

function fallbackSnapshot(ctx: ExtensionCommandContext, deps: AgentsMenuDeps): AgentsOverviewSnapshot {
  let agents: AgentsOverviewSnapshot["agents"];
  try {
    agents = { ok: true, value: deps.manager.listAgents() };
  } catch (error) {
    agents = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  let schedulingEnabled: AgentsOverviewSnapshot["schedulingEnabled"];
  try {
    schedulingEnabled = { ok: true, value: deps.settingsGetters.isSchedulingEnabled() };
  } catch (error) {
    schedulingEnabled = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  let schedule: AgentsOverviewSnapshot["schedule"];
  try {
    const active = deps.scheduler.isActive();
    schedule = {
      ok: true,
      value: {
        active,
        jobs: active ? deps.scheduler.list() : [],
        load: deps.scheduler.getStoreLoadStatus?.() ?? { readable: false, reason: "schedule store status unavailable" },
      },
    };
  } catch (error) {
    schedule = { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  return {
    sessionId: sessionIdOf(ctx),
    projectName: ctx.cwd,
    agents,
    workflows: { ok: false, reason: "workflow overview source unavailable" },
    schedule,
    schedulingEnabled,
    circuit: { ok: false, reason: "circuit overview source unavailable" },
  };
}

function readOverviewSnapshot(ctx: ExtensionCommandContext, deps: AgentsMenuDeps): AgentsOverviewSnapshot {
  if (deps.overview) {
    try {
      return deps.overview.read(ctx);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        sessionId: sessionIdOf(ctx),
        projectName: ctx.cwd,
        agents: { ok: false, reason },
        workflows: { ok: false, reason },
        schedule: { ok: false, reason },
        schedulingEnabled: { ok: false, reason },
        circuit: { ok: false, reason },
      };
    }
  }
  return fallbackSnapshot(ctx, deps);
}

/** True while the snapshot's session and source-owned fence still match the live host. */
function overviewStillCurrent(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  snapshot: AgentsOverviewSnapshot,
): boolean {
  if ((snapshot.sessionId ?? undefined) !== (sessionIdOf(ctx) ?? undefined)) return false;
  if (snapshot.fence !== undefined && deps.overview?.isCurrent) {
    try {
      return deps.overview.isCurrent(ctx, snapshot) === true;
    } catch {
      return false;
    }
  }
  return true;
}

/** Full workflow detail read; only called after an explicit workflow selection. */
function readWorkflowDetailStates(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  snapshot: AgentsOverviewSnapshot,
): { ok: true; value: readonly WorkflowState[] } | { ok: false; reason?: string } {
  if (!overviewStillCurrent(ctx, deps, snapshot)) return { ok: false, reason: "session or runtime changed" };
  try {
    const result = deps.overview?.readWorkflowStates
      ? deps.overview.readWorkflowStates(ctx, snapshot)
      : snapshot.workflows;
    if (!result.ok) return { ok: false, reason: result.reason ?? "workflow states unavailable" };
    if (!Array.isArray(result.value)) return { ok: false, reason: "workflow states malformed" };
    return { ok: true, value: result.value };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

async function showReadOnlyText(
  ctx: ExtensionCommandContext,
  title: string,
  text: string,
): Promise<void> {
  if (typeof ctx.ui.editor === "function") {
    await ctx.ui.editor(title, text);
    return;
  }
  ctx.ui.notify(`${title}\n${text}`, "info");
}

let activeAgentsMenus = 0;

/** True while a `/agents` menu or one of its pages owns the foreground UI. */
export function isAgentsMenuBusy(): boolean {
  return activeAgentsMenus > 0;
}

type MenuEntry = { id: string; label: string };

/** Validate unique non-empty labels and resolve only exact current-request values. */
function buildMenuMap(entries: readonly MenuEntry[]): { labels: string[]; byLabel: Map<string, string> } {
  const labels: string[] = [];
  const byLabel = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.label || /[\r\n]/.test(entry.label) || byLabel.has(entry.label)) return { labels: [], byLabel: new Map() };
    labels.push(entry.label);
    byLabel.set(entry.label, entry.id);
  }
  return { labels, byLabel };
}

async function chooseCategory(
  ctx: ExtensionCommandContext,
  title: string,
  entries: readonly MenuEntry[],
): Promise<string | undefined> {
  const { labels, byLabel } = buildMenuMap(entries);
  if (labels.length === 0) return undefined;
  const choice = await ctx.ui.select(title, labels);
  if (choice === undefined || choice === null) return undefined;
  return byLabel.get(choice);
}

function agentLabel(record: AgentRecord): string {
  return `${record.type} (${record.description}) · ${record.status} · #${record.id}`;
}

function uniqueRecordRows(records: readonly AgentRecord[]): Array<{ id: string; label: string }> {
  const seen = new Map<string, number>();
  return records.map(record => {
    const base = agentLabel(record);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return { id: record.id, label: count === 0 ? base : `${base} (${count + 1})` };
  });
}

async function refreshRoleRegistryForPath(ctx: ExtensionCommandContext): Promise<void> {
  try {
    const reload = await reloadRoleRegistry(resolveRoleEnvironment(ctx));
    if (reload.status === "failed") {
      ctx.ui.notify(t(`Role registry reload failed: ${reload.error ?? "unknown error"}`, `角色注册表重载失败：${reload.error ?? "未知错误"}`), "warning");
    }
  } catch (error) {
    ctx.ui.notify(t(`Role registry reload failed: ${error instanceof Error ? error.message : String(error)}`, `角色注册表重载失败：${error instanceof Error ? error.message : String(error)}`), "warning");
  }
}

/** Shared steering flow used by the dashboard and the runs menu. */
async function steerRecord(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  record: AgentRecord,
  message: string,
): Promise<void> {
  const trimmed = message.trim();
  if (!trimmed) return;
  const id = record.id;
  const serviceHarness = typeof (deps.manager as any).setMessaging === "function";
  if (serviceHarness) {
    if (!deps.messaging) {
      ctx.ui.notify(t("Steer failed: coordinator messaging unavailable.", "干预失败：协调器消息服务不可用。"), "error");
    } else {
      const receipt = await deps.messaging.legacySteer(id, trimmed, randomUUID(), ctx);
      if (receipt.status === "accepted") {
        deps.pi.events.emit("subagents:steered", { id, messageId: receipt.messageId, direction: receipt.direction, phase: receipt.phase, seq: receipt.seq });
        if (receipt.phase === "pending" || receipt.phase === "queued" || !record.session) {
          ctx.ui.notify(t(`Steering message queued for ${id}. Will be delivered when session is ready.`, `干预消息已为 ${id} 排队，会话就绪后送达。`), "info");
        } else {
          ctx.ui.notify(t(`Steering message sent to ${id}.`, `干预消息已发送给 ${id}。`), "info");
        }
      } else if (receipt.status === "unknown") {
        ctx.ui.notify(t(`Steer outcome unknown: ${receipt.reason ?? "host did not confirm submission"}`, `干预结果未知：${receipt.reason ?? "宿主未确认提交"}`), "warning");
      } else {
        ctx.ui.notify(t(`Steer failed: ${receipt.reason ?? "message was not accepted"}`, `干预失败：${receipt.reason ?? "消息未被接受"}`), "error");
      }
    }
  } else if (!record.session) {
    if (!record.pendingSteers) record.pendingSteers = [];
    record.pendingSteers.push(trimmed);
    ctx.ui.notify(t(`Steering message queued for ${id}. Will be delivered when session is ready.`, `干预消息已为 ${id} 排队，会话就绪后送达。`), "info");
  } else {
    try {
      const { steerAgent } = await import("./agent-runner.js");
      await steerAgent(record.session, trimmed);
      ctx.ui.notify(t(`Steering message sent to ${id}.`, `干预消息已发送给 ${id}。`), "info");
    } catch (e) {
      ctx.ui.notify(t(`Steer failed: ${e instanceof Error ? e.message : String(e)}`, `干预失败：${e instanceof Error ? e.message : String(e)}`), "error");
    }
  }
}

async function runSteerMenu(ctx: ExtensionCommandContext, deps: AgentsMenuDeps): Promise<void> {
  const running = deps.manager.listAgents().filter(record => record.status === "running");
  if (running.length === 0) {
    ctx.ui.notify(t("No running agents to steer.", "没有可干预的运行中代理。"), "info");
    return;
  }
  const rows = uniqueRecordRows(running);
  const labels = rows.map(row => row.label);
  const choice = await ctx.ui.select(t("Select a running agent to steer", "选择要干预的运行中代理"), labels);
  if (!choice) return;
  const row = rows.find(entry => entry.label === choice);
  if (!row) return;
  const fresh = deps.manager.getRecord(row.id);
  if (!fresh) {
    ctx.ui.notify(t("Selected agent no longer exists.", "所选代理已不存在。"), "warning");
    return;
  }
  if (fresh.status !== "running") {
    ctx.ui.notify(t(`Cannot steer — agent is ${fresh.status}.`, `无法干预 — 代理状态为 ${fresh.status}。`), "warning");
    return;
  }
  const message = await ctx.ui.editor(
    t("Steering message (injected into agent conversation)", "干预消息（注入代理对话）"),
    "Continue working on X, but also do Y first. Be careful with Z.",
  );
  if (!message?.trim()) return;
  await steerRecord(ctx, deps, fresh, message);
}

async function runAbortMenu(ctx: ExtensionCommandContext, deps: AgentsMenuDeps): Promise<void> {
  const active = deps.manager.listAgents().filter(record => record.status === "running" || record.status === "queued");
  if (active.length === 0) {
    ctx.ui.notify(t("No running or queued agents to stop.", "没有可停止的运行中或排队代理。"), "info");
    return;
  }
  const rows = uniqueRecordRows(active);
  const labels = rows.map(row => row.label);
  const choice = await ctx.ui.select(t("Select an agent to stop (running or queued)", "选择要停止的代理（运行中或排队）"), labels);
  if (!choice) return;
  const row = rows.find(entry => entry.label === choice);
  if (!row) return;
  const fresh = deps.manager.getRecord(row.id);
  if (!fresh) {
    ctx.ui.notify(t("Selected agent no longer exists.", "所选代理已不存在。"), "warning");
    return;
  }
  if (fresh.status !== "running" && fresh.status !== "queued") {
    ctx.ui.notify(t(`Cannot stop — agent is ${fresh.status}.`, `无法停止 — 代理状态为 ${fresh.status}。`), "warning");
    return;
  }
  const ok = deps.manager.abort(fresh.id);
  ctx.ui.notify(ok ? t(`Stop requested for ${fresh.id}.`, `已请求停止 ${fresh.id}。`) : t(`Unable to stop ${fresh.id}.`, `无法停止 ${fresh.id}。`), ok ? "info" : "warning");
}

async function runPermissionsMenu(ctx: ExtensionCommandContext, deps: AgentsMenuDeps): Promise<void> {
  if (!supportsCustomUi(ctx)) {
    notifyNativeTuiOnly(ctx, t("Permissions and scope page", "权限与范围页面"));
    return;
  }
  const records = deps.manager.listAgents();
  if (records.length === 0) {
    ctx.ui.notify(t("No agents.", "没有代理。"), "info");
    return;
  }
  const rows = uniqueRecordRows(records);
  const choice = await ctx.ui.select(t("Select an agent to view permissions", "选择要查看权限的代理"), rows.map(row => row.label));
  if (!choice) return;
  const row = rows.find(entry => entry.label === choice);
  if (!row) return;
  const fresh = deps.manager.getRecord(row.id);
  if (!fresh) {
    ctx.ui.notify(t("Selected agent no longer exists.", "所选代理已不存在。"), "warning");
    return;
  }
  await showAgentPermissions(ctx, fresh);
}

async function runSwarmMenu(ctx: ExtensionCommandContext, deps: AgentsMenuDeps): Promise<void> {
  const records = deps.manager.listAgents();
  const rows = uniqueRecordRows(records);
  const defaultIds = records.filter(record => record.status === "running" || record.status === "queued").map(record => record.id).join(",");
  const idPrompt = t("Agent IDs (comma-separated)", "代理 ID（逗号分隔）");
  const raw = await ctx.ui.input(
    rows.length ? `${idPrompt}\n${rows.map(row => row.label).join("\n")}` : idPrompt,
    defaultIds,
  );
  if (raw === undefined) return;
  const ids = raw.split(/[,\s]+/).map(id => id.trim()).filter(Boolean);
  if (ids.length === 0) {
    ctx.ui.notify(t("No agent ids selected; no swarm created.", "未选择代理 ID；未创建蜂群。"), "info");
    return;
  }
  const missing = ids.filter(id => !deps.manager.getRecord(id));
  if (missing.length) {
    ctx.ui.notify(t(`Unknown agent id(s): ${missing.join(", ")}; no swarm created.`, `未知代理 ID：${missing.join(", ")}；未创建蜂群。`), "warning");
    return;
  }
  const swarmId = uiCreateOrJoinSwarm(ids, "Swarm");
  ctx.ui.notify(swarmId ? t(`Swarm created: ${swarmId} — ${ids.length} agents joined.`, `蜂群已创建：${swarmId} — 已加入 ${ids.length} 个代理。`) : t("Swarm coordinator unavailable.", "蜂群协调器不可用。"), swarmId ? "info" : "warning");
}

async function runTreeMenu(ctx: ExtensionCommandContext, deps: AgentsMenuDeps): Promise<void> {
  const formats: Array<{ label: string; format: "text" | "mermaid" | "json" }> = [
    { label: t("Formatted Text Tree", "格式化文本树"), format: "text" },
    { label: t("Mermaid Diagram Graph", "Mermaid 图表"), format: "mermaid" },
    { label: t("Raw JSON Tree", "原始 JSON 树"), format: "json" },
  ];
  const labels = formats.map(entry => entry.label);
  const choice = await ctx.ui.select(t("Execution Tree Format", "执行树格式"), labels);
  if (!choice) return;
  const selected = formats.find(entry => entry.label === choice);
  if (!selected) return;
  const records = deps.manager.listAgents();
  if (records.length === 0) {
    ctx.ui.notify(t("No agents.", "没有代理。"), "info");
    return;
  }
  const treeData = buildExecutionTree(records, selected.format);
  await ctx.ui.editor(t(`Execution Tree (${selected.format})`, `执行树（${selected.format}）`), treeData);
}

async function runRunsCategory(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  baseline: AgentsOverviewSnapshot,
  alive: () => boolean = () => true,
): Promise<"back" | "exit"> {
  for (;;) {
    if (!alive()) return "exit";
    const entries: MenuEntry[] = [
      { id: "list", label: t("Running & queued list", "运行中与排队列表") },
      { id: "dashboard", label: t("Dashboard", "仪表盘") },
      { id: "tree", label: t("Execution tree", "执行树") },
      { id: "permissions", label: t("Permissions & scope", "权限与范围") },
      { id: "swarm", label: t("Swarm actions", "蜂群操作") },
      { id: "steer", label: t("Steer running agents", "干预运行中代理") },
      { id: "abort", label: t("Stop agents", "停止代理") },
      { id: "background", label: t("Background commands", "后台命令") },
      { id: "inspect", label: t("Workflow inspector", "工作流检视") },
      { id: "back", label: t("Back", "返回") },
    ];
    const action = await chooseCategory(
      ctx,
      t("Runs\nView agents, execution tree, permissions, and steer or stop", "运行管理\n查看代理、执行树、权限并干预或停止"),
      entries,
    );
    if (!alive()) return "exit";
    if (!action || action === "back") return "back";
    if (action === "list") {
      await showRunningAgents(ctx, deps.manager, deps.agentActivity);
    } else if (action === "inspect") {
      await showWorkflowInspector(ctx, baseline.readInspector, alive);
    } else if (action === "dashboard") {
      if (!supportsCustomUi(ctx)) {
        notifyNativeTuiOnly(ctx, t("Dashboard", "仪表盘"));
        continue;
      }
      await launchAgentDashboard(ctx, deps, alive);
    } else if (action === "tree") {
      await runTreeMenu(ctx, deps);
    } else if (action === "permissions") {
      await runPermissionsMenu(ctx, deps);
    } else if (action === "swarm") {
      await runSwarmMenu(ctx, deps);
    } else if (action === "steer") {
      await runSteerMenu(ctx, deps);
    } else if (action === "abort") {
      await runAbortMenu(ctx, deps);
    } else if (action === "background") {
      await showBackgroundCommandsMenu(ctx, deps.manager);
    }
    if (!alive()) return "exit";
  }
}

async function runRolesCategory(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  alive: () => boolean = () => true,
): Promise<"back" | "exit"> {
  if (!alive()) return "exit";
  await refreshRoleRegistryForPath(ctx);
  if (!alive()) return "exit";
  for (;;) {
    if (!alive()) return "exit";
    const entries: MenuEntry[] = [
      { id: "pool", label: t("Role Pool (view, edit, create)", "角色池（查看、编辑、新建）") },
      { id: "create", label: t("Generate agent system…", "生成代理系统（AI）") },
      { id: "back", label: t("Back", "返回") },
    ];
    const action = await chooseCategory(
      ctx,
      t("Roles\nRole Pool and generated agent systems", "角色\n角色池与生成代理系统"),
      entries,
    );
    if (!alive()) return "exit";
    if (!action || action === "back") return "back";
    if (action === "pool") {
      await showAllAgentsList(ctx, ctx.modelRegistry);
    } else if (action === "create") {
      await showCreateWizard(ctx, deps.pi, deps.manager, deps.scheduler);
      // Native TUI create wizard owns its flow; RPC falls back to this selectable menu.
      if (supportsCustomUi(ctx)) return "exit";
    }
    if (!alive()) return "exit";
  }
}

function workflowGuidanceText(): string {
  return t(
    [
      "Opening a status page shows the current session without changing mode, approvals, dispatch, budget or acceptance.",
      "Bare commands and /agents open the same status pages. To draft a request starting with an action name, use draft.",
      "Select an existing item for available actions. Drafting a Plan or Goal does not switch mode, approve or start supervision.",
      "  /plan <request> | /plan draft <request> | /plan new [object] → Plan Mode | /plan entry | /plan list | /plan help",
      "  /crew                         status; /crew <request> prepare; /crew begin|pause|resume|stop|accept|rework|close control",
      "  /goal <request> | /goal draft <request> | /goal new <request> | /goal list | /goal dashboard | /goal help | /goal attach|detach ...",
      "  /swarm                        status; /swarm <request> prepare; /swarm begin|pause|resume|stop|accept|rework|close control",
      "  /dynamic                      status; /dynamic <request> prepare; /dynamic preview|start|defer|... control",
    ].join("\n"),
    [
      "工作流总览和裸命令只查看当前会话状态，不改变模式、审批、派发、预算或验收；命令后附需求才准备草稿。",
      "选择已有对象查看可用操作，或使用命令。Plan 和 Goal 需求仅起草，不切换模式、不批准、不启动监督。",
      "  /plan <需求> | /plan draft <需求> | /plan new [对象] → 规划模式 | /plan entry | /plan list | /plan help",
      "  /crew                         查看状态；/crew <需求> 起草；/crew begin|pause|resume|stop|accept|rework|close 控制",
      "  /goal <需求> | /goal draft <需求> | /goal new <需求> | /goal list | /goal dashboard | /goal help | /goal attach|detach 等",
      "  /swarm                        查看状态；/swarm <需求> 起草；/swarm begin|pause|resume|stop|accept|rework|close 控制",
      "  /dynamic                      查看状态；/dynamic <需求> 起草；/dynamic preview|start|defer 等控制",
    ].join("\n"),
  );
}

async function showWorkflowObjects(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  kind: "plan" | "crew" | "goal" | "swarm",
  baseline: AgentsOverviewSnapshot,
  alive: () => boolean,
): Promise<void> {
  if (!alive()) return;
  if (baseline.showWorkflowStatus) {
    await baseline.showWorkflowStatus(ctx, kind, alive);
    return;
  }
  const detail = readWorkflowDetailStates(ctx, deps, baseline);
  if (!alive()) return;
  if (!detail.ok) {
    ctx.ui.notify(t(`Workflow state unavailable: ${detail.reason ?? "unknown error"}`, `工作流状态不可用：${detail.reason ?? "未知错误"}`), "warning");
    return;
  }
  const all = detail.value;
  const states = all.filter(state => {
    if (kind === "goal") return Boolean(state.goal);
    if (state.composite?.record.proposal.adapterId?.startsWith("dynamic.") && kind !== "plan") return false;
    if (kind === "crew") return state.mode === "crew";
    if (kind === "swarm") return state.mode === "swarm";
    return Boolean(state.plan);
  });
  if (states.length === 0) {
    const nextEn = kind === "plan"
      ? "Use /plan <request> to draft or /plan new [object] for Plan Mode."
      : kind === "goal"
        ? "Use /goal <request> to draft or /goal dashboard to inspect."
        : `Use /${kind} list or /${kind} begin <object> ... to create one.`;
    const nextZh = kind === "plan"
      ? "用 /plan <需求> 起草，或用 /plan new [对象] 进入规划模式。"
      : kind === "goal"
        ? "用 /goal <需求> 起草，或用 /goal dashboard 查看。"
        : `可用 /${kind} list 或 /${kind} begin <object> ... 创建。`;
    ctx.ui.notify(t(`No ${kind} objects in this session. ${nextEn}`, `当前会话没有 ${kind} 对象。${nextZh}`), "info");
    return;
  }
  const rows = states.map(state => {
    const status = state.stopped ? "stopped" : state.paused ? "paused" : state.goal?.completed ? "completed" : "active";
    return { object: state.object, label: `${state.object} · ${state.mode} · ${status} · #${state.object}` };
  });
  let selectedObject = rows[0].object;
  if (rows.length > 1) {
    const labels = rows.map(row => row.label);
    const unique = new Set(labels);
    if (unique.size !== labels.length || labels.some(label => !label || /[\r\n]/.test(label))) {
      ctx.ui.notify(t("Workflow object list cannot be displayed safely; use the original workflow commands.", "工作流对象列表无法安全显示，请使用原工作流命令查看。"), "warning");
      return;
    }
    const choice = await ctx.ui.select(t(`Select ${kind} object (read-only)`, `选择 ${kind} 对象（只读）`), labels);
    if (!alive()) return;
    if (!choice) return;
    const row = rows.find(entry => entry.label === choice);
    if (!row) return;
    selectedObject = row.object;
    // Re-read after the explicit selection so the rendered state matches the
    // chosen object's live state and identity.
    const fresh = readWorkflowDetailStates(ctx, deps, baseline);
    if (!alive()) return;
    if (!fresh.ok) {
      ctx.ui.notify(t(`Workflow state unavailable: ${fresh.reason ?? "unknown error"}`, `工作流状态不可用：${fresh.reason ?? "未知错误"}`), "warning");
      return;
    }
    const match = fresh.value.find(state => state.object === selectedObject);
    if (!match) {
      ctx.ui.notify(t(`Workflow object ${selectedObject} no longer exists; refresh and try again.`, `工作流对象 ${selectedObject} 已不存在，请重新查看。`), "warning");
      return;
    }
    const text = kind === "goal" ? renderGoalDashboard([match]) : renderWorkflowPanel(match);
    await showReadOnlyText(ctx, t(`${kind} — ${match.object} (read-only)`, `${kind} — ${match.object}（只读）`), text);
    return;
  }
  const selected = states.find(state => state.object === selectedObject);
  if (!selected) return;
  const text = kind === "goal" ? renderGoalDashboard([selected]) : renderWorkflowPanel(selected);
  await showReadOnlyText(ctx, t(`${kind} — ${selected.object} (read-only)`, `${kind} — ${selected.object}（只读）`), text);
}

async function runWorkflowsCategory(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  baseline: AgentsOverviewSnapshot,
  alive: () => boolean = () => true,
): Promise<"back" | "exit"> {
  for (;;) {
    if (!alive()) return "exit";
    const entries: MenuEntry[] = [
      { id: "plan", label: t("Plan status", "Plan 状态") },
      { id: "crew", label: t("Crew status", "Crew 状态") },
      { id: "goal", label: t("Goal status", "Goal 状态") },
      { id: "swarm", label: t("Swarm status", "Swarm 状态") },
      { id: "dynamic", label: t("Dynamic status", "Dynamic 状态") },
      { id: "help", label: t("Original command usage", "原命令用法") },
      { id: "back", label: t("Back", "返回") },
    ];
    const action = await chooseCategory(
      ctx,
      t("Workflows\nView session status; select an existing item for available actions", "工作流\n查看本会话状态；选择已有对象查看可用操作"),
      entries,
    );
    if (!alive()) return "exit";
    if (!action || action === "back") return "back";
    if (action === "help") {
      await showReadOnlyText(ctx, t("Workflow command usage", "工作流原命令用法"), workflowGuidanceText());
      if (!alive()) return "exit";
      continue;
    }
    if (action === "dynamic") {
      if (baseline.showWorkflowStatus) {
        await baseline.showWorkflowStatus(ctx, "dynamic", alive);
      } else {
        try {
          const roots = baseline.readDynamicRoots?.();
          if (!roots) throw new Error("unavailable");
          if (!alive()) return "exit";
          await showReadOnlyText(ctx, t("Dynamic runs (read-only)", "动态工作流（只读）"),
            roots.length ? JSON.stringify(roots, null, 2) : t("No runs. Use /dynamic", "暂无运行。使用 /dynamic 查看状态"));
        } catch { if (alive()) ctx.ui.notify(t("Dynamic status unavailable", "动态工作流状态不可用"), "warning"); }
      }
      continue;
    }
    await showWorkflowObjects(ctx, deps, action as "plan" | "crew" | "goal" | "swarm", baseline, alive);
    if (!alive()) return "exit";
  }
}

async function runSettingsCategory(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  alive: () => boolean = () => true,
): Promise<"back" | "exit"> {
  for (;;) {
    if (!alive()) return "exit";
    const entries: MenuEntry[] = [
      {
        id: "settings",
        // Free-models-only stays a session-only backend state; its toggle and
        // this entry annotation are hidden from the settings UI (0.7.0
        // organize-agents-settings), so the entry reads plainly in both hosts.
        label: t("Settings", "设置"),
      },
      { id: "schedules", label: t("Schedules", "定时任务") },
      { id: "back", label: t("Back", "返回") },
    ];
    const action = await chooseCategory(ctx, t("Settings & schedules", "设置与定时任务"), entries);
    if (!alive()) return "exit";
    if (!action || action === "back") return "back";
    if (action === "settings") {
      await showSettings(ctx, deps.manager, deps.pi, deps.scheduler, deps.settingsGetters, deps.settingsSetters, { isAlive: alive, concurrency: activePreferences()?.adapter });
    } else if (action === "schedules") {
      if (!deps.settingsGetters.isSchedulingEnabled()) {
        ctx.ui.notify(isSchedulingBlocked()
          ? t("Scheduling is inactive: PI_FORGE_SCHEDULE_ENABLED=0. Remove it and reload to use your saved preference.", "定时任务受 PI_FORGE_SCHEDULE_ENABLED=0 限制；解除后重新加载即可使用已保存的偏好。")
          : t("Scheduling is currently disabled; enable it in Settings if needed. Viewing does not enable it.", "定时任务当前已关闭；如需启用请在设置中调整，本次查看不会自动开启。"), "info");
        continue;
      }
      if (!deps.scheduler.isActive()) {
        ctx.ui.notify(t("The scheduler is not active or not bound to this session; check settings and startup state. Viewing does not start it.", "定时调度器尚未激活或未绑定当前会话；请检查设置与启动状态，本次查看不会自动启动。"), "warning");
        continue;
      }
      await showSchedulesMenu(ctx, deps.scheduler);
    }
    if (!alive()) return "exit";
  }
}

function healthCriteriaText(): string {
  return t(
    [
      "Lightweight health attention items (overview summary only, not the full health check):",
      "1. Agents: this session has agents with status=error (counts as one item per category).",
      "2. Schedule: scheduling is enabled but the scheduler is inactive or not bound to this session (counts as one item; schedule store readability affects the Schedule summary).",
      "3. Model circuit breaker: the process-wide Circuit breaker is open or half-open (affects all sessions; counts as one item).",
      "",
      "When any required source is unreadable, the overview shows unknown rather than treating failures or missing data as 0.",
      "For the full report choose Health check report; for read-only Forge ledger and runtime info choose Forge status (read-only).",
    ].join("\n"),
    [
      "轻量健康注意项（总览摘要口径，不是完整健康检查）：",
      "1. 子代理：当前会话存在 status=error 的代理（同一类只计 1 项）。",
      "2. 调度：设置启用调度但调度器未激活或未绑定当前会话（计 1 项；调度存储可读性影响「定时任务」摘要）。",
      "3. 模型熔断器：进程共享的 Circuit breaker 状态为 open 或 half-open（影响所有会话，计 1 项）。",
      "",
      "任一必要来源不可读时总览显示“未知”，不会把失败或缺失当作 0。",
      "完整报告请选择「健康检查报告」；Forge 账本与运行时只读信息请选择「Forge 状态（只读）」。",
    ].join("\n"),
  );
}

async function runDiagnosticsCategory(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  baseline: AgentsOverviewSnapshot,
  alive: () => boolean = () => true,
): Promise<"back" | "exit"> {
  for (;;) {
    if (!alive()) return "exit";
    const entries: MenuEntry[] = [
      { id: "health", label: t("Health check report", "健康检查报告") },
      { id: "criteria", label: t("Lightweight health criteria", "轻量健康口径说明") },
      { id: "forge", label: t("Forge status (read-only)", "Forge 状态（只读）") },
      { id: "back", label: t("Back", "返回") },
    ];
    const action = await chooseCategory(ctx, t("Health & diagnostics", "健康检查与诊断"), entries);
    if (!alive()) return "exit";
    if (!action || action === "back") return "back";
    if (action === "health") {
      await showHealth(ctx, {
        pi: deps.pi,
        manager: deps.manager,
        scheduler: deps.scheduler,
        swarmJoin: deps.swarmJoin ?? null,
        getters: deps.settingsGetters,
      });
    } else if (action === "criteria") {
      await showReadOnlyText(ctx, t("Lightweight health criteria", "轻量健康口径说明"), healthCriteriaText());
    } else if (action === "forge") {
      if (typeof baseline.readForgeStatus !== "function") {
        ctx.ui.notify(t("Forge read-only status reader is unavailable.", "Forge 只读状态读取接口不可用。"), "warning");
        continue;
      }
      try {
        const status = baseline.readForgeStatus();
        if (!alive()) return "exit";
        await showReadOnlyText(ctx, "Forge status (read-only)", typeof status === "string" ? status : JSON.stringify(status, null, 2));
      } catch (error) {
        ctx.ui.notify(t(`Failed to read Forge status: ${error instanceof Error ? error.message : String(error)}`, `Forge 状态读取失败：${error instanceof Error ? error.message : String(error)}`), "error");
      }
    }
    if (!alive()) return "exit";
  }
}

async function runTopWidgetCategory(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  alive: () => boolean = () => true,
): Promise<"back" | "exit"> {
  if (!alive()) return "exit";
  const current = isShowAgentTopWidget();
  const nativeTui = supportsCustomUi(ctx);
  const mode = ctx.mode ?? "current";
  const title = t(
    [
      `Top widget: ${current ? "on" : "off"}`,
      nativeTui
        ? "Applies to the native TUI; shown above the editor while agents are active."
        : `This ${mode} host does not render terminal widgets registered by the plugin; you can still toggle the setting, which only affects the native TUI.`,
      "Choosing the toggle saves once and reports the result; cancel or back writes nothing.",
    ].join("\n"),
    [
      `顶部统计栏：${current ? "开启" : "关闭"}`,
      nativeTui
        ? "作用于原生 TUI；有活动代理时显示在编辑器上方。"
        : `当前 ${ctx.mode ?? "非 TUI"} 宿主不渲染工厂注册的终端统计栏；仍可显式切换该设置，仅影响原生 TUI。`,
      "选择切换会保存一次并反馈；取消或返回不写入。",
    ].join("\n"),
  );
  const toggleLabel = current ? t("Disable top widget", "关闭顶部统计栏") : t("Enable top widget", "开启顶部统计栏");
  const backLabel = t("Back", "返回");
  const choice = await ctx.ui.select(title, [toggleLabel, backLabel]);
  if (!alive()) return "exit";
  if (choice !== toggleLabel) return "back";
  const next = !isShowAgentTopWidget();
  setShowAgentTopWidget(next);
  deps.onAgentTopWidgetToggle?.();
  const message = next
    ? nativeTui
      ? t("Agent top widget enabled — appears above the session when agents run", "顶部统计栏已开启 — 代理运行时会显示在会话上方")
      : t(
          `Agent top widget setting enabled; this ${mode} host does not render terminal widgets (native TUI only).`,
          `顶部统计栏设置已开启；当前 ${ctx.mode ?? "当前"} 宿主不渲染终端统计栏（仅原生 TUI）。`,
        )
    : nativeTui
      ? t("Agent top widget disabled", "顶部统计栏已关闭")
      : t(
          `Agent top widget setting disabled; this ${mode} host does not render terminal widgets (native TUI only).`,
          `顶部统计栏设置已关闭；当前 ${ctx.mode ?? "当前"} 宿主不渲染终端统计栏（仅原生 TUI）。`,
        );
  notifyApplied(ctx, deps.pi, deps.manager, deps.settingsGetters, message, "showAgentTopWidget");
  return "back";
}

async function runOverviewAction(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  action: OverviewActionId,
  baseline: AgentsOverviewSnapshot,
  alive: () => boolean,
): Promise<"back" | "exit"> {
  if (!alive()) return "exit";
  switch (action) {
    case "runs":
      return await runRunsCategory(ctx, deps, baseline, alive);
    case "roles":
      return await runRolesCategory(ctx, deps, alive);
    case "workflows":
      return await runWorkflowsCategory(ctx, deps, baseline, alive);
    case "settings":
      return await runSettingsCategory(ctx, deps, alive);
    case "diagnostics":
      return await runDiagnosticsCategory(ctx, deps, baseline, alive);
    case "top-widget":
      return await runTopWidgetCategory(ctx, deps, alive);
  }
}

/** Build the dashboard callbacks and launch the rich TUI. */
async function launchAgentDashboard(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
  alive: () => boolean,
): Promise<void> {
  const { manager, agentActivity, scheduler } = deps;

  const position = {};
  let resume = false;
  const viewConv = async (rec: import("./types.js").AgentRecord) => {
    await viewAgentConversation(ctx, rec, agentActivity);
    resume = true;
  };

  const onAbort = (id: string) => manager.abort(id);

  const onSteer = async (id: string) => {
    const record = manager.getRecord(id);
    if (!record) {
      ctx.ui.notify(t("Agent not found.", "未找到代理。"), "warning");
      resume = true;
      return;
    }
    if (record.status !== "running") {
      ctx.ui.notify(t(`Cannot steer — agent is ${record.status}.`, `无法干预 — 代理状态为 ${record.status}。`), "warning");
      resume = true;
      return;
    }
    const message = await ctx.ui.editor(
      t("Steering message (injected into agent conversation)", "干预消息（注入代理对话）"),
      "Continue working on X, but also do Y first. Be careful with Z.",
    );
    if (message?.trim()) await steerRecord(ctx, deps, record, message);
    resume = true;
  };

  const onPerms = async (r: import("./types.js").AgentRecord) => {
    await showAgentPermissions(ctx, r);
    resume = true;
  };

  const onSwarm = async (action: string, ids: string[]) => {
    if (ids.length === 0) {
      ctx.ui.notify(t("Select agents first (Space) then press w for swarm actions.", "请先选择代理（空格），再按 w 执行蜂群操作。"), "info");
      resume = true;
      return;
    }
    if (action === "menu" || action === "create") {
      const swarmId = uiCreateOrJoinSwarm(ids, "Dashboard Swarm");
      if (swarmId) {
        ctx.ui.notify(t(`Swarm created: ${swarmId} — ${ids.length} agents joined.`, `蜂群已创建：${swarmId} — 已加入 ${ids.length} 个代理。`), "info");
      }
    } else {
      ctx.ui.notify(t(`Swarm action: ${action} on ${ids.length} agents`, `蜂群操作：${action}，涉及 ${ids.length} 个代理`), "info");
    }
    resume = true;
  };

  do {
    resume = false;
    await showAgentDashboard(ctx, manager, agentActivity, scheduler, viewConv, onAbort, onSteer, onPerms, onSwarm, position);
  } while (resume && alive());
}

function buildExecutionTree(records: AgentRecord[], format: "text" | "mermaid" | "json"): string {
  if (format === "mermaid") return buildAgentTreeMermaid(records);
  if (format === "json") return buildAgentTreeJson(records);
  return buildAgentTreeText(records);
}

/**
 * Display the lightweight agents overview. One select per display; category
 * returns refresh the overview once; overview cancel ends the command.
 */
export async function showAgentsMenu(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
): Promise<void> {
  activeAgentsMenus++;
  try {
    await showAgentsMenuBody(ctx, deps);
  } finally {
    activeAgentsMenus = Math.max(0, activeAgentsMenus - 1);
  }
}

async function showAgentsMenuBody(
  ctx: ExtensionCommandContext,
  deps: AgentsMenuDeps,
): Promise<void> {
  if (isNonInteractiveHost(ctx)) {
    try {
      ctx.ui?.notify?.(t("Interactive selection is required to open the Pi Forge management overview; this host has no standard selection UI.", "需要交互选择才能打开 Pi Forge 管理总览；当前宿主无可用标准选择。"), "info");
    } catch {
      /* headless feedback unavailable */
    }
    return;
  }

  let previous: OverviewActionId | undefined;
  for (;;) {
    const snapshot = readOverviewSnapshot(ctx, deps);
    if (!overviewStillCurrent(ctx, deps, snapshot)) return;
    const payload = buildOverviewSelect(snapshot, ctx.cwd);
    const initialChoice = previous && payload.options.find(option => payload.actions.get(option) === previous);
    const choice = initialChoice && ctx.mode === "tui"
      ? await ctx.ui.select(payload.title, payload.options, { initialChoice } as Parameters<typeof ctx.ui.select>[2])
      : await ctx.ui.select(payload.title, payload.options);
    if (!overviewStillCurrent(ctx, deps, snapshot)) return;
    if (choice === undefined || choice === null) return;
    const action = payload.actions.get(choice);
    if (!action) return; // unknown/stale value: execute nothing, exit this layer
    const alive = () => overviewStillCurrent(ctx, deps, snapshot);
    previous = action;
    const result = await runOverviewAction(ctx, deps, action, snapshot, alive);
    if (!alive()) return;
    if (result === "exit") return;
    // Category return/cancel refreshes the overview exactly once on the next loop.
  }
}
