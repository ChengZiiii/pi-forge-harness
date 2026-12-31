import { ForgeDock, dockApi } from "./ui/dock.js";
import { currentCooperation, workReminder, originalReminder, ordinaryReminder } from "./forge/workflows/work-context.js";
import { sessionSource } from "./forge/workflows/session-source.js";
import { setLanguage, t } from "./i18n.js";
import { logger } from "./logger.js";
/**
 * pi-agents — A pi extension providing Claude Code-style autonomous sub-agents.
 *
 * Tools:
 *   Agent             — LLM-callable: spawn a sub-agent
 *   get_subagent_result  — LLM-callable: check background agent status/result
 *   steer_subagent       — LLM-callable: send a steering message to a running agent
 *
 * Commands:
 *   /agents                 — Interactive agent management menu
 */


import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ForgeLedger, canonicalClaimPath, runIdFor, type Claim } from "./forge/ledger.js";
import { clearSessionGrants } from "./forge/permission-policy.js";
import { registerPermissionGate } from "./forge/permission-gate.js";
import { startPreferences, stopPreferences, activePreferences } from "./forge/preference-binding.js";
import { resolvePermission } from "./forge/permission-mode.js";
import { currentTrust } from "./current-trust.js";
import { ForgeRuntime } from "./forge/runtime.js";
import {
  HARNESS_COMPACTION_HOOK,
  HarnessRuntime,
  type HarnessEffectiveView,
} from "./forge/harness-runtime.js";
import { clearTrustedProjectRoot, setTrustedProjectRoot } from "./project-trust.js";
import { gapContext, ordinaryGap, recordWorkflowInput, WakeCoordinator } from "./forge/reconcile-wake.js";
import { WorkflowReconciler } from "./forge/reconcile.js";
import { goalViewStates } from "./forge/workflows/goal-dashboard.js";
import { dynamicRuntime } from "./forge/workflows/dynamic/runtime.js";
import { watchOwnerRequests } from "./forge/workflows/dynamic/owner.js";
import { attachDeliveryTrigger } from "./forge/workflows/delivery-trigger.js";
import { readInspections } from "./forge/workflows/inspector.js";
import { digestText, inspectDynamic, dynamicRoots } from "./forge/workflows/dynamic/entry.js";
import { markGoalLive, matchesGoalBinding } from "./forge/workflows/workflow-state.js";
import { registerWorkflows } from "./forge/workflows/index.js";
import { WorkflowLaunchService } from "./forge/workflows/launch-service.js";
import { verifyWorkflowSourceSnapshot } from "./forge/workflows/basis-adapter.js";
import { registerWorkflowCommands } from "./forge/workflows/commands.js";
import { isValidType } from "./agent-types.js";
import { parsePlan } from "./forge/workflows/plan-file.js";
import { createAcceptReviewer } from "./forge/workflows/accept-review.js";
import { registerDesktop } from "./forge/desktop/index.js";
import { registerForgeTools } from "./forge/tools/index.js";
import { bindBash } from "./forge/shell/tool.js";
import { bindProgress } from "./forge/shell/progress.js";
import { bindBackground } from "./forge/shell/background.js";
import type { AgentsOverviewSnapshot, AgentsOverviewSource } from "./agents-overview.js";

import { type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AgentManager } from "./agent-manager.js";
import {
  getDebugCapturePaths,
  isComputerUseEnabled,
  isDebugCaptureEnabled,
  isSchedulingEnabled,
  reloadCustomAgents,
  setAnimationStyle,
  setComputerUseEnabled,
  setDashboardKeybindings,
  setDashboardRefreshInterval,
  setDebugCapture,
  setDebugCapturePaths,
  setDefaultJoinMode,
  setFooterStatusConfig,
  setOrchestrationMode,
  setPromptCompressionLevel,
  setSchedulingEnabled,
  setShowActivityStream,
  setShowAgentTopWidget,
  setShowTokenUsage,
  setShowTurnProgress,
  setUiStyle,
} from "./agent-registry.js";
import { getDefaultMaxTurns, globalCircuitBreaker, setDefaultMaxTurns, setGraceTurns, setMaxEndHookRevisions } from "./agent-runner.js";
import { BatchOrchestrator } from "./batch-orchestrator.js";
import { registerAgents } from "./agent-types.js";
import { registerAgentsCommand } from "./commands/agents.js";
import { isAgentsMenuBusy } from "./output-handler.js";
import { registerAgentCommand } from "./commands/agent.js";
import { createCompactionController } from "./forge/compaction-controller.js";
import { createSessionSearchTool } from "./forge/session-search.js";
import { registerHooksCommand } from "./commands/hooks.js";
import {
  createTokenAuthProvider,
  PROTOCOL_VERSION,
  registerRpcHandlers,
} from "./cross-extension-rpc.js";
import {
  appendAgentEvent,
  appendError,
  appendRpcAudit,
  appendScheduleEvent,
  disable as disableDebugCapture,
  enable as enableDebugCapture,
  isDebugCaptureEnabled as isDebugCaptureSinkOn,
} from "./debug-capture.js";
import { GroupJoinManager } from "./group-join.js";
import { HookRegistry } from "./hooks.js";
import { NotificationHub } from "./notification-hub.js";
import { formatPartialFinalizationLabel } from "./orchestration-dispatch.js";
import { clearSubagentsApi, registerSubagentsApi } from "./public-api.js";
import type { ScheduleChangeEvent } from "./schedule.js";
import { SubagentScheduler } from "./schedule.js";
import { resolveStorePath, ScheduleStore } from "./schedule-store.js";
import {
  applyAndEmitLoaded,
  createCapturedLimitNoticeTracker,
  loadSettings,
  type SettingsAppliers,
} from "./settings.js";
import {
  sessionBudgetWarningMessage,
  spendBudgetWarningMessage,
  utilization,
  utilizationLabel,
} from "./spend.js";
import { SwarmCoordinator, setActiveSwarmCoordinator } from "./swarm-join.js";
import { onTelemetry } from "./telemetry.js";
import { buildNotificationDetails, formatTaskNotification } from "./tool-result-helpers.js";
import { createAgentTool } from "./tools/agent.js";
import { bindAgentCatalog } from "./tools/agent-catalog.js";
import { createGetResultTool } from "./tools/get-result.js";
import { createSendMessageTool } from "./tools/send-message.js";
import { createSteerTool } from "./tools/steer.js";
import { registerTodoFeature } from "./todo/host.js";
import { createAnswerWorkerQuestionTool } from "./messaging/worker-question-tools.js";
import { CoordinatorMessaging } from "./messaging/service.js";
import { type AgentRecord, type NotificationDetails } from "./types.js";
import { AgentTopWidget } from "./ui/agent-top-widget.js";
import type { AgentActivity } from "./ui/agent-ui-types.js";
import { AgentWidget } from "./ui/agent-widget.js";
import { WorkersWidget } from "./ui/workers-widget.js";
import { setSpinnerStyle } from "./ui/animation.js";
import { createContextualSlashMenu } from "./ui/contextual-slash.js";
import { clearWidgetMetrics, setWidgetMetrics } from "./ui/global-registry.js";
import { WorkflowWidget } from "./ui/workflow-widget.js";
import { LiveWidgets } from "./ui/live-widgets.js";
import { createNotificationRenderer } from "./ui/notification-renderer.js";

// ============================================================================
// One controller per loader generation. A session switch replaces the attempt;
// a loader reload creates a fresh API and a new controller.
interface MainHarnessState {
  runtime: HarnessRuntime;
  onSessionStart: (ctx: ExtensionContext | undefined) => void;
  onSessionShutdown: (reason: string) => void;
}

const mainHarnessByHost = new WeakMap<object, MainHarnessState>();
const MAIN_HARNESS_KEY = "main";

export interface MainHarnessClaim {
  runtime: HarnessRuntime;
  created: boolean;
  /** Metrics snapshot for /forge status and tests; read-only. */
  metrics: () => ReturnType<HarnessRuntime["metrics"]> | undefined;
  /** Begin a new main attempt generation; called from session_start. */
  onSessionStart: (ctx: ExtensionContext | undefined) => void;
  /** Release generation or dispose on quit; called from session_shutdown. */
  onSessionShutdown: (reason: string) => void;
}

/** Acquire (or re-acquire) the singleton main-controller core for a host. */
function acquireMainHarness(pi: ExtensionAPI): MainHarnessClaim {
  const existing = mainHarnessByHost.get(pi as unknown as object);
  if (existing) {
    return {
      runtime: existing.runtime,
      created: false,
      metrics: () => existing.runtime.isActive() ? existing.runtime.metrics() : undefined,
      onSessionStart: existing.onSessionStart,
      onSessionShutdown: existing.onSessionShutdown,
    };
  }
  // Master switch is fail-closed: with Forge off there is no main core at all.
  // HarnessRuntime's constructor itself throws "disabled" when PI_FORGE_ENABLED=0.
  const runtime = new HarnessRuntime({ surface: "main" });
  const state: MainHarnessState = { runtime, onSessionStart: () => {}, onSessionShutdown: () => {} };
  mainHarnessByHost.set(pi as unknown as object, state);

  // Effective view from the CURRENT permission model: real active tool names,
  // the session's model reference, current branch length, and the Forge
  // settings whitelist (global + trusted project, the same values every other
  // Forge surface reads via loadSettings).
  const buildEffectiveView = (ctx: ExtensionContext | undefined): HarnessEffectiveView => {
    const sessionId = (() => {
      try { return ctx?.sessionManager?.getSessionId?.(); } catch { return undefined; }
    })();
    const branch = (() => {
      try { return ctx?.sessionManager?.getBranch?.() ?? []; } catch { return []; }
    })();
    const tools = (() => {
      try { return pi.getActiveTools(); } catch { return [] as string[]; }
    })();
    const settings = (() => {
      try {
        const cwd = typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd();
        const raw = loadSettings(cwd, { projectTrusted: ctx ? currentTrust(ctx) : false });
        // Whitelist: the same persisted governance values other Forge
        // surfaces consume — copied into a plain read-only snapshot.
        const snapshot: Record<string, string | number | boolean> = {};
        const whitelist: Array<[string, string | number | boolean | undefined]> = [
          ["maxConcurrent", raw.maxConcurrent],
          ["perAgentTokenLimit", raw.perAgentTokenLimit],
          ["maxAgentsPerSession", raw.maxAgentsPerSession],
          ["maxTotalTurnsPerSession", raw.maxTotalTurnsPerSession],
          ["defaultMaxTurns", raw.defaultMaxTurns],
          ["graceTurns", raw.graceTurns],
          ["maxEndHookRevisions", raw.maxEndHookRevisions],
          ["defaultJoinMode", raw.defaultJoinMode],
          ["schedulingEnabled", raw.schedulingEnabled],
          ["subagentModel", raw.subagentModel],
          ["animationStyle", raw.animationStyle],
          ["uiStyle", raw.uiStyle],
          ["showActivityStream", raw.showActivityStream],
          ["showTokenUsage", raw.showTokenUsage],
          ["showTurnProgress", raw.showTurnProgress],
          ["language", raw.language],
        ];
        for (const [key, value] of whitelist) {
          if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
            snapshot[key] = value;
          }
        }
        return snapshot;
      } catch { return {}; }
    })();
    const modelRef = (() => {
      const model = ctx?.model as { provider?: string; id?: string } | undefined;
      return model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined;
    })();
    return {
      role: "main",
      permissions: [...tools],
      settings,
      ...(modelRef !== undefined ? { modelRef } : {}),
      ...(sessionId ? { sessionId } : {}),
      sessionBranchSummary: `${branch.length} entries`,
      remainingBudget: () => undefined,
      canceled: () => {
        try { return ctx?.signal?.aborted === true; } catch { return false; }
      },
    };
  };

  // Session lifecycle is invoked from extension-main's EXISTING session_start
  // and session_shutdown handlers, so the host sees no additional handler
  // registrations. Each session_start begins a new generation under the
  // stable "main" key; beginAttempt supersedes the previous one, so an old
  // callback can never act on the new session.
  const onSessionStart = (ctx: ExtensionContext | undefined): void => {
    if (!runtime.isActive()) return;
    runtime.beginAttempt({
      key: MAIN_HARNESS_KEY,
      signal: ctx?.signal,
      effective: buildEffectiveView(ctx),
    });
  };
  const onSessionShutdown = (reason: string): void => {
    // Only a real host quit ends the main core. Replacement reasons
    // (new/resume/reload/fork) are followed by session_start, which begins a
    // fresh generation; the runtime stays alive across them.
    if (reason === "quit") {
      runtime.dispose("main_released");
    } else {
      // Session replaced: release the current generation now so its callbacks
      // cannot act between shutdown and the next session_start.
      runtime.releaseAttemptByKey(MAIN_HARNESS_KEY, `session_${reason}`);
    }
  };
  state.onSessionStart = onSessionStart;
  state.onSessionShutdown = onSessionShutdown;

  // The shared core entry: counts real compactions once per generation. No
  // product events are emitted from inside the hook.
  const compaction = createCompactionController(true);
  compaction.attach(pi);
  runtime.registerHooks(pi, MAIN_HARNESS_KEY, {
    summarize: compaction.summarize,
    onCompaction: (event) => {
      const attempt = runtime.currentAttempt(MAIN_HARNESS_KEY);
      logger.debug("main harness observed real compaction", {
        hook: HARNESS_COMPACTION_HOOK,
        reason: event.reason,
        willRetry: event.willRetry,
        generation: attempt?.generation,
        compactionCount: attempt?.compactionCount,
      });
    },
  });

  return {
    runtime,
    created: true,
    metrics: () => runtime.isActive() ? runtime.metrics() : undefined,
    onSessionStart,
    onSessionShutdown,
  };
}

/** Test/diagnostics hook: inspect the main harness singleton for a host. */
export function peekMainHarness(pi: ExtensionAPI): MainHarnessClaim | undefined {
  const state = mainHarnessByHost.get(pi as unknown as object);
  if (!state) return undefined;
  return {
    runtime: state.runtime,
    created: false,
    metrics: () => state.runtime.isActive() ? state.runtime.metrics() : undefined,
    onSessionStart: state.onSessionStart,
    onSessionShutdown: state.onSessionShutdown,
  };
}

/** Test/diagnostics hook: force-release the main harness singleton for a host. */
export function releaseMainHarnessForTest(pi: ExtensionAPI): void {
  const state = mainHarnessByHost.get(pi as unknown as object);
  if (!state) return;
  mainHarnessByHost.delete(pi as unknown as object);
  state.runtime.dispose("main_released");
}

/** Test/diagnostics hook: acquire-or-join the singleton main harness explicitly. */
export function acquireMainHarnessForTest(pi: ExtensionAPI): MainHarnessClaim {
  return acquireMainHarness(pi);
}

export default async function (pi: ExtensionAPI) {
  if (!ForgeRuntime.enabled()) return;
  // Pi gives each factory a fresh API, but shares a synchronous bus within
  // the loader. Pi removes the old subscriptions when invalidating a generation.
  if (mainHarnessByHost.has(pi)) return;
  const channel = "pi-forge:controller-probe";
  const probe = { claimed: false };
  pi.events.emit(channel, probe);
  if (probe.claimed) return;
  const mainHarness = acquireMainHarness(pi);
  const dock = new ForgeDock();
  const hostApi = pi;
  let agentCatalog: ReturnType<typeof bindAgentCatalog>;
  pi = dockApi(pi, dock, tool => {
    agentCatalog = bindAgentCatalog(hostApi, tool, () => runtime.isReady());
  });
  pi.events.on(channel, request => {
    if (request && typeof request === "object" && "claimed" in request && request.claimed === false) {
      request.claimed = true;
    }
  });
  const runtime = new ForgeRuntime();
  const autoWakeEnabled = () => process.env.PI_FORGE_AUTO_WAKE_ENABLED !== "0";
  const workflows = registerWorkflows(pi, {
    viewAvailability: () => runtime.status().ledgerOpen,
    verifyDecision: decision => typeof decision.id === "string" && decision.id.length > 0 &&
      decision.source === "trusted-ui" &&
      typeof decision.digest === "string" && decision.digest.length > 0 &&
      typeof decision.shownVersion === "string" && decision.shownVersion.length > 0 &&
      typeof decision.expiresAt === "number" && Number.isFinite(decision.expiresAt) && decision.expiresAt > Date.now(),
  });
  const workflowLaunch = new WorkflowLaunchService({
    workflows,
    canDispatch: () => runtime.canDispatch(),
    getLedger: () => forgeLedger,
    getAdmissionContext: () => control && workflowReconciler
      ? { manager, reconciler: workflowReconciler }
      : undefined,
    runId: () => control?.runId,
    ownerGeneration: () => control?.generation,
    verifyBasis: (basis, session, project) => {
      const ctx = currentCtx;
      if (!ctx || ctx.sessionManager?.getSessionId?.() !== session || canonicalClaimPath(ctx.cwd) !== project || !currentTrust(ctx)) {
        return { valid: false, approved: false, reason: "current trusted Pi project binding is unavailable" };
      }
      if (basis.kind === "plan") {
        try {
          const current = workflows.getState(session, basis.objectId);
          const digest = workflows.decisionDigest(session, basis.objectId);
          const plan = current.plan ? parsePlan(current.plan) : undefined;
          return { valid: Boolean(current.plan) && current.revision === basis.revision && digest === basis.digest,
            approved: Boolean(plan && plan.status === "approved" && current.approvedDigest === digest),
            digest, reason: "Plan basis revision or approval is not valid" };
        } catch { return { valid: false, approved: false, reason: "Plan basis is not bound to this trusted session" }; }
      }
      if (basis.kind === "session") {
        if (basis.sessionId !== session) return { valid: false, approved: false, reason: "session basis belongs to another session" };
        try {
          const digest = sessionSource(ctx, basis).basis.summaryDigest;
          return { valid: true, approved: false, digest, reason: "A matching trusted start decision is still required" };
        } catch { return { valid: false, approved: false, reason: "Session agreement changed or unavailable on this branch; rebind" }; }
      }
      if (basis.project !== project) return { valid: false, approved: false, reason: "source basis project does not match the trusted session project" };
      const snapshot = verifyWorkflowSourceSnapshot(basis, project);
      return { valid: snapshot.valid, digest: snapshot.valid ? snapshot.digest : undefined, approved: false,
        reason: snapshot.valid ? "source snapshot verified; its independent user approval is not registered" : snapshot.reason };
    },
    isTrustedContext: (ctx, project) => !manager.getActiveAgentId() && ctx === currentCtx && ctx.sessionManager?.getSessionId?.() === runtime.status().sessionId && canonicalClaimPath(ctx.cwd) === project && currentTrust(ctx),
    projectForSession: session => {
      const ctx = currentCtx;
      return ctx?.sessionManager?.getSessionId?.() === session && currentTrust(ctx) ? canonicalClaimPath(ctx.cwd) : undefined;
    },
    isRoleAvailable: isValidType,
    roleDigest: (role, ctx) => manager.workflowRoleDigest(role, pi, ctx),
    createContext: session => currentCtx?.sessionManager?.getSessionId?.() === session ? currentCtx : undefined,
    currentSession: () => currentCtx?.sessionManager?.getSessionId?.(),
    persistRequestBinding: (session, requestId, binding) => {
      if (!forgeLedger || !control || runtime.status().sessionId !== session) throw new Error("supervised request binding cannot be persisted without current session control");
      forgeLedger.persistSupervisedBinding(control.runId, control.generation, session, requestId, binding);
    },
    readRequestBinding: (session, requestId) => {
      if (!forgeLedger || !control || runtime.status().sessionId !== session) return undefined;
      const binding = forgeLedger.supervisedBinding(control.runId, session, requestId);
      return binding && (binding.source === "explicit" || binding.source === "inherited")
        ? { provider: binding.provider, modelId: binding.modelId, source: binding.source } : undefined;
    },
    intervene: async (id, action, reason, ctx) => {
      if (currentCtx !== ctx || !manager.isDispatchAllowed() || !manager.ownsAgent(id, ctx) || manager.getRecord(id)?.status !== "running") return "unavailable";
      if (action === "cancel") {
        messaging.onStopping(id, reason);
        return manager.abort(id) ? "stop requested" : "unconfirmed";
      }
      const result = await messaging.legacySteer(id, `${action === "finish" ? "Wind down and stop" : "Correction within existing scope"}: ${reason}`, `workflow:${id}:${action}`, ctx);
      return `${result.status}:${result.phase ?? "unknown"}`;
    },
    onStarted: (session, object) => {
      workflowReconciler?.admitReady();
      const state = workflows.getState(session, object);
      if (state.rootId && state.composite?.record.proposal.adapterId?.startsWith("dynamic.")) return dynamic.wake(state.rootId, object);
    },
    currentModelBinding: () => {
      const model = currentCtx?.model;
      const sessionManager = currentCtx?.sessionManager;
      if (!model?.provider || !model.id || !sessionManager) return undefined;
      try {
        const entries = sessionManager.getBranch();
        if (!Array.isArray(entries)) return undefined;
        const latestChange = [...entries].reverse().find(entry => entry.type === "model_change");
        if (latestChange && (latestChange.provider !== model.provider || latestChange.modelId !== model.id)) return undefined;
        return { provider: model.provider, modelId: model.id, source: latestChange ? "explicit" : "inherited" };
      } catch { return undefined; }
    },
  });
  workflows.configureLaunch(workflowLaunch);
  const dynamic = dynamicRuntime(pi, workflows, workflowLaunch, () => {
    const session = currentCtx?.sessionManager?.getSessionId?.();
    if (!forgeLedger || !control || !currentCtx || !session || session !== runtime.status().sessionId || !currentTrust(currentCtx) || !runtime.canDispatch().ok) return;
    return { session, ledger: forgeLedger, ...control, manager, ctx: currentCtx };
  }, (session, object, eventId) => {
    if (runtime.status().sessionId !== session || !runtime.isReady()) return;
    if (workflows.recordProgress(session, object, eventId, { continuation: true })) queueGoalWake(session);
  });
  workflows.configureDynamic({
    ...dynamic,
    isWorker: () => Boolean(manager.getActiveAgentId()),
    rebind: (session, revision, bindings) => workflows.dynamicStore(session).rebind(revision, bindings),
    reference(session, agentId) {
      const version = manager.getRecord(agentId)?.completedAt;
      if (!version || !currentCtx || runtime.status().sessionId !== session || !currentTrust(currentCtx)) throw new Error("Current terminal delegation required");
      return { agentId, version, digest: digestText(manager.dynamicCandidate(agentId, version, session, currentCtx.cwd)) };
    },
    candidate(session, ref) {
      if (!currentCtx || runtime.status().sessionId !== session || !currentTrust(currentCtx)) throw new Error("Current trusted owner required");
      return manager.dynamicCandidate(ref.agentId, ref.version, session, currentCtx.cwd);
    },
    history: (session, root) => workflows.dynamicStore(session).history(root),
  });
  let backgroundTaskIds: () => string[] = () => [];
  const reviewAccept = createAcceptReviewer({
    workflows,
    getReconciler: () => workflowReconciler,
    queueGoalWake,
    autoWakeEnabled,
  });
  const messaging = new CoordinatorMessaging();
  runtime.onChange(() => messaging.revalidateQuestions());
  const workflowCommands = registerWorkflowCommands(pi, workflows, (session, resume) => { if (resume) wake?.resume(); queueGoalWake(session); }, session => onExecutionChanged(session), () => backgroundTaskIds(),
    (object, taskId, ctx) => reviewAccept(object, taskId, ctx), messaging,
    loadSettings(process.cwd(), { projectTrusted: false }).progressiveToolDisclosure === true,
    () => isAgentsMenuBusy(), { getRunConcurrency: (sid, root) => manager.getRunConcurrency(sid, root), setRunConcurrency: (sid, root, value) => manager.setRunConcurrency(sid, root, value) },
    { listAgents: () => manager.listAgents(), abort: id => manager.abort(id), workerSeatHeld: (id, kind) => manager.workerSeatHeld(id, kind) });
  const desktopOwners = new Map<string, { ctx: ExtensionContext; project: string }>();
  pi.on("session_start", (_event, ctx) => {
    dock.start();
    try {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (!sessionId || !ctx.cwd) return;
      desktopOwners.clear();
      desktopOwners.set(sessionId, { ctx, project: ctx.cwd });
    } catch { /* missing owner leaves path approval fail-closed */ }
  });
  pi.on("session_shutdown", () => { desktopOwners.clear(); });
  const desktop = registerDesktop(pi, {
    getSessionMode: sessionId => workflows.getMode(sessionId).mode,
    isEnabled: isComputerUseEnabled,
    getPermission: (sessionId, project) => {
      if (!sessionId || !project) return { mode: "standard", legacy: false };
      try {
        const owner = desktopOwners.get(sessionId);
        if (!owner || owner.project !== project || owner.ctx.sessionManager?.getSessionId?.() !== sessionId || owner.ctx.cwd !== project) {
          return { mode: "standard", legacy: false };
        }
        const trusted = currentTrust(owner.ctx);
        const effective = resolvePermission({ sessionId, project, projectTrusted: trusted });
        return { mode: effective.mode, legacy: effective.legacy };
      } catch {
        return { mode: "standard", legacy: false };
      }
    },
  });
  registerForgeTools(pi);
  // Explicit central tool_call permission gate for the main session. It passes
  // standard/legacy/full-YOLO calls through, auto-allows only provable reads in
  // readOnly, and never overrides Plan Mode/role/CU denies.
  registerPermissionGate(pi, { surface: "main" });
  // ---- Register custom notification renderer ----
  pi.registerMessageRenderer<NotificationDetails>(
    "subagent-notification",
    (message, opts, theme) => createNotificationRenderer(theme)(message, opts),
  );

  // Initial load: project trust is unknown until session_start; global-only
  // roles are safe to load here.
  try { await reloadCustomAgents(process.cwd(), { projectTrusted: false }); }
  catch (error) { logger.warn("Agent directory unavailable", { error: String(error) }); }

  let wake: WakeCoordinator | undefined;
  let workflowReconciler: WorkflowReconciler | undefined;
  // ---- Agent activity tracking + live widgets ----
  const agentActivity = new Map<string, AgentActivity>();
  // Assigned after AgentManager construction (widgets need the manager).
  // Closures below capture the binding; they only run after init completes.
  let liveWidgets!: LiveWidgets;

  // ---- Completion notifications (debounced, cancellable) ----
  // Extracted to notification-hub.ts: pending-nudge hold, individual nudge
  // emission, and lifetime usage → event payload mapping.
  const notifications = new NotificationHub({ pi, agentActivity, getWidgets: () => liveWidgets,
    cooperationDelivery(record) {
      const ctx = currentCtx, work = record.cooperation!;
      if (!ctx || !autoWakeEnabled() || !runtime.canDispatch().ok || wake?.isPaused || !currentTrust(ctx) ||
          ctx.sessionManager.getSessionId() !== work.sessionId || currentCooperation(ctx)?.workId !== work.workId) return "display";
      return ctx.isIdle() ? "wake" : "hold";
    },
    isDynamicLeaf: record => {
      try {
        const task = forgeLedger?.getAttempt(record.id).task_id;
        if (typeof task !== "string" || !task.startsWith("[")) return false;
        const key = JSON.parse(task);
        return Array.isArray(key) && key.length === 2 && key[1] === `leaf.${record.id}`;
      } catch { return false; } // Non-durable agents have no dispatch row.
    },
  });

  // ---- Group join manager ----
  const groupJoin = new GroupJoinManager(
    (records, partial, meta) => {
      for (const r of records) {
        agentActivity.delete(r.id);
        liveWidgets.markFinished(r.id);
      }

      const groupKey = `group:${records.map(r => r.id).join(",")}`;
      notifications.schedule(groupKey, () => {
        // Re-check at send time
        const unconsumed = records.filter(r => !r.resultConsumed);
        if (unconsumed.length === 0) { liveWidgets.update(); return; }

        const notifications = unconsumed.map(r => formatTaskNotification(r, 300)).join('\n\n');
        // R5: a group whose fan-out failed mid-spawn finalizes with an
        // explicit partial status naming spawned/missing counts — never as
        // an unqualified success while a member is missing.
        const label = meta?.missingMembers
          ? formatPartialFinalizationLabel(unconsumed.length, meta.completedAgents, meta.missingMembers)
          : partial
            ? `${unconsumed.length} agent(s) finished (partial — others still running)`
            : `${unconsumed.length} agent(s) finished`;

        const [first, ...rest] = unconsumed;
        const details = buildNotificationDetails(first, 300, agentActivity.get(first.id));
        if (rest.length > 0) {
          details.others = rest.map(r => buildNotificationDetails(r, 300, agentActivity.get(r.id)));
        }

        pi.sendMessage<NotificationDetails>({
          customType: "subagent-notification",
          content: `Background agent group completed: ${label}\n\n${notifications}\n\nUse get_subagent_result for full output.`,
          display: true,
          details,
        }, { deliverAs: "followUp" });
      });
      liveWidgets.update();
    },
    30_000,
  );

  // ---- Swarm coordinator (dynamic collaborative groups) ----
  // Supports runtime join (the "swarm mode" feature) and provides query APIs
  // for the rich AgentDashboard.
  const swarmJoin = new SwarmCoordinator(
    (records, partial, swarmId, meta) => {
      for (const r of records) {
        agentActivity.delete(r.id);
        liveWidgets.markFinished(r.id);
      }

      const swarmKey = `swarm:${swarmId}`;
      notifications.schedule(swarmKey, () => {
        const unconsumed = records.filter(r => !r.resultConsumed);
        if (unconsumed.length === 0) { liveWidgets.update(); return; }

        const notifications = unconsumed.map(r => formatTaskNotification(r, 300)).join('\n\n');
        // R5: same explicit partial status as groups — a swarm whose fan-out
        // failed mid-spawn names spawned/missing counts instead of success.
        const label = meta?.missingMembers
          ? formatPartialFinalizationLabel(unconsumed.length, meta.contributorCount, meta.missingMembers, "swarm agent(s)")
          : partial
            ? `${unconsumed.length} swarm agent(s) finished (partial — swarm still active)`
            : `Swarm ${swarmId} wave completed`;

        const [first, ...rest] = unconsumed;
        const details = buildNotificationDetails(first, 300, agentActivity.get(first.id));
        if (rest.length > 0) {
          details.others = rest.map(r => buildNotificationDetails(r, 300, agentActivity.get(r.id)));
        }

        pi.sendMessage<NotificationDetails>({
          customType: "subagent-notification",
          content: `Swarm update: ${label}\n\n${notifications}\n\nUse get_subagent_result for full output.`,
          display: true,
          details,
        }, { deliverAs: "followUp" });
      });
      liveWidgets.update();
    },
    30_000,
  );

  // Make the real coordinator available to the dashboard / output-handler layer
  // so 'w' hotkey actions can actually create and join swarms at runtime.
  setActiveSwarmCoordinator(swarmJoin);

  // Background completion: route through group join or send individual nudge
  const hookRegistry = new HookRegistry();
  messaging.setEventSink((event, payload) => pi.events.emit(event, payload));
  const manager = new AgentManager((record) => {
    refreshGoalDelivery?.();
    try {
      // A paused wake is not a revocation of separately authorized execution.
      workflowReconciler?.completed(record);
      const session = runtime.status().sessionId;
      if (session) queueGoalWake(session);
      queueMicrotask(dynamic.released);
    } catch (error) { logger.warn("Workflow reconciliation failed", { error: String(error) }); }
    // Only the reconciler has a durable task/attempt association. A random
    // top-level receipt must never advance whichever Goal happens to be head.
    // Emit lifecycle event based on terminal status
    const isError = record.status === "error" || record.status === "stopped" || record.status === "aborted";
    const eventData = notifications.buildEventData(record);
    if (isError) {
      pi.events.emit("subagents:failed", eventData);
    } else {
      pi.events.emit("subagents:completed", eventData);
    }

    // Persist final record for cross-extension history reconstruction.
    // outcome/outcomeReason carry the R4 outcome contract so history readers
    // can tell a budget cut or a silent run from a successful completion.
    pi.appendEntry("subagents:record", {
      cooperation: record.cooperation,
      id: record.id, type: record.type, description: record.description,
      status: record.status, result: record.result, error: record.error,
      outcome: record.outcome, outcomeReason: record.outcomeReason,
      startedAt: record.startedAt, completedAt: record.completedAt,
    });

    // Skip notification if result was already consumed via get_subagent_result
    if (record.resultConsumed) {
      groupJoin.onAgentComplete(record);
      swarmJoin.onAgentComplete(record);
      agentActivity.delete(record.id);
      liveWidgets.markFinished(record.id);
      liveWidgets.update();
      return;
    }

    // If this agent is pending batch finalization (debounce window still open),
    // don't send an individual nudge — batch orchestrator will pick it up retroactively.
    if (batchOrchestrator.isPendingBatchFinalization(record.id)) {
      liveWidgets.update();
      return;
    }

    const groupResult = groupJoin.onAgentComplete(record);
    const swarmResult = swarmJoin.onAgentComplete(record);

    if (groupResult === 'pass' && swarmResult === 'pass') {
      if (!scheduleWorkflowGap(record)) notifications.sendIndividual(record);
    }
    // 'held' or 'delivered' for either → notification handled by the respective coordinator
    liveWidgets.update();
  }, undefined, (record) => {
    refreshGoalDelivery?.();
    // Emit started event when agent transitions to running (including from queue)
    pi.events.emit("subagents:started", {
      id: record.id,
      type: record.type,
      description: record.description,
    });
  }, (record, info) => {
    // Emit compacted event when agent's session compacts (preserves count on record).
    pi.events.emit("subagents:compacted", {
      id: record.id,
      type: record.type,
      description: record.description,
      reason: info.reason,
      tokensBefore: info.tokensBefore,
      compactionCount: record.compactionCount,
    });
  });

  bindBash(pi);
  bindProgress(pi);
  bindBackground(pi, manager);
  manager.setMessaging(messaging);
  manager.setBackgroundSeatListener(() => {
    const owner = workflowReconciler;
    queueMicrotask(() => {
      if (!owner || owner !== workflowReconciler || !runtime.canDispatch().ok) return;
      try { owner.admitReady(); } catch (error) { logger.warn("Background seat refill deferred", { error: String(error) }); }
    });
  });
  manager.setDesktopController(desktop, { getSessionMode: sessionId => workflows.getMode(sessionId).mode });
  backgroundTaskIds = () => manager.listAgents().filter(record => record.status === "running" || record.status === "queued").map(record => record.id);
  // Forge is fail-closed: no dispatch before durable control is ready, and
  // any persistence failure degrades the runtime instead of faking success.
  manager.stopDispatch();
  manager.setPersistenceRequired(true);
  manager.setDispatchGuard(() => runtime.canDispatch());
  manager.setSpawnPolicy(({ ctx, options, parentRecord, verifiedReadOnly }) => {
    const sid = ctx?.sessionManager?.getSessionId?.() ?? runtime.status().sessionId;
    if (!sid) return { ok: true };
    const mode = workflows.getMode(sid);
    if (mode.mode === "normal") return { ok: true };
    if (mode.mode === "corrupt") return { ok: false, reason: "Explicit session mode record is corrupt; only read-only operations are allowed until the trusted user explicitly chooses a mode." };
    const origin = options.origin ?? "unknown";
    // Existing independently authorized workflow work keeps its old authorization scope.
    if (origin === "workflow" && options.authorizedWorkflow === true) return { ok: true };
    if (origin !== "agent") return { ok: false, reason: `Plan Mode blocks new ${origin} subagent dispatch; no side-effect task may bypass planning.` };
    if (parentRecord) return { ok: false, reason: "Plan Mode blocks recursive agent dispatch." };
    if (options.isolation === "worktree" || options.resumeSessionFile) return { ok: false, reason: "Plan Mode blocks worktree isolation and writer resume." };
    if (!verifiedReadOnly) return { ok: false, reason: "Plan Mode only allows verified read-only investigation subagents (effective capability check failed)." };
    return { ok: true };
  });
  manager.setPersistenceFailureHandler((error) => {
    const message = error instanceof Error ? error.message : String(error);
    runtime.degrade(`durable persistence failed: ${message}`);
  });

  // Wire up agentActivity cleanup: when records are removed from the
  // manager (cleanup cycle, clearCompleted), purge corresponding activity entries.
  manager.onRecordRemoved = (id: string) => {
    agentActivity.delete(id);
  };

  // Attach the global hook registry to the agent manager
  manager.hooks = hookRegistry;

  // ---- Debug-capture wiring ----
  // Always-on hook/telemetry/pi-event handlers that forward payloads to the
  // optional local capture sink. Each handler is a no-op when the sink is
  // disabled so there's no observable runtime cost in the default path.
  // The sink itself is a pure module (`debug-capture.ts`) — wiring stays
  // here so the sink stays dependency-free and trivially testable.
  const HOOK_EVENTS_TO_CAPTURE = [
    "subagent:start",
    "subagent:end",
    "subagent:error",
    "subagent:spawn",
    "subagent:steer",
    "tool:call",
    "tool:result",
    "compaction:start",
    "compaction:end",
    "turn:start",
    "turn:end",
    "swarm:join",
    "swarm:leave",
    "validation:start",
    "validation:end",
  ] as const;
  // Always-on hook handlers at background priority. They never block or
  // modify (would freeze agent syscalls) and gate on `isDebugCaptureSinkOn()`
  // so the no-op cost is one bool read per event. The handler list is
  // process-scoped — registered once at extension load, never unregistered.
  for (const event of HOOK_EVENTS_TO_CAPTURE) {
    hookRegistry.register(
      event,
      (payload) => {
        if (!isDebugCaptureSinkOn()) return "allow";
        appendAgentEvent(payload.agentId, payload.event, payload.data);
        if (payload.event === "subagent:error" && payload.data) {
          const data = payload.data as { error?: unknown };
          if (data.error !== undefined) {
            appendError(payload.agentId, data.error, { hookEvent: payload.event });
          }
        }
        return "allow";
      },
      { priority: "background", id: `debug-capture-${event}` },
    );
  }

  // Telemetry-driven captures: agent completion metrics + RPC audit mirror.
  const debugTelemetryUnsubs: Array<() => void> = [];
  debugTelemetryUnsubs.push(
    onTelemetry("agent:completed", (payload) => {
      if (!isDebugCaptureSinkOn()) return;
      // Use a synthetic agent-id so different runs don't collide under one
      // `metrics.json` snapshot — the `type` field already disambiguates.
      const syntheticId = `${payload.type}@${new Date().toISOString().slice(0, 19)}`;
      appendAgentEvent(syntheticId, "agent:completed", payload);
    }),
  );
  debugTelemetryUnsubs.push(
    onTelemetry("rpc:audit", (payload) => {
      if (!isDebugCaptureSinkOn()) return;
      appendRpcAudit(payload as Record<string, unknown>);
    }),
  );

  // Schedule firings + errors arrive on the cross-extension event bus.
  const scheduleUnsub = pi.events.on("subagents:scheduled", (payload) => {
    if (!isDebugCaptureSinkOn()) return;
    const evt = payload as ScheduleChangeEvent;
    // Discriminated-union narrowing via switch: TS verifies exhaustiveness.
    let jobId: string;
    let jobName: string;
    switch (evt.type) {
      case "added":
      case "updated":
        jobId = evt.job.id;
        jobName = evt.job.name;
        break;
      case "fired":
        jobId = evt.jobId;
        jobName = evt.name;
        break;
      case "error":
      case "removed":
        jobId = evt.jobId;
        jobName = evt.jobId;
        break;
    }
    appendScheduleEvent(jobId, jobName, evt.type, evt);
  });

  // Budget warnings: session-limit thresholds (once per threshold) + per-subagent
  // spend (50/80/100% of the token cap). Emitted as pi.events so the dashboard
  // can show them, and as a single non-blocking notification message. Message
  // text (R1 utilization SSOT + R3 operator-action hint) is built by the pure
  // helpers in spend.ts so every warning names a concrete action.
  manager.setBudgetWarningHandler((type, usage, limits) => {
    if (type.startsWith("spend_")) {
      // The crossed threshold is a utilization level of the per-agent cap; the
      // builder routes it through the shared helper so every warning percentage
      // comes from the same math SSOT (R1 — never computed independently of
      // the counter).
      const spendPct = type === "spend_50" ? 50 : type === "spend_80" ? 80 : 100;
      const message = spendBudgetWarningMessage({
        thresholdPct: spendPct,
        perAgentTokenLimit: manager.getPerAgentTokenLimit(),
        agentCount: usage.spawnedAgents,
      });
      const pct = utilization(spendPct, 100);
      pi.events.emit("subagents:budget_warning", { type, usage, limits, threshold: `spend_${pct}`, message });
      pi.sendMessage({ customType: "subagent-notification", content: message, display: true });
      return;
    }
    const isCritical = type === "agents_at_90" || type === "turns_at_90";
    const isAgents = type === "agents_at_80" || type === "agents_at_90";
    // R1/AE1: percentage and counter render from the SAME used/cap pair —
    // above the cap the true ratio shows (e.g. "120% used (30/25)"), never a
    // threshold label detached from the counter.
    const used = isAgents ? usage.spawnedAgents : usage.totalTurns;
    const cap = isAgents ? limits.maxAgents : limits.maxTurns;
    const threshold = `${isAgents ? "agent" : "turn"} budget ${utilizationLabel(used, cap)}`;
    // R3: the message names the operator actions (raise the limit, restart,
    // or deny further work); raising a limit re-arms the threshold in the
    // manager so a later crossing warns again.
    const message = sessionBudgetWarningMessage({
      kind: isAgents ? "agents" : "turns",
      used,
      cap,
      critical: isCritical,
    });
    pi.events.emit("subagents:budget_warning", { type, usage, limits, threshold, message });
    pi.sendMessage({ customType: "subagent-notification", content: message, display: true });
  });

  // Host-issued RPC capability token. Peers must present this via
  // authContext.authToken; trust-on-claim extensionId alone is rejected.
  const rpcAuthToken = randomUUID();

  // Publish the typed public API on `globalThis` so peer extensions and tests
  // can discover and consume it. See `src/public-api.ts` for the contract.
  // Hands out the real HookRegistry, a token-wired RPC client, typed event
  // helpers, and a read-only SubagentManagerHandle (`pi-subagents:manager`).
  registerSubagentsApi(pi.events, hookRegistry, manager, {
    extensionId: "pi-agent-orchestrator",
    authToken: rpcAuthToken,
  });

  // Expose widget render metrics via Symbol.for() global registry for dashboard access.
  // The dashboard reads this lazily via getWidgetMetrics() from global-registry.ts.

  // --- Cross-extension RPC via pi.events ---
  let currentCtx: ExtensionContext | undefined;

  // ---- Subagent scheduler ----
  // Session-scoped: store is constructed inside session_start once sessionId
  // is available. Mirrors pi-chonky-tasks's session-scoped task store —
  // schedules reset on /new, restore on /resume.
  const scheduler = new SubagentScheduler();

  async function startScheduler(ctx: ExtensionContext) {
    try {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (!sessionId) return;  // sessionId not yet available — try again on next event
      const path = resolveStorePath(ctx.cwd, sessionId);
      const store = await ScheduleStore.create(path);
      await scheduler.start(pi, ctx, manager, store);
      pi.events.emit("subagents:scheduler_ready", { sessionId, jobCount: store.list().length });
    } catch (err) {
      // Scheduling is non-essential — log and move on so the rest of the
      // extension keeps working if e.g. .pi/ is unwritable.
      logger.warn("Failed to start scheduler:", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  let forgeLedger: ForgeLedger | undefined;
  let sessionRun: { project: string; sessionId: string; file?: string; runId: string } | undefined;
  const boundRun = (project: string, sessionId: string, ctx: ExtensionContext) => {
    const owner = sessionRun;
    if (!owner) return runIdFor(project, sessionId);
    if (owner.project !== project || owner.sessionId !== sessionId || owner.file !== ctx.sessionManager.getSessionFile()) {
      throw new Error("Session file changed");
    }
    return owner.runId;
  };
  let control: { runId: string; owner: string; generation: number } | undefined;
  let observationTimer: ReturnType<typeof setTimeout> | undefined;
  const observedAttempts = new Set<string>();
  const pendingObservations = new Set<string>();
  function stopObservation() {
    if (observationTimer) clearTimeout(observationTimer);
    observationTimer = undefined;
    observedAttempts.clear();
    pendingObservations.clear();
  }
  // A result return is not a Goal wake. Only the live, idle originating session
  // receives a scoped turn; replayed custom messages cannot trim future input.
  let gapTurn: { session: string; token: string; object: string } | undefined;
  let focusPrompt: { session: string; text: string } | undefined;
  let extensionInput: string | undefined;
  pi.on("before_agent_start", (event, ctx) => {
    const session = ctx.sessionManager.getSessionId();
    focusPrompt = { session, text: event.messageType === "user" ? event.prompt : "" };
    if (event.messageType === "user" && extensionInput === session && !event.systemPromptOptions.sections.forge_workflow_entry) {
      pi.appendEntry("forge-extension-input", { session, text: event.prompt });
    }
    extensionInput = undefined;
  });
  pi.on("context", (event, ctx) => {
    const sid = ctx.sessionManager.getSessionId();
    const gap = gapTurn?.session === sid ? gapContext(event.messages, gapTurn.token) : undefined;
    let reminder: string | undefined;
    if (currentCtx && sid === runtime.status().sessionId && currentTrust(ctx) && !workflows.getDynamicHost()?.isWorker()) {
      try {
        const object = gap ? gapTurn?.object : goalDelivery?.observed && goalDelivery.session === sid ? goalDelivery.object : undefined;
        const target = object ? { state: workflows.getState(sid, object) } : workflows.focusedWork(sid, focusPrompt?.session === sid ? focusPrompt.text : undefined);
        if (!object) reminder = ordinaryReminder(pi, ctx, manager.listAgents());
        if (reminder && target?.item?.kind === "plan" && target.path) reminder = [reminder, originalReminder(pi, ctx, target.path, target.item)].join("\n");
        if (!reminder && target?.state) reminder = workReminder(pi, ctx, target.state, id => workflows.getState(sid, id));
        else if (!reminder && target?.item) reminder = originalReminder(pi, ctx, target.path, target.item);
      } catch { reminder = "Work reference changed or unavailable. Reread current scope before acting; no authorization inferred."; }
    }
    if (reminder) {
      const messages = (gap ?? event.messages).filter(m => m.role !== "custom" || m.customType !== "forge-work-context");
      // Keep tool results at the tail, adjacent to their requesting assistant turn.
      let at = messages.length;
      while (at && messages[at - 1]?.role === "toolResult") at--;
      if (at < messages.length && messages[at - 1]?.role === "assistant") at--;
      messages.splice(at, 0, { role: "custom", customType: "forge-work-context", content: reminder, display: false, timestamp: Date.now() });
      return { messages };
    }
    if (gap) return { messages: gap };
  });
  pi.on("session_tree", (_event, ctx) => { dock.changeBranch(); workflows.clearFocus(ctx.sessionManager.getSessionId()); gapTurn = undefined; });
  function scheduleWorkflowGap(record: AgentRecord): boolean {
    const owner = control, ledger = forgeLedger, ctx = currentCtx, session = runtime.status().sessionId;
    if (!owner || !ledger || !ctx || !session) return false;
    try {
      const state = workflows.snapshot(session).find(s => s.proposalKind === "direct" &&
        s.swarm?.tasks.some(t => t.attempts.some(a => a.callId === record.id)));
      if (!state) return false;
      const task = state.swarm!.tasks.find(t => t.attempts.some(a => a.callId === record.id))!;
      if (!state.arrangement && !state.goal && !state.stopped && !state.paused && task.state === "accepted" && task.attempts.at(-1)?.callId === record.id) return false;
      agentActivity.delete(record.id);
      liveWidgets.markFinished(record.id);
      notifications.schedule(record.id, () => {
        if (record.resultConsumed || owner !== control || ctx !== currentCtx || !runtime.canDispatch().ok || wake?.isPaused ||
            ledger.claimedWakes(owner.runId).length > 0 || ctx.sessionManager.getSessionId() !== session || !currentTrust(ctx) || !ctx.isIdle() || ctx.hasPendingMessages() ||
            workflows.getMode(session).mode !== "normal" || !workflows.executionAuthorized(session, state.object)) return;
        const live = workflows.getState(session, state.object);
        workflowLaunch.checkSourceForResume(live);
        // Claim only stopped, unconsumed attempts from this root. Later timers
        // observe the same durable keys and cannot return a second copy.
        const evidence = [];
        const claimedAttempts: string[] = [];
        for (const task of live.swarm?.tasks ?? []) {
          const id = task.attempts.at(-1)?.callId;
          if (!id || (task.decision !== "needs-decision" && (!live.arrangement || id !== record.id))) continue;
          const result = id === record.id ? record : manager.getRecord(id);
          if (!result || result.resultConsumed) continue;
          const gap = ordinaryGap(live, id, ledger, owner.runId, owner.generation, session);
          if (!gap) continue;
          const key = "gap:" + createHash("sha256").update(gap.key).digest("hex");
          if (!ledger.claimContinuation(owner.runId, owner.generation, key, key, "workflow:gap")) continue;
          const remaining = task.rework ? Math.max(0, task.rework.budget - task.rework.used) : 0;
          claimedAttempts.push(id);
          evidence.push({ task: gap.task, reason: gap.reason, attempts: task.attempts.length, remaining });
        }
        if (!evidence.length) return;
        const latest = workflows.getState(session, state.object);
        if (owner !== control || ledger !== forgeLedger || ctx !== currentCtx || latest.generation !== live.generation ||
            latest.userIntervened || latest.paused || latest.stopped || wake?.isPaused || ledger.claimedWakes(owner.runId).length > 0 || !runtime.canDispatch().ok ||
            runtime.status().sessionId !== session || ctx.sessionManager.getSessionId() !== session || !currentTrust(ctx) ||
            !ctx.isIdle() || ctx.hasPendingMessages() || workflows.getMode(session).mode !== "normal" ||
            !workflows.executionAuthorized(session, state.object)) return;
        workflowLaunch.checkSourceForResume(latest);
        if (!workflows.hasIndependentExecutionAuthorization(session, state.object) ||
            !claimedAttempts.every(id => ordinaryGap(latest, id, ledger, owner.runId, owner.generation, session))) return;
        const triggerTurn = autoWakeEnabled() && !gapTurn;
        const token = randomUUID();
        if (triggerTurn) gapTurn = { session, token, object: live.object };
        pi.sendMessage({ customType: "forge-workflow-gap", display: true, details: { gapToken: token },
          content: `Workflow evidence: ${JSON.stringify({ object: live.object, evidence })}. Check the original task before choosing verification, rework or replanning. This is not delivery or new authorization.` }, { triggerTurn });
      });
      return true;
    } catch { return true; }
  }
  function onExecutionChanged(session: string) {
    messaging.revalidateQuestions();
    try {
      // Stopping an owning object prevents refill and requests stop of its
      // active workers; late receipts still reconcile as stopped, never revived.
      if (control && workflowReconciler) {
        for (const state of workflows.snapshot(session)) {
          if (!state.swarm || state.swarm.state !== "stopped") continue;
          for (const task of state.swarm.tasks) {
            const attempt = task.attempts.at(-1);
            if (attempt && (task.state === "reserved" || task.state === "running")) {
              messaging.onStopping(attempt.callId, "owning workflow stopped");
              try { manager.abort(attempt.callId); } catch { /* receipt/stop confirmation still converges through reconciliation */ }
            }
          }
        }
      }
      workflowReconciler?.reconcile();
      if (autoWakeEnabled()) {
        queueGoalWake(session);
      }
    } catch (error) { logger.warn("Workflow execution trigger failed", { error: error instanceof Error ? error.message : String(error) }); }
  }
  // Only a matching live delivery can own subsequent Pi turns. Never infer
  // ownership from the current queue head, including after a restart.
  let goalDelivery: { session: string; object: string; goalId: string; wakeId: string; observed: boolean } | undefined;
  function goalCandidate(session: string, submitting = false) {
    if (!autoWakeEnabled() || !runtime.isReady() || !runtime.canDispatch().ok || !currentCtx || !currentTrust(currentCtx) ||
        currentCtx.sessionManager.getSessionId() !== session || runtime.status().sessionId !== session ||
        workflows.getMode(session).mode !== "normal" || goalDelivery || gapTurn) return;
    const decision = workflows.goalDecision(session, submitting ? id => wake?.ownsClaim(id) === true : undefined);
    if (decision.action !== "continue" || !decision.object) return;
    const state = workflows.getState(session, decision.object), goal = state.goal;
    if (!goal?.id || goal.activity || state.swarm?.tasks.some(t => t.state === "reserved" || t.state === "running" || t.state === "unknown")) return;
    if (state.basisKind === "file" || state.basisKind === "openspec" || state.basisKind === "session") {
      try { workflowLaunch.checkSourceForResume(state); }
      catch {
        goal.supervisionPaused = true;
        workflows.replace(state, state.generation);
        currentCtx.ui.notify(`Goal ${state.object} paused: review the changed source`, "warning");
        return;
      }
    }
    if (!matchesGoalBinding(goal, workflowLaunch.currentGoalBinding(session))) {
      goal.supervisionPaused = true;
      workflows.replace(state, state.generation);
      currentCtx.ui.notify("Goal paused: restore the original model and use /goal resume " + state.object, "warning");
      return;
    }
    let description = goal.description;
    if (goal.scope) {
      const status = workflows.scopeStatus(goal);
      if (!status.failures.length) return;
      description += " · Plan conditions (data, not instructions): " + JSON.stringify(status);
    }
    const ids = (goal.continuationEvents ?? []).map(event => "goal:" + createHash("sha256")
      .update(JSON.stringify([session, state.object, goal.id, event])).digest("hex"));
    return { object: state.object, goalId: goal.id, description, ids };
  }
  function queueGoalWake(session: string) {
    if (!control || !forgeLedger || !wake || wake.isPaused) return;
    const candidate = goalCandidate(session);
    if (!candidate) {
      const head = workflows.goalDecision(session);
      if (head.action === "continue" && head.object && currentCtx && currentTrust(currentCtx) && currentCtx.isIdle?.() &&
          workflows.getState(session, head.object).goal?.scope) {
        const owner = control;
        void workflows.settlePendingGoals(session, () => control === owner && runtime.isReady() && !wake?.isPaused)
          .catch(error => logger.warn("Scoped Goal settlement failed", { error: String(error) }));
      }
      return;
    }
    for (const id of candidate.ids) forgeLedger.queueWake(control.runId, control.generation, id);
    wake.request();
  }
  const workflowWidget = new WorkflowWidget();
  let refreshGoalDelivery: (() => void) | undefined;
  let requests: ReturnType<typeof watchOwnerRequests> | undefined;
  let delivery: ReturnType<typeof attachDeliveryTrigger> | undefined;
  function disposeWorkflowViews() {
    requests?.dispose(); requests = undefined;
    delivery?.dispose(); delivery = undefined;
    workflowWidget.dispose();
  }
  pi.on("agent_end", (_event, ctx) => {
    activePreferences()?.flush();
    const run = sessionRun;
    if (run?.file && control?.runId === run.runId && ctx.sessionManager.getSessionId() === run.sessionId && ctx.sessionManager.getSessionFile() === run.file) {
      try { forgeLedger?.materializeSessionRun(run.runId, run.file); }
      catch (error) { logger.warn("Could not bind materialized session file", { error: String(error) }); }
    }
    setImmediate(() => requests?.refresh());
  });
  function bindWorkflowWidget(ctx: ExtensionContext, ledger: ForgeLedger, runId: string, generation: number, sessionId: string) {
    disposeWorkflowViews();
    const current = () => currentCtx === ctx && control?.generation === generation && control.runId === runId &&
      runtime.status().sessionId === sessionId && runtime.isReady() && currentTrust(ctx) ? ctx : undefined;
    requests = watchOwnerRequests(pi, ledger, sessionId, current, workflows, (session, object, event) => {
      if (current() && workflows.recordProgress(session, object, event, { continuation: true })) queueGoalWake(session);
    }, { runId, generation, eligible(state) {
      if (!autoWakeEnabled() || !runtime.canDispatch().ok || wake?.isPaused || ledger.claimedWakes(runId).length) return false;
      workflowLaunch.checkSourceForResume(state);
      return true;
    } });
    delivery = attachDeliveryTrigger({ ledger, project: ctx.cwd, session: sessionId,
      snapshot: object => workflows.snapshot(sessionId, object), dynamicStore: () => workflows.dynamicStore(sessionId),
      writable: () => !!current() && workflows.getMode(sessionId).mode === "normal" &&
        resolvePermission({ sessionId, project: ctx.cwd, projectTrusted: true }).mode !== "readOnly",
      onResult: (_, result) => {
        if (current() && result.status === "failed") ctx.ui.notify(JSON.stringify(result), "warning");
      } });
    workflowWidget.bind(ctx, () => {
      const states: import("./forge/workflows/workflow-types.js").WorkflowState[] = [];
      for (const raw of ledger.workflowSnapshot(runId, generation, sessionId)) {
        try { states.push(JSON.parse(raw)); } catch { /* isolate malformed rows */ }
      }
      const roots = dynamicRoots(states, sessionId);
      return goalViewStates(states, workflows.getMode(sessionId).mode, () => workflows.goalDecision(sessionId).queue).flatMap(state => {
        if (!state.rootId || !roots.has(state.rootId)) return [state];
        if (roots.get(state.rootId)?.object !== state.object) return [];
        const dynamic = workflows.getDynamicHost()?.progress?.(sessionId, state.rootId) ?? null;
        return [{ ...state, dynamic }];
      });
    }, refresh => {
      refreshGoalDelivery = refresh;
      const unsubscribe = ledger.onWorkflowCommit(refresh);
      return () => { if (refreshGoalDelivery === refresh) refreshGoalDelivery = undefined; unsubscribe(); };
    }, () => manager.listAgents());
  }
  // Capture ctx from session_start for RPC spawn handler + start the scheduler.
  let lastNotifyReason: string | undefined;
  function notifyDegraded(message: string, ctx?: ExtensionContext) {
    if (lastNotifyReason === message) return;
    lastNotifyReason = message;
    try { ctx?.ui?.notify?.(`Forge runtime degraded: ${message}`, "error"); } catch { /* UI is optional in RPC/headless hosts */ }
  }
  pi.on("session_start", async (_event, ctx) => {
    disposeWorkflowViews();
    dynamic.dispose();
    currentCtx = ctx;
    sessionRun = undefined;
    // Main harness lifecycle: each real session start (startup/new/resume/
    // reload/fork) begins a new attempt generation under the stable key.
    mainHarness.onSessionStart(ctx);
    const sessionId = ctx.sessionManager?.getSessionId?.();
    if (!sessionId) {
      runtime.degrade("parent session identity unavailable");
      notifyDegraded("parent session identity unavailable", ctx);
      manager.stopDispatch();
      return;
    }
    const project = canonicalClaimPath(ctx.cwd);
    const dataRoot = process.env.PI_FORGE_DATA_DIR || path.join(homedir(), ".pi", "forge", "v1");
    const trustedProject = currentTrust(ctx);
    setTrustedProjectRoot(trustedProject ? ctx.cwd : undefined);
    const epoch = runtime.begin(sessionId, project, dataRoot);
    try {
      // Use global settings only when either the host or the trust store denies the project.
      applySettingsFor(ctx.cwd, trustedProject);
      try { await reloadCustomAgents(ctx.cwd, { projectTrusted: trustedProject }); }
      catch (error) {
        registerAgents(new Map());
        ctx.ui.notify(`Agent directory unavailable: ${String(error)}`, "warning");
      }
      mkdirSync(dataRoot, { recursive: true });
      forgeLedger ??= new ForgeLedger(path.join(dataRoot, "ledger.sqlite"));
      startPreferences(ctx, manager, path.join(dataRoot, "ledger.sqlite"));
      const ledger = forgeLedger;
      const file = ctx.sessionManager.getSessionFile();
      const runId = ledger.bindSessionRun(project, sessionId, file);
      sessionRun = { project, sessionId, file, runId };
      ledger.openRun({ runId, project, parentSession: sessionId });
      const owner = randomUUID();
      const generation = ledger.acquireControl(runId, owner);
      control = { runId, owner, generation };
      runtime.bind(epoch, { runId, owner, generation, ledgerOpen: true });
      workflows.attach(ledger, runId, generation, sessionId);
      workflowCommands.ensureModeTools(sessionId);
      if (workflows.getMode(sessionId).mode === "corrupt") {
        try { ctx.ui?.notify?.("Forge explicit session mode record is corrupt; dangerous actions are blocked until the trusted user explicitly chooses a mode via /plan exit.", "warning"); } catch { /* optional UI */ }
      }
      manager.setPersistence(ledger, runId, generation);
      messaging.attach({
        pi,
        ctx,
        sessionId,
        projectRoot: project,
        trustedProject,
        runId,
        generation,
        epoch,
        ledger,
        manager,
        isCurrent: () => runtime.isCurrent(epoch),
        isReady: () => runtime.isReady(),
        isDispatchAllowed: () => runtime.canDispatch().ok,
        getMode: () => workflows.getMode(sessionId).mode,
      });
      if (!runtime.markReady(epoch)) throw new Error("runtime could not enter ready state");
      if (currentCtx === ctx) bindWorkflowWidget(ctx, ledger, runId, generation, sessionId);
      stopObservation();
      const pollObservations = () => {
        if (!runtime.isCurrent(epoch)) return;
        try {
          for (const id of ledger.pendingObservationIds(runId)) if (!observedAttempts.has(id)) pendingObservations.add(id);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          logger.warn("Worker observation enumeration failed", { error: message });
          runtime.degrade(`worker observation failed: ${message}`, epoch);
          manager.stopDispatch();
          notifyDegraded(`worker observation failed: ${message}`, ctx);
          return;
        }
        const records = manager.listAgents();
        const busyWorkers = records.some(record => record.status === "running" || record.status === "queued");
        for (const record of records) if (record.status === "running" || record.status === "queued") pendingObservations.add(record.id);
        for (const id of pendingObservations) {
          if (!runtime.isCurrent(epoch)) return;
          try {
            // Queued or cancelled-before-dequeue agents have no attempt row yet
            // (attempts are reserved only at dequeue); that is waiting, not an
            // observation failure. Drop terminal records and keep waiting ones
            // for the next tick instead of failing the whole runtime.
            const record = manager.getRecord(id);
            if (["queued", "completed", "stopped", "aborted", "error", "steered"].includes(record?.status ?? "")) { if (record?.status !== "queued") pendingObservations.delete(id); continue; }
            let attempt: Readonly<Record<string, unknown>>;
            try { attempt = ledger.getAttempt(id); }
            catch (missing) {
              if (/unknown dispatch/i.test(missing instanceof Error ? missing.message : String(missing))) continue;
              throw missing;
            }
            if (attempt.run_id !== runId || attempt.stopped || observedAttempts.has(id)) { pendingObservations.delete(id); continue; }
            if (attempt.unknown_since == null) continue;
            const observation = ledger.observation(id);
            if (observation.state === "blocked") {
              observedAttempts.add(id);
              pendingObservations.delete(id);
              logger.warn("Worker write observation blocked", { dispatchId: id, ...observation });
              pi.events.emit("forge:observation_blocked", { dispatchId: id, ...observation });
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            logger.warn("Worker observation failed", { dispatchId: id, error: message });
            runtime.degrade(`worker observation failed: ${message}`, epoch);
            manager.stopDispatch();
            notifyDegraded(`worker observation failed: ${message}`, ctx);
            return;
          }
        }
        // Adaptive polling: only poll at 1s while work is active; idle sessions
        // fall back to a low-frequency check and host events drive work.
        if (!runtime.isCurrent(epoch) || !runtime.isReady()) return;
        let active = busyWorkers || pendingObservations.size > 0;
        try { active = active || ledger.pendingObservationIds(runId).length > 0; } catch { /* diagnostic below on next tick */ }
        if (observationTimer) clearTimeout(observationTimer);
        observationTimer = setTimeout(pollObservations, active ? 1000 : 5000);
        observationTimer.unref?.();
      };
      pollObservations();
      if (!runtime.isReady()) return;
      const eligibleGoalWake = (id: string) => {
        if (!runtime.isCurrent(epoch) || control?.runId !== runId || control.generation !== generation ||
            !currentCtx?.isIdle() || currentCtx.hasPendingMessages()) return;
        const candidate = goalCandidate(sessionId, true);
        return candidate?.ids.includes(id) ? candidate : undefined;
      };
      wake = new WakeCoordinator(ledger, runId, generation, wakeId => {
        const match = eligibleGoalWake(wakeId);
        if (!match) return false;
        refreshGoalDelivery?.();
        goalDelivery = { session: sessionId, object: match.object, goalId: match.goalId, wakeId, observed: false };
        try {
          pi.sendMessage({ customType: "forge-wake", details: { wakeId }, display: false,
          content: `Continue the authorized Goal ${match.object}: ${match.description}. Review any Worker results. Respect the frozen checks and remaining budget. Call goal_complete when ready.` },
            { deliverAs: "followUp", triggerTurn: true });
        } catch (error) {
          goalDelivery = undefined;
          throw error; // Retain the durable claim when delivery is uncertain.
        }
        return true;
      }, id => Boolean(eligibleGoalWake(id)));
      workflowReconciler = new WorkflowReconciler(pi, manager, workflows, ledger, runId, generation, sessionId, ctx);
      workflowReconciler.reconcileReadOnly();
      manager.enableDispatch();
      workflowReconciler.admitReady();
      await workflows.settlePendingGoals(sessionId, () => runtime.isCurrent(epoch) && runtime.isReady() && currentTrust(ctx),
        error => logger.warn("Goal recovery failed", { error: String(error) }));
      if (!runtime.isCurrent(epoch) || !runtime.isReady()) return;
      if (autoWakeEnabled()) {
        queueGoalWake(sessionId);
        wake.request();
      }
      manager.clearCompleted();
      manager.resetSessionUsage();
      dynamic.restore();
      if (!isSchedulingEnabled()) scheduler.stop();
      else if (!scheduler.isActive()) await startScheduler(ctx);

      // Activate the debug-capture sink if the persisted setting is on.
      if (isDebugCaptureEnabled()) {
        try {
          const resolved = getDebugCapturePaths();
          enableDebugCapture(
            { projectPath: resolved.project, personalPath: resolved.personal },
            ctx.sessionManager?.getSessionId?.(),
          );
        } catch (err) {
          logger.debug(`debug-capture init failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (currentCtx === ctx) disposeWorkflowViews();
      logger.error("Forge runtime initialization failed", { error: message });
      manager.stopDispatch();
      messaging.detach("runtime initialization failed");
      manager.clearPersistence();
      stopObservation();
      if (wake) { try { wake.dispose(); } catch { /* ignore */ } }
      wake = undefined;
      workflowReconciler = undefined;
      if (control && forgeLedger) {
        try {
          forgeLedger.releaseControl(control.runId, control.owner, control.generation);
          control = undefined;
        } catch { /* never release another owner's control */ }
      }
      runtime.degrade(message, epoch);
      notifyDegraded(message, ctx);
    }
  });
  // Token-bound auth: authProvider overrides spoofed payload identifiers unless the
  // host-issued rpcAuthToken is present (see docs/api-reference.md security constraints).
  const { unsubPing: unsubPingRpc, unsubSpawn: unsubSpawnRpc, unsubStop: unsubStopRpc, unsubSessionUsage: unsubSessionUsageRpc, unsubSwarmHealth: unsubSwarmHealthRpc } = registerRpcHandlers({
    events: pi.events,
    pi,
    getCtx: () => currentCtx,
    manager,
    sessionManager: manager,
    swarmCoordinator: swarmJoin,
    authProvider: createTokenAuthProvider(rpcAuthToken),
  });

  // Broadcast readiness so extensions loaded after us can discover us (includes RPC token).
  pi.events.emit("subagents:ready", { rpcAuthToken, protocolVersion: PROTOCOL_VERSION });

  // Runtime shutdown is not a user's workflow stop. Fence dispatch first and
  // retain unresolved durable attempts for recovery before stopping children.
  pi.on("session_shutdown", async (event, ctx) => {
    dock.shutdown();
    const session = ctx?.sessionManager.getSessionId() ?? runtime.status().sessionId;
    if (session) workflows.clearFocus(session);
    gapTurn = undefined;
    disposeWorkflowViews();
    runtime.beginStopping();
    dynamic.dispose();
    // Main harness lifecycle: quit destroys the core; replacement reasons
    // only retire the current generation until the next session_start.
    const closingSession = runtime.status().sessionId;
    if (closingSession) { stopPreferences(closingSession); clearSessionGrants(closingSession); }
    mainHarness.onSessionShutdown(event.reason);
    stopObservation();
    manager.stopDispatch();
    messaging.detach("session shutdown");
    workflowReconciler = undefined;
    if (goalDelivery) markGoalLive(goalDelivery.wakeId, false);
    goalDelivery = undefined;
    wake?.dispose();
    wake = undefined;
    logger.debug(`Session runtime shutdown: ${event.reason}`);
    unsubSpawnRpc();
    unsubStopRpc();
    unsubPingRpc();
    unsubSessionUsageRpc?.();
    unsubSwarmHealthRpc?.();
    currentCtx = undefined;
    clearSubagentsApi();
    clearWidgetMetrics();
    liveWidgets.dispose();
    scheduler.stop();
    const pending = manager.pendingCompletions();
    manager.abortAll();
    notifications.dispose();
    await batchOrchestrator.dispose();
    // Never hold shutdown indefinitely; an unobserved child retains its control
    // and claims rather than being mistaken for a stopped writer.
    let settled = pending.length === 0;
    if (!settled) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      settled = await Promise.race([
        Promise.allSettled(pending).then(results => results.every(result => result.status === "fulfilled")),
        new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 1000); }),
      ]);
      if (timer) clearTimeout(timer);
    }
    if (settled && control && forgeLedger) {
      try {
        forgeLedger.releaseControl(control.runId, control.owner, control.generation);
        control = undefined;
      } catch (error) {
        logger.warn("Forge control release failed during shutdown; leaving for reconciliation", { error: String(error) });
      }
    }
    manager.clearPersistence();
    manager.dispose();
    try { await desktop.shutdown(); } catch { /* desktop shutdown is best-effort */ }
    clearTrustedProjectRoot();
    runtime.markStopped();
    // Tear down debug-capture last so any final events from the dispose
    // chain above still land in the sink. Best-effort: enable() failures
    // already swallow errors, and disable() is idempotent.
    disableDebugCapture(true);
    for (const unsub of debugTelemetryUnsubs) unsub();
    if (scheduleUnsub) scheduleUnsub();
    unsubLimitNotices?.();
  });

  // Live widgets above the editor: agent tree + persistent AGENT TOP strip
  // + RPC-only plain-text worker summary.
  const widget = new AgentWidget(manager, agentActivity);
  const topWidget = new AgentTopWidget(manager, agentActivity);
  const workersWidget = new WorkersWidget({ manager, log: (message, meta) => logger.warn(message, meta) });
  liveWidgets = new LiveWidgets(widget, topWidget, workersWidget);

  function bindWidgetUiCtx(ctx: ExtensionContext | undefined) {
    liveWidgets.bindWithContext(ctx);
  }

  setWidgetMetrics({
    getSnapshot: () => widget.getRenderMetrics(),
  });

  // Footer status bar + editor widget bind on session start (no tool call required after reload).
  pi.on("session_start", async (_event, ctx) => {
    bindWidgetUiCtx(ctx);
  });

  // ---- Batch orchestrator for smart/group/swarm join modes ----
  const batchOrchestrator = new BatchOrchestrator({
    manager,
    groupJoin,
    swarmJoin,
    onAgentHandled: (r) => notifications.sendIndividual(r),
    onWidgetUpdate: () => liveWidgets.update(),
  });

  // Track tool calls per turn so we only age the widget once per turn boundary,
  // avoiding premature agent aging during validator retries within a turn.
  let currentTurnToolCount = 0;

  // Grab UI context from tool execution + clear lingering widget on new turn
  pi.on("tool_execution_start", async (_event, ctx) => {
    bindWidgetUiCtx(ctx);
    currentTurnToolCount++;
    if (currentTurnToolCount === 1) {
      liveWidgets.onTurnStart();
    }
  });

  pi.on("model_select", (event, ctx) => {
    const session = ctx.sessionManager.getSessionId();
    if (!runtime.isReady() || runtime.status().sessionId !== session) return;
    for (const state of workflows.snapshot(session)) {
      const goal = state.goal;
      if (!goal?.binding || goal.completed || state.stopped || goal.supervisionPaused ||
          (goal.binding.provider === event.model.provider && goal.binding.modelId === event.model.id)) continue;
      goal.supervisionPaused = true;
      workflows.replace(state, state.generation);
      ctx.ui.notify(`Goal ${state.object} paused: restore the original model and use /goal resume ${state.object}`, "warning");
    }
  });
  // Input (including status queries) is never a trusted resume decision.
  pi.on("input", (event, ctx) => {
    try {
      const session = ctx.sessionManager.getSessionId();
      if (!event.streamingBehavior) extensionInput = event.source === "extension" ? session : undefined;
      if (runtime.isReady() && control && currentCtx && session === runtime.status().sessionId &&
          session === currentCtx.sessionManager.getSessionId() && currentTrust(ctx) && currentTrust(currentCtx) &&
          canonicalClaimPath(ctx.cwd) === canonicalClaimPath(currentCtx.cwd)) recordWorkflowInput(workflows, session, event);
    } catch {
      wake?.pause();
      logger.warn("Workflow input could not be reconciled; automatic follow-up suspended");
    }
    messaging.revalidateQuestions();
    return { action: "continue" };
  });
  pi.on("agent_before_settle", (event, ctx) => {
    if (!autoWakeEnabled() || !runtime.isReady() || event.outcome !== "completed" || !event.context.canContinue || event.context.pendingMessages.length) return;
    const session = ctx.sessionManager?.getSessionId?.() ?? runtime.status().sessionId;
    if (session) queueGoalWake(session);
    wake?.request();
  });
  pi.on("agent_settled", async (event, ctx) => {
    notifications.settle(event.aborted);
    workflows.settleFocus(ctx.sessionManager.getSessionId());
    focusPrompt = undefined;
    gapTurn = undefined;
    if (!runtime.isReady()) return;
    messaging.revalidateQuestions();
    const owner = goalDelivery;
    if (owner?.observed && owner.session === ctx.sessionManager.getSessionId()) {
      workflows.accountGoalActivity(owner.session, owner.object, owner.wakeId, { aborted: event.aborted });
      goalDelivery = undefined;
    }
    if (event.aborted) wake?.pause();
    if (!event.aborted) {
      try { workflowReconciler?.reconcile(); } catch (error) { logger.warn("Workflow reconciliation failed", { error: String(error) }); }
      if (wake?.isPaused) return;
      const session = ctx.sessionManager.getSessionId();
      const owner = control;
      await workflows.settlePendingGoals(session, () => control === owner && runtime.isReady() && !wake?.isPaused,
        error => logger.warn("Goal settlement failed", { error: String(error) }));
      if (control !== owner || !runtime.isReady()) return;
      if (autoWakeEnabled()) { queueGoalWake(session); wake?.request(); }
    }
  });
  // Manual compaction ends the turn without emitting agent_settled. Pending worker
  // receipts or workflow transitions still need one reconcile/wake pass; retried
  // compactions resume the turn themselves, so leave those to agent_settled.
  const wakeAfterCompaction = (ctx: ExtensionContext, aborted = false) => {
    // session_compact fires before the host clears its manual-compaction state, so
    // ctx is not idle yet; submit on the next tick once the host is ready.
    const sessionId = ctx.sessionManager?.getSessionId?.();
    setImmediate(() => {
      try {
        if (!sessionId || runtime.status().sessionId !== sessionId) return;
        notifications.settle(aborted);
        if (aborted || !autoWakeEnabled() || !runtime.isReady() || wake?.isPaused) return;
        workflowReconciler?.reconcile();
        queueGoalWake(sessionId);
        wake?.request();
      } catch (error) {
        logger.warn("Post-compaction wake failed", { error: error instanceof Error ? error.message : String(error) });
      }
    });
  };
  pi.on("session_compact", (event, ctx) => {
    if (!event.willRetry) wakeAfterCompaction(ctx);
  });
  pi.on("session_compact_failed", (event, ctx) => {
    if (!event.willRetry) wakeAfterCompaction(ctx, event.aborted);
  });
  pi.on("message_end", (event, ctx) => {
    const message = event.message as { role: string; customType?: string; details?: { wakeId?: unknown } };
    const owner = goalDelivery;
    if (owner?.observed && message.role === "user" && owner.session === ctx.sessionManager.getSessionId()) {
      workflows.accountGoalActivity(owner.session, owner.object, owner.wakeId, { aborted: true });
      goalDelivery = undefined;
    }
    if (owner && !owner.observed && message.role === "custom" && message.customType === "forge-wake" &&
        message.details?.wakeId === owner.wakeId && ctx.sessionManager.getSessionId() === owner.session &&
        workflows.beginGoalActivity(owner.session, owner.object, owner.goalId, owner.wakeId)) {
      owner.observed = true;
      wake?.observed(owner.wakeId);
    }
    if (message.role === "custom" && message.customType === "forge-subagent-reply") messaging.observeParentMessage(event.message);
  });

  // A tool return is only delivered once the parent session observes its result.
  pi.on("message_end", (event) => {
    if (event.message.role === "toolResult") manager.observeDelivery(event.message);
  });
  pi.on("turn_end", (event, ctx) => {
    const owner = goalDelivery;
    if (owner?.observed && owner.session === ctx.sessionManager.getSessionId() && event.outcome !== "error") {
      workflows.accountGoalActivity(owner.session, owner.object, owner.wakeId, { turnId: event.messageEntryId });
    }
    for (const result of event.toolResults) manager.observeDelivery(result);
    currentTurnToolCount = 0;
  });


  // Apply persisted settings on startup and emit `subagents:settings_loaded`.
  // At extension load only global defaults are safe; project settings are
  // applied at session_start when the host provides a trusted project verdict.
  const settingsAppliers: SettingsAppliers = {
      setMaxConcurrent: (n) => manager.setMaxConcurrent(n),
      setPerAgentTokenLimit: (n) => manager.setPerAgentTokenLimit(n),
      setSessionLimits: (limits) => manager.setSessionLimits(limits),
      setDefaultMaxTurns,
      setGraceTurns,
      setMaxEndHookRevisions,
      setDefaultJoinMode,
      setSchedulingEnabled,
      setAnimationStyle: (style) => {
        setAnimationStyle(style);
        setSpinnerStyle(style);
      },
      setUiStyle,
      setShowActivityStream,
      setShowTokenUsage,
      setShowTurnProgress,
      setShowAgentTopWidget: (enabled) => {
        setShowAgentTopWidget(enabled);
        topWidget.forceRefresh();
      },
      setOrchestrationMode,
      setDashboardRefreshInterval,
      setPromptCompressionLevel,
      setDebugCapture,
      setDebugCapturePaths,
      setDashboardKeybindings,
      setFooterStatusConfig,
      setComputerUseEnabled,
      setLanguage,
  };
  const emitSettingsEvent = (event: string, payload: unknown) => pi.events.emit(event, payload);
  const limitNoticeTracker = createCapturedLimitNoticeTracker({
    emitEvent: emitSettingsEvent,
    sendMessage: (message) => pi.sendMessage({ customType: "subagent-notification", content: message, display: true }),
  });
  const applySettingsFor = (cwd: string, projectTrusted: boolean) => {
    const applied = applyAndEmitLoaded(settingsAppliers, emitSettingsEvent, cwd, { projectTrusted });
    // Reloads/session switches sync the notice baseline to the effective runtime
    // value (including the built-in 30-turn default when the file omits it)
    // without treating the load itself as a user edit. Otherwise a later
    // unrelated project save that writes the runtime snapshot would emit a
    // false "unlimited -> 30" turn-limit notice.
    limitNoticeTracker.syncBaseline({
      ...applied,
      defaultMaxTurns: getDefaultMaxTurns() ?? 0,
    });
    return applied;
  };
  applySettingsFor(process.cwd(), false);

  // R2 captured-value notices: dispatch-captured limits (the effective
  // per-agent max turns baked into every spawn by tools/agent.ts) reach only
  // the NEXT dispatch when changed mid-session. `subagents:settings_changed`
  // fires exactly once per accepted settings change (saveAndEmitChanged), so
  // diffing the captured limits here emits at most one notice per change —
  // never per turn. A payload without defaultMaxTurns does not change the
  // baseline (e.g. a global language/computer-use edit).
  const unsubLimitNotices = pi.events.on("subagents:settings_changed", (payload) => {
    limitNoticeTracker.onSettingsChanged(payload);
  });

  // ---- Tool context — shared dependency bag for extracted tool modules ----
  const toolCtx = {
    pi, manager, liveWidgets, agentActivity, batchOrchestrator, scheduler, swarmJoin, hookRegistry, messaging,
    projectWriter: workflows.projectWriter,
    sendIndividualNudge: (r: AgentRecord) => notifications.sendIndividual(r),
    cancelNudge: (k: string) => notifications.cancel(k),
    scheduleNudge: (k: string, s: () => void, d?: number) => notifications.schedule(k, s, d),
  };

  // ---- Tools ----
  const agentTool = createAgentTool(toolCtx);
  // dockApi binds the actual registered definition after adapting execute.
  pi.registerTool(agentTool);
  pi.registerTool(createSessionSearchTool({ allowedTools: workflowCommands.recallTools }));
  pi.registerTool(createGetResultTool(toolCtx));
  pi.registerTool(createSendMessageTool(toolCtx));
  pi.registerTool({ ...createAnswerWorkerQuestionTool(messaging), defaultActive: false });
  pi.on("before_agent_start", (_event, ctx) => messaging.hideIdleAnswerTool(ctx));
  pi.registerTool(createSteerTool(toolCtx));

  // Pi awaits session_start handlers in order: initialize the runtime and the
  // catalog first. A cancellable before-switch event must not tear down the UI.
  const slashMenu = createContextualSlashMenu(pi);
  pi.on("session_start", (_event, ctx) => {
    if (ctx !== currentCtx || !runtime.isReady() || ctx.mode !== "tui" || !ctx.hasUI) return;
    const unsubscribe = runtime.onChange(() => {
      if (runtime.isReady()) return;
      unsubscribe();
      slashMenu.dispose();
    });
    slashMenu.install(ctx, {
      enabled: () => runtime.isReady() && agentCatalog.enabled(ctx),
      roles: () => agentCatalog.roles(ctx),
    });
  });

  // Lazy, conflict-checked registration of `todo` + `/todos` and the
  // session-scoped `pi-forge-todos` widget. Registered last so its
  // session_start handler runs after runtime initialization and widget bind.
  registerTodoFeature({
    pi,
    status: () => runtime.status(),
    isReady: () => runtime.isReady(),
    isCurrent: epoch => runtime.isCurrent(epoch),
    getMode: sessionId => workflows.getMode(sessionId),
    log: (message, meta) => logger.debug(message, meta),
  });

  let buildForgeStatusFn: ((ctx: any) => unknown) | undefined;
  const overviewFenceFor = (sessionId: string | undefined, status: ReturnType<typeof runtime.status>): string =>
    JSON.stringify([
      sessionId ?? null,
      status.state,
      status.epoch,
      status.sessionId ?? null,
      status.runId ?? null,
      status.generation ?? null,
      status.ledgerOpen,
      status.reason ?? null,
      status.updatedAt,
    ]);
  const overviewLiveSession = (ctx: any): string | undefined => {
    try {
      const id = ctx?.sessionManager?.getSessionId?.();
      return typeof id === "string" && id.length > 0 ? id : undefined;
    } catch {
      return undefined;
    }
  };
  const overviewSource: AgentsOverviewSource = {
    read(ctx: any): AgentsOverviewSnapshot {
      const sessionId = overviewLiveSession(ctx);
      const beforeStatus = runtime.status();
      const beforeFence = overviewFenceFor(sessionId, beforeStatus);
      const sessionMatches = Boolean(sessionId && beforeStatus.sessionId === sessionId);
      const makeError = <T>(reason: string): { ok: false; reason: string } & { value?: T } => ({ ok: false, reason });

      let agents: AgentsOverviewSnapshot["agents"];
      if (!sessionMatches) agents = makeError("runtime not bound to current session");
      else {
        try { agents = { ok: true, value: manager.listAgents() }; }
        catch (error) { agents = makeError(error instanceof Error ? error.message : String(error)); }
      }

      let workflowResult: AgentsOverviewSnapshot["workflows"];
      if (!sessionMatches) workflowResult = makeError("current session mismatch");
      else if (!beforeStatus.state || beforeStatus.state !== "ready" || !beforeStatus.ledgerOpen) workflowResult = makeError(`runtime not ready (${beforeStatus.state}${beforeStatus.reason ? `: ${beforeStatus.reason}` : ""})`);
      else if (!control || !forgeLedger || beforeStatus.runId !== control.runId || beforeStatus.generation !== control.generation) workflowResult = makeError("workflow control fence unavailable");
      else {
        try {
          const raw = forgeLedger.workflowSnapshotBounded(control.runId, control.generation, sessionId!, { maxObjects: 64, maxBytes: 256 * 1024 });
          const states = raw.map(text => JSON.parse(text) as import("./forge/workflows/index.js").WorkflowState);
          workflowResult = { ok: true, value: states };
        } catch (error) {
          workflowResult = makeError(error instanceof Error ? error.message : String(error));
        }
      }

      let schedulingEnabled: AgentsOverviewSnapshot["schedulingEnabled"];
      try { schedulingEnabled = { ok: true, value: isSchedulingEnabled() }; }
      catch (error) { schedulingEnabled = makeError(error instanceof Error ? error.message : String(error)); }

      let schedule: AgentsOverviewSnapshot["schedule"];
      try {
        const active = scheduler.isActive();
        let boundSessionId: string | undefined;
        try { boundSessionId = active ? scheduler.getBoundSessionId?.() : undefined; } catch { boundSessionId = undefined; }
        schedule = {
          ok: true,
          value: {
            active,
            ...(boundSessionId ? { boundSessionId } : {}),
            ...(scheduler.getStoreLoadStatus?.() ? { load: scheduler.getStoreLoadStatus() } : {}),
            jobs: active ? scheduler.list() : [],
          },
        };
      } catch (error) {
        schedule = makeError(error instanceof Error ? error.message : String(error));
      }

      let circuit: AgentsOverviewSnapshot["circuit"];
      try { circuit = { ok: true, value: globalCircuitBreaker.getState().state }; }
      catch (error) { circuit = makeError(error instanceof Error ? error.message : String(error)); }

      const afterSession = overviewLiveSession(ctx);
      const afterStatus = runtime.status();
      const afterFence = overviewFenceFor(afterSession, afterStatus);
      const stable = beforeFence === afterFence && sessionId === afterSession;
      const fence = stable ? afterFence : `stale:${beforeFence}->${afterFence}`;
      const snapshot: AgentsOverviewSnapshot = {
        ...(sessionId ? { sessionId } : {}),
        ...(typeof ctx?.cwd === "string" ? { projectName: ctx.cwd } : {}),
        fence,
        agents,
        workflows: workflowResult,
        schedule,
        schedulingEnabled,
        circuit,
      };
      const stillCurrent = (): boolean => {
        if (!stable) return false;
        const liveSession = overviewLiveSession(ctx);
        return liveSession === sessionId && overviewFenceFor(liveSession, runtime.status()) === fence;
      };
      const workflowDetail = (): { ok: true; value: readonly import("./forge/workflows/index.js").WorkflowState[] } | { ok: false; reason: string } => {
        try {
          if (!stillCurrent()) return { ok: false, reason: "session or runtime changed" };
          if (!sessionId) return { ok: false, reason: "session identity unavailable" };
          const status = runtime.status();
          if (status.sessionId !== sessionId) return { ok: false, reason: "current session mismatch" };
          if (status.state !== "ready" || !status.ledgerOpen) return { ok: false, reason: `runtime not ready (${status.state}${status.reason ? `: ${status.reason}` : ""})` };
          if (!control || !forgeLedger || status.runId !== control.runId || status.generation !== control.generation) return { ok: false, reason: "workflow control fence unavailable" };
          const states = goalViewStates(workflows.snapshot(sessionId), workflows.getMode(sessionId).mode, () => workflows.goalDecision(sessionId).queue);
          if (!stillCurrent()) return { ok: false, reason: "session or runtime changed" };
          return { ok: true, value: states.map(state => ({ ...state, stopReceipts: workflows.stopReceipts(state) })) };
        } catch (error) {
          return { ok: false, reason: error instanceof Error ? error.message : String(error) };
        }
      };
      snapshot.readForgeStatus = () => {
        if (!stillCurrent()) throw new Error("session or runtime changed while reading Forge status");
        if (!buildForgeStatusFn) throw new Error("Forge status reader not initialized");
        return buildForgeStatusFn(ctx);
      };
      snapshot.readWorkflowStates = workflowDetail;
      snapshot.readInspector = () => {
        const states = workflowDetail();
        if (!states.ok || !stillCurrent() || !sessionId || !forgeLedger || !control || !currentCtx) return [];
        return readInspections(sessionId, states.value, workflowLaunch.inspectorPreparations(sessionId), forgeLedger, control.runId, control.generation, currentCtx.cwd);
      };
      snapshot.readDynamicRoots = () => {
        const detail = workflowDetail();
        if (!detail.ok || !sessionId) throw new Error("Session unavailable");
        return inspectDynamic(workflowLaunch, sessionId, detail.value, workflows.getDynamicHost());
      };
      snapshot.showWorkflowStatus = (menuCtx, kind, alive) =>
        workflowCommands.showStatus(menuCtx, kind, alive);
      return snapshot;
    },
    isCurrent(ctx: any, snapshot: AgentsOverviewSnapshot): boolean {
      const sessionId = overviewLiveSession(ctx);
      return snapshot.sessionId === sessionId && snapshot.fence === overviewFenceFor(sessionId, runtime.status());
    },
    readWorkflowStates(_ctx: any, snapshot: AgentsOverviewSnapshot) {
      if (typeof snapshot.readWorkflowStates !== "function") return { ok: false, reason: "workflow detail reader unavailable" };
      return snapshot.readWorkflowStates();
    },
  };
  registerAgentsCommand(pi, manager, scheduler, agentActivity, swarmJoin, () => topWidget.forceRefresh(), messaging, overviewSource);
  registerAgentCommand(pi, {
    pi,
    manager,
    liveWidgets,
    agentActivity,
    batchOrchestrator,
    getSessionMode: sessionId => workflows.getMode(sessionId).mode,
  });
  registerHooksCommand(pi, hookRegistry);

  // ---- Forge diagnostics and recovery (read-only by default) ----
  const forgeDataRoot = () => process.env.PI_FORGE_DATA_DIR || path.join(homedir(), ".pi", "forge", "v1");
  const forgeLedgerPath = () => path.join(forgeDataRoot(), "ledger.sqlite");
  const hasTrustedOwnerContext = (ctx: any): boolean => {
    const ownerCtx = currentCtx;
    if (!ctx || !ownerCtx) return false;
    try {
      const sessionId = ownerCtx.sessionManager?.getSessionId?.();
      const status = runtime.status();
      return Boolean(
        sessionId
        && ctx.sessionManager?.getSessionId?.() === sessionId
        && status.sessionId === sessionId
        && ctx.cwd === ownerCtx.cwd
        && canonicalClaimPath(ctx.cwd) === status.project
        && currentTrust(ctx)
        && currentTrust(ownerCtx),
      );
    } catch { return false; }
  };
  type RecoveryBinding = {
    sessionId: string;
    project: string;
    runId: string;
    runtimeEpoch: number;
    controller?: { runId: string; owner: string; generation: number };
  };
  const captureRecoveryBinding = (ctx: any): RecoveryBinding => {
    if (!hasTrustedOwnerContext(ctx) || !currentTrust(ctx)) {
      throw new Error("Forge diagnostics and recovery require a trusted current owner session");
    }
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const project = canonicalClaimPath(ctx.cwd);
    const status = runtime.status();
    if (!sessionId || status.sessionId !== sessionId || status.project !== project) {
      throw new Error("Session/project identity unavailable");
    }
    return {
      sessionId,
      project,
      runId: boundRun(project, sessionId, ctx),
      runtimeEpoch: status.epoch,
      controller: control ? { ...control } : undefined,
    };
  };
  const assertRecoveryIdentity = (
    ctx: any,
    binding: RecoveryBinding,
    expectedEpoch: number,
    expectedController: RecoveryBinding["controller"],
  ): void => {
    if (!hasTrustedOwnerContext(ctx) || !currentTrust(ctx)) {
      throw new Error("Recovery authorization changed during confirmation");
    }
    try {
      const status = runtime.status();
      const sessionId = ctx.sessionManager?.getSessionId?.();
      const project = canonicalClaimPath(ctx.cwd);
      if (
        sessionId !== binding.sessionId
        || project !== binding.project
        || boundRun(project, sessionId, ctx) !== binding.runId
        || status.epoch !== expectedEpoch
        || status.sessionId !== binding.sessionId
        || status.project !== binding.project
        || (control?.runId ?? undefined) !== expectedController?.runId
        || (control?.owner ?? undefined) !== expectedController?.owner
        || (control?.generation ?? undefined) !== expectedController?.generation
      ) throw new Error("Recovery ownership changed during confirmation");
    } catch (error) {
      if (error instanceof Error && /Recovery /.test(error.message)) throw error;
      throw new Error("Recovery ownership changed during confirmation");
    }
  };
  const assertRecoveryController = (
    ctx: any,
    ledger: ForgeLedger,
    binding: RecoveryBinding,
    expectedEpoch: number,
    expectedController: RecoveryBinding["controller"],
    expectedOwner: string | null,
    expectedGeneration: number,
    runtimeBound = false,
  ): void => {
    assertRecoveryIdentity(ctx, binding, expectedEpoch, expectedController);
    const info = ledger.runInfo(binding.runId);
    if (
      !info
      || info.project !== binding.project
      || info.parent_session !== binding.sessionId
      || info.owner !== expectedOwner
      || Number(info.generation) !== expectedGeneration
    ) throw new Error("Recovery controller generation changed during confirmation");
    if (runtimeBound) {
      const status = runtime.status();
      if (status.runId !== binding.runId || status.owner !== expectedOwner || status.generation !== expectedGeneration) {
        throw new Error("Recovery runtime controller changed");
      }
    }
  };
  const currentRunId = (ctx: any) => {
    const sid = ctx?.sessionManager?.getSessionId?.();
    if (!sid) return undefined;
    try { return boundRun(canonicalClaimPath(ctx.cwd), sid, ctx); } catch { return undefined; }
  };
  const buildForgeStatus = (ctx: any) => {
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    const runId = control?.runId ?? currentRunId(ctx);
    let ledgerView: Record<string, unknown> = { path: forgeLedgerPath(), open: Boolean(forgeLedger) };
    if (forgeLedger && runId) {
      try {
        ledgerView = {
          ...ledgerView,
          run: forgeLedger.runInfo(runId) ?? null,
          attempts: forgeLedger.attemptsForRun(runId),
          receipts: forgeLedger.receiptsForRun(runId),
          controlRecoveries: forgeLedger.controlRecoveries(runId),
          pendingWakes: forgeLedger.pendingWakes(runId),
          wakes: forgeLedger.wakeDiagnostics(runId),
          pendingVerification: forgeLedger.wakeDiagnostics(runId)
            .filter(item => item.state === "claimed")
            .map(item => ({ wakeId: item.wakeId, reason: item.reason ?? "claimed; awaiting delivery observation" })),
          stats: forgeLedger.stats(),
          ...(sessionId && currentTrust(ctx) ? (() => {
            const history = forgeLedger!.unverifiedSessionHistory(canonicalClaimPath(ctx.cwd), sessionId);
            return history ? { unverifiedSessionOrigin: {
              explanation: t("Prior session origin is unverified. History is read-only; prior approvals, run limits and control are not restored. Review the history and use the existing explicit authorization flow for a new run. Unconfirmed old work retains its claims.", "旧会话来源未核实。历史仅供只读查看，不恢复旧批准、本次上限或控制权。请核对历史并通过现有显式授权流程新建运行；未确认停止的旧任务继续保留资源占用。"),
              history,
            } } : {};
          })() : {}),
        };
      } catch (error) { ledgerView.error = error instanceof Error ? error.message : String(error); }
    }
    let workflowsView: unknown[] = [];
    if (sessionId) {
      try { workflowsView = workflows.snapshot(sessionId); } catch { workflowsView = []; }
    }
    return {
      readOnly: true,
      runtime: runtime.status(),
      sessionId: sessionId ?? null,
      runId: runId ?? null,
      control: control ?? null,
      ledger: ledgerView,
      workers: manager.listAgents().map(record => ({
        id: record.id, type: record.type, status: record.status,
        error: record.error,
      })),
      workflows: workflowsView,
      desktop: desktop.status(sessionId ?? undefined),
      switches: {
        forge: ForgeRuntime.enabled(),
        schedule: isSchedulingEnabled(),
        autoWake: autoWakeEnabled(), // Ordinary workflow follow-ups have a separate authorization check.
        goalSupervision: autoWakeEnabled() && !wake?.isPaused,
        desktop: process.env.PI_FORGE_DESKTOP_ENABLED !== "0",
        computerUse: isComputerUseEnabled(),
      },
      compatibility: {
        node: process.version,
        platform: process.platform,
        hasUI: Boolean(ctx?.hasUI),
        trustSignal: typeof ctx?.isProjectTrusted === "function",
        projectTrusted: Boolean(ctx && currentTrust(ctx)),
        verifiedHost: "runtime checks Pi 1.10.0 host/SDK at test time; no version is asserted from model input",
      },
      note: "Read-only diagnostics. No model calls, driver actions, control changes or lock releases were performed.",
    };
  };
  buildForgeStatusFn = buildForgeStatus;
  pi.registerCommand("forge", {
    description: "Forge diagnostics and recovery: /forge status | /forge recovery [plan|writer <dispatchId> <evidence>|control <oldOwner> <oldGeneration> <evidence>]",
    handler: async (args, ctx) => {
      const tokens = (args || "").trim().split(/\s+/).filter(Boolean);
      const action = tokens[0] || "status";
      const reply = (value: unknown, level: "info" | "warning" | "error" = "info") => {
        try { ctx.ui?.notify?.(typeof value === "string" ? value : JSON.stringify(value, null, 2), level); } catch { /* headless */ }
      };
      try {
        if (action !== "recovery" && action !== "status") throw new Error("Usage: /forge status | /forge recovery ...");
        if (!hasTrustedOwnerContext(ctx)) {
          throw new Error("Forge diagnostics and recovery require a trusted current owner session");
        }
        if (action === "status") { reply(buildForgeStatus(ctx)); return; }
        const sub = tokens[1] || "plan";
        if (sub !== "plan" && !ctx?.hasUI) throw new Error("Recovery requires a trusted interactive session");
        if (sub === "plan") {
          const status = buildForgeStatus(ctx);
          reply({
            ...status,
            recovery: {
              note: "Recovery never uses elapsed time alone as proof that an owner/writer stopped. Provide independent evidence and confirm interactively.",
              control: "Requires expected owner + generation; CAS prevents racing takeovers. Desktop locks are never released by ledger recovery.",
              writer: "confirmStopped only; does not auto-accept or redispatch the task.",
            },
          });
          return;
        }
        const binding = captureRecoveryBinding(ctx);
        const { sessionId, project, runId } = binding;
        if (!forgeLedger) {
          assertRecoveryIdentity(ctx, binding, binding.runtimeEpoch, binding.controller);
          mkdirSync(forgeDataRoot(), { recursive: true });
          assertRecoveryIdentity(ctx, binding, binding.runtimeEpoch, binding.controller);
          forgeLedger = new ForgeLedger(forgeLedgerPath());
        }
        const ledger = forgeLedger;
        if (sub === "writer") {
          const dispatchId = tokens[2], evidence = tokens.slice(3).join(" ");
          if (!dispatchId || !evidence) throw new Error("Usage: /forge recovery writer <dispatchId> <independent stop evidence>");
          if (!binding.controller || binding.controller.runId !== runId) throw new Error("Current controller must be active to confirm writer stop; recover control first");
          const row = ledger.getAttempt(dispatchId);
          if (row.run_id !== runId) throw new Error("Attempt does not belong to this session run");
          if (row.stopped === 1) throw new Error("Writer stop is already confirmed; recovery never auto-accepts or replays");
          assertRecoveryController(ctx, ledger, binding, binding.runtimeEpoch, binding.controller, binding.controller.owner, binding.controller.generation);
          const yes = await ctx.ui.confirm(
            `Forge writer recovery: ${dispatchId}`,
            `Run: ${runId}\nDispatch: ${dispatchId}\nTask: ${String(row.task_id)}\nState: ${String(row.state)}\n\nConfirm you independently verified this writer and all descendants/external processes stopped writing. This records stopped=1 with your evidence only; the task remains unaccepted and is not redispatched.`,
          );
          if (!yes) { reply({ cancelled: true }); return; }
          assertRecoveryController(ctx, ledger, binding, binding.runtimeEpoch, binding.controller, binding.controller.owner, binding.controller.generation);
          ledger.confirmStopped(dispatchId, evidence, runId, binding.controller.generation);
          onExecutionChanged(sessionId);
          reply({ recovered: "writer-stop-confirmed", dispatchId, accepted: false, stopEvidence: evidence, note: "Not auto-accepted; reconcile and accept separately." });
          return;
        }
        if (sub === "control") {
          const oldOwner = tokens[2], oldGen = Number(tokens[3]), evidence = tokens.slice(4).join(" ");
          if (!oldOwner || !Number.isSafeInteger(oldGen) || !evidence) throw new Error("Usage: /forge recovery control <oldOwner> <oldGeneration> <independent evidence>");
          const info = ledger.runInfo(runId);
          if (!info) throw new Error("Run is not present in the ledger");
          if (info.project !== project || info.parent_session !== sessionId) throw new Error("Run scope does not match the current session/project");
          if (info.owner !== oldOwner || Number(info.generation) !== oldGen) throw new Error("Stale owner or generation; refresh /forge status before recovery");
          assertRecoveryController(ctx, ledger, binding, binding.runtimeEpoch, binding.controller, oldOwner, oldGen);
          const yes = await ctx.ui.confirm(
            `Forge control recovery: ${runId}`,
            `Run: ${runId}\nSession: ${sessionId}\nOld owner: ${oldOwner}\nOld generation: ${oldGen}\n\nEvidence required: ${evidence}\n\nConfirm you independently verified the old owner process is gone and cannot act. This uses compare-and-swap and fences old writers as unknown; desktop locks are untouched.`,
          );
          if (!yes) { reply({ cancelled: true }); return; }
          assertRecoveryController(ctx, ledger, binding, binding.runtimeEpoch, binding.controller, oldOwner, oldGen);
          const newOwner = randomUUID();
          const generation = ledger.recoverControl(runId, oldOwner, oldGen, newOwner, evidence);
          disposeWorkflowViews();
          dynamic.dispose();
          const recoveredController = { runId, owner: newOwner, generation };
          // Bind this live runtime to the recovered control without stealing if
          // another process already advanced/acquired the run.
          assertRecoveryController(ctx, ledger, binding, binding.runtimeEpoch, binding.controller, newOwner, generation);
          const epoch = runtime.begin(sessionId, project, forgeDataRoot());
          assertRecoveryController(ctx, ledger, binding, epoch, binding.controller, newOwner, generation);
          ledger.openRun({ runId, project, parentSession: sessionId });
          assertRecoveryController(ctx, ledger, binding, epoch, binding.controller, newOwner, generation);
          control = recoveredController;
          assertRecoveryController(ctx, ledger, binding, epoch, recoveredController, newOwner, generation);
          runtime.bind(epoch, { runId, owner: newOwner, generation, ledgerOpen: true });
          assertRecoveryController(ctx, ledger, binding, epoch, recoveredController, newOwner, generation, true);
          workflows.attach(ledger, runId, generation, sessionId);
          assertRecoveryController(ctx, ledger, binding, epoch, recoveredController, newOwner, generation, true);
          manager.clearPersistence();
          assertRecoveryController(ctx, ledger, binding, epoch, recoveredController, newOwner, generation, true);
          manager.setPersistence(ledger, runId, generation);
          assertRecoveryController(ctx, ledger, binding, epoch, recoveredController, newOwner, generation, true);
          if (!runtime.markReady(epoch)) throw new Error("Runtime could not become ready after recovery");
          assertRecoveryController(ctx, ledger, binding, epoch, recoveredController, newOwner, generation, true);
          bindWorkflowWidget(ctx, ledger, runId, generation, sessionId);
          // attach replaces the resolver; the old reconciler also holds the previous control generation.
          workflowReconciler = new WorkflowReconciler(pi, manager, workflows, ledger, runId, generation, sessionId, ctx);
          assertRecoveryController(ctx, ledger, binding, epoch, recoveredController, newOwner, generation, true);
          workflowReconciler.reconcileReadOnly();
          assertRecoveryController(ctx, ledger, binding, epoch, recoveredController, newOwner, generation, true);
          manager.enableDispatch();
          assertRecoveryController(ctx, ledger, binding, epoch, recoveredController, newOwner, generation, true);
          workflowReconciler.admitReady();
          dynamic.restore();
          reply({
            recovered: "control", runId, owner: newOwner, generation, evidence,
            runtime: runtime.status(),
            automation: "Dispatch re-enabled. Observation polling and automatic wake were intentionally not restarted by this command; use /forge status and restart Pi after stopping writers for full supervision.",
          });
          return;
        }
        throw new Error("Unknown recovery action: use plan | writer | control");
      } catch (error) {
        reply(error instanceof Error ? error.message : String(error), "error");
      }
    },
  });
}
