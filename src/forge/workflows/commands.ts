import { confirmPlanVersion, editPlanProgress, showRunControls } from "../../ui/workflow-control.js";

import { documentFields, documentSchemas, newDocument } from "./document-tools.js";
import { archiveProjectDocuments, createProjectDocument, original, updateProjectDocument, validateProjectDocument } from "./project-work.js";
import { conciseTool, registerOperations } from "./operation-tools.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { sessionSource } from "./session-source.js";
import { bindDocumentSources, resolveWorkRecord } from "./work-record.js";
import { workflowBackend } from "./workflow-backend.js";
import { dynamicRoots, inspectDynamic, prepareDynamic, readCandidate, reviseDynamic } from "./dynamic/entry.js";
import { alreadyResponded, ownerInbox, ownerPermissionCurrent, type OwnerState } from "./dynamic/owner.js";
import { evaluatePermissionGate, permissionOwnerFromContext, resolveOwnerPermission, toolProvenance } from "../permission-gate.js";
import { evaluatePlanTool } from "../plan-policy.js";
import { resolvePermission } from "../permission-mode.js";
import { readWorkflowDelivery, writeWorkflowDelivery, resolveDeliveryFacts, setDeliveryDeclaration } from "./markdown-delivery.js";
import { bindTemplate, type Template } from "./dynamic/store.js";
import { decode, shape } from "./dynamic/data.js";
import { prepareAuthoringEnvelope } from "./dynamic/typed-adapter.js";
import { dynamicEval, evalDescription, evalParameters } from "./dynamic/eval.js";
import { goalAuthorized, liveGoal, judgeSupervision, matchesGoalBinding, noteGoalContinuation, supervisionUnverified } from "./workflow-state.js";
import { randomUUID } from "node:crypto";
import { Type } from "@sinclair/typebox";
import { t } from "../../i18n.js";
import { confirmWorkflowScope, workflowScopeText } from "../../ui/workflow-preview.js";
import { topLevelKind, workflowDiagnostic, workflowEntryActions } from "./entry-actions.js";
import { parseWorkflowEntry, workflowArgumentCompletions, workflowEntryHelp, type CommandKind, type EntryKind } from "./entry-syntax.js";
import { createEntryTurns } from "./entry-turn.js";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { workflowDisclosure } from "../context-loading/native.js";
import { workflowAutoStartRevision } from "../../settings.js";
import { canonicalClaimPath } from "../ledger.js";
import { freezeScope, reviseScope } from "./goal-scope.js";
import { approvalDigest, digestPlan, executionAuthorized, goalDigest, noteGoalProgress, planVersion, type Decision, type WorkflowState, type registerWorkflows } from "./index.js";
import { parsePlan, renderPlan, transitionStatus, type PlanInput } from "./plan-file.js";
import { countedTask, executionFacts } from "./execution-facts.js";
import { taskSettled, normalizeSwarmPath, type SwarmTask } from "./swarm-scheduler.js";
import { goalViewStates, renderGoalDashboard } from "./goal-dashboard.js";
import { isValidType } from "../../agent-types.js";
import { currentTrust } from "../../current-trust.js";
import { basisSummary, WorkflowLaunchService } from "./launch-service.js";
import type { DecisionResult, GoalDecisionDefinition } from "./workflow-launch-types.js";
import { bindWorkflowSourceSnapshot } from "./basis-adapter.js";
import { validateWorkflowTaskGraph, type WorkflowBasis, type WorkflowProposal, type TrustedWorkflowEvent } from "./launch-control.js";
import { prepareGroups, WORKFLOW_TOOL_GROUPS, type WorkflowCommandPreparation, type WorkflowGroup, type WorkflowLoadoutContext } from "../context-loading/index.js";
const WORKFLOW_TOOL_NAMES: ReadonlySet<string> = new Set(Object.values(WORKFLOW_TOOL_GROUPS).flat());
const WORKFLOW_COMMAND_ACTIONS: Record<WorkflowGroup, ReadonlySet<string>> = {
  dynamic: new Set(["eval", "resize", "revise", "continue", "prepare", "status", "list", "history", "template"]),
  plan: new Set(["entry", "help", "list", "show", "status", "check", "write", "new", "enter", "edit", "exit", "approve", "approve-run", "approve_run", "run", "pause", "resume", "stop", "discard", "reopen", "handoff", "tick", "close"]),
  goal: new Set(["list", "dashboard", "show", "status", "check", "write", "approve", "pause", "resume", "discard", "complete", "attach", "detach", "revise"]),
  crew: new Set(["help", "list", "show", "begin", "close", "pause", "resume", "stop", "accept", "rework"]),
  swarm: new Set(["help", "list", "show", "status", "update", "begin", "close", "pause", "resume", "stop", "accept", "rework"]),
};

type Workflows = ReturnType<typeof registerWorkflows> & {
  replace(state: WorkflowState, expectedGeneration: number): unknown;
  handoff(session: string, object: string, targetSession: string): WorkflowState;
};

const DECISION_TTL_MS = 5 * 60_000;
const PLAN_HELP = [
  "Plan control:",
  workflowEntryHelp("plan"),
  "  /plan entry                show entry and current mode",
  "  /plan list | show [object] inspect without switching mode",
  "  /plan new [object]         explicitly enter Plan Mode for a new object",
  "  /plan edit [object]        explicitly enter Plan Mode bound to one draft",
  "  /plan exit [object]        return to normal mode; drafts and authorization stay",
  "  /plan approve <object>     approve displayed version only (no execution, keeps mode)",
  "  /plan approve <object> run approve and authorize execution in one explicit decision, exits planning",
  "  /plan approve-run <object> same combined decision",
  "  /plan run <object>         authorize already-approved matching version after leaving planning",
  "  /plan pause|resume|stop <object> operate only the specified execution",
  "  /plan discard|reopen|handoff <object> ...",
  "Plan Mode allows read/grep/find/ls, proven read-only investigation, result receipts, status and bounded draft edits; Shell, writes, Desktop, recursive/writable agents, RPC and new scheduled writes are blocked.",
].join("\n");
const PLAN_ENTRY_HINT = "Use /plan help for controls; /plan list or /plan show <object> to inspect.";
  const launchUsage = [
    "/workflow prepare <object> <target-id> <session|plan> <proposal.json>",
    "Include definitionRevision in Crew/Swarm proposal JSON to revise that version with save or rebind it with prepare. Without it a launch is independent.",
    "/workflow prepare <object> <target-id> file {\"source\":{\"path\":\"relative.md\"},\"proposal\":{...}}",
    "/workflow prepare <object> <target-id> openspec {\"source\":{\"changeId\":\"change-id\"},\"proposal\":{...}}",
    "/workflow start <preparation-ref> | defer <preparation-ref> | inspect <object>",
    "/workflow approve-source <preparation-ref> (direct user approval only; never starts work)",
    "/workflow preconfirm <preparation-ref> | revoke <preparation-ref>",
    "/workflow update <object> {generation,reason,tasks,tentative}",
    "/workflow switch <object> <solo|crew|swarm> [crew-wave-map.json]",
    "/workflow questions | answer <question-id> <answer>",
    "/workflow files [list|query {json}|select {path,digest}|archive [{path,digest}]|patch {json}|reindex {path,digest}|view|derive|preview|export|personal|templates|use] | report <chain-id>",
    "/workflow delete <definition-id> <revision> (saved library entry only)",
    "/workflow save <definition-id> <session|plan> <proposal.json> | list [cursor] [limit]",
    "Proposal JSON must include concrete tasks, roles, dependencies, acceptance, and supervision=none|goal.",
    "Preparation snapshots local sources but does not establish their approval. Start requires a verified source and current trusted confirmation.",
  ].join("\n");

/**
 * Human-readable workflow panel for /plan|crew|swarm show (stage 7.4, U03).
 * Every line is derived from the persisted WorkflowState so the panel and the
 * database cannot disagree; it is a projection, never a second state store.
 * Distinct labels for reported vs stopped vs accepted — no shared green check.
 */
function supervisionStatus(state: WorkflowState, now = Date.now()) {
  if (!state.goal) return "none";
  if (state.swarm?.state === "stopped" && !state.goal.completed) return "stopped";
  const decision = judgeSupervision(state, undefined, "inspect", undefined, now);
  return decision.status === "blocked" ? decision.reasons.join("; ") : "eligible";
}

export function renderWorkflowPanel(state: WorkflowState & { stopReceipts?: Record<string, boolean> }, now = Date.now()): string {
  const lines: string[] = [];
  // A damaged Plan invalidates the approval display, not the independent execution ledger.
  let planStatus: string | undefined, planError: string | undefined;
  if (state.plan !== undefined) {
    try { planStatus = parsePlan(state.plan).status; }
    catch (error) { planError = error instanceof Error ? error.message : String(error); }
  }
  const auth = state.executionAuthorization;
  const authorized = planError === undefined && executionAuthorized(state) && (!state.goal || (auth?.decisionId && auth.session === state.session && state.consumed.includes(auth.decisionId)));
  const status = state.stopped || state.swarm?.state === "stopped" ? "stopped" : state.swarm?.state === "closed" ? "closed" : state.paused ? "paused" : authorized ? "authorized" : planError !== undefined ? "invalid plan" : planStatus ?? "no plan";
  lines.push(`Workflow ${state.object} — mode ${state.mode}, generation ${state.generation}, ${status}`);
  if (planError !== undefined) lines.push(`Plan error: ${planError}`);
  else if (planStatus) lines.push(`Plan: ${planStatus}, approval digest ${approvalDigest(state).slice(0, 12)}…`);
  if (state.swarm) {
    const seats = state.swarm.seats ?? "(default)";
    lines.push(`Execution: ${state.mode}, seats ${seats}, ${state.swarm.tasks.filter(countedTask).length} tasks`);
    lines.push(...executionFacts(state.swarm.tasks, state.swarm.state, en => en));
    for (const task of state.swarm.tasks) {
      const attempt = task.attempts.at(-1);
      const dep = task.dependencies.length ? `, deps ${task.dependencies.join("+")}` : "";
      const wave = state.wave?.[task.id] !== undefined ? `, wave ${state.wave[task.id]}` : "";
      // State, stop and acceptance are three different facts; show all three.
      const flags = [
        attempt ? attempt.status : "no attempt",
        !attempt && !countedTask(task) ? "not dispatched" :
        attempt && (state.stopReceipts?.[attempt.callId] === true || !countedTask(task)) ? "stopped" :
        attempt?.status === "reported" || attempt?.status === "unknown" ? "stop unknown" : "not stopped",
        task.state === "accepted" ? "accepted" : "not accepted",
      ];
      const rework = task.rework ? `, rework used ${task.rework.used}/${task.rework.budget}` : "";
      if (task.intervention) lines.push(`  ${task.id} ${task.intervention.action}: ${task.intervention.delivery}; ${task.intervention.stopped ? "stopped" : "stop unconfirmed"} · ${task.intervention.reason}`);
      lines.push(`  ${task.id}: ${countedTask(task) ? task.state : "withdrawn"}${wave}${dep} [${flags.join(", ")}]${rework}`);
      if (task.agent) lines.push(`    role: ${task.agent}`);
      if (attempt?.evidence?.length) lines.push(`    evidence: ${attempt.evidence.join("; ").slice(0, 160)}`);
    }
  } else {
    lines.push("Execution: solo (no task graph)");
  }
  if (state.goal) {
    const goal = state.goal;
    const elapsed = goal.elapsedMinutes;
    lines.push(`Supervision: ${supervisionStatus(state, now)}`);
    lines.push(`Goal: turns ${goal.turnsUsed}/${goal.maxTurns}, minutes ${elapsed.toFixed(1)}/${goal.maxMinutes}, no-progress ${goal.noProgress}${goal.completionRequested ? ", completion pending checks" : ""}`);
  }
  if (state.settlementGaps?.length) lines.push(`Pending Plan settlement: ${state.settlementGaps.join("; ")}`);
  if (state.paused) lines.push("Paused: dispatch is held; in-flight work still accounts.");
  if (state.stopped) lines.push("Stopped: late approvals, receipts or goals cannot revive it.");
  return lines.join("\n");
}

/** Command wiring requires a transactional replace implementation from the host. */
export function registerWorkflowCommands(
  pi: ExtensionAPI,
  workflows: Workflows,
  goalChanged?: (session: string, resume?: boolean) => void,
  executionChanged?: (session: string) => void,
  backgroundTaskIds?: () => string[],
  manualAccept?: (object: string, taskId: string, ctx: ExtensionCommandContext) => Promise<unknown>,
  questions?: Pick<import("../../messaging/service.js").CoordinatorMessaging, "listPendingWorkerQuestions" | "answerWorkerQuestion">,
  progressiveDisclosure = false,
  isAgentsMenuBusy: () => boolean = () => false,
  concurrency?: Pick<import("../../agent-manager.js").AgentManager, "getRunConcurrency" | "setRunConcurrency">,
  workers?: Pick<import("../../agent-manager.js").AgentManager, "listAgents" | "abort" | "workerSeatHeld">,
): WorkflowCommandPreparation & {
  recallTools(): string[];
  ensureModeTools(session: string): void;
  showStatus(ctx: ExtensionContext, kind: EntryKind | "plan" | "goal", alive?: () => boolean): Promise<void>;
  busy(): boolean;
} {
  const session = (ctx: { sessionManager: { getSessionId(): string } }) => ctx.sessionManager.getSessionId();
  const find = (sid: string, object: string) => workflows.getState(sid, object);
  const save = (state: WorkflowState, generation: number) => workflows.replace(state, generation);
  const output = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }], details: {} });
  // Referenced object/task ids must survive slash-command tokenization.
  const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
  const validateId = (value: unknown, label: string): string => {
    if (typeof value !== "string" || !ID_RE.test(value)) throw new Error(`Invalid ${label}: use 1-128 characters [A-Za-z0-9_.:-], starting alphanumeric`);
    return value;
  };
  const requireTrusted = (ctx: any, ownerProject: string | undefined = ctx?.cwd): string => {
    if (!ctx?.hasUI) throw new Error("Trusted user interaction unavailable");
    if (typeof ownerProject !== "string" || ctx.cwd !== ownerProject || !currentTrust(ctx)) throw new Error("Trusted project required for workflow authorization");
    return ownerProject;
  };
  const getMode = (sid: string) => typeof (workflows as any).getMode === "function"
    ? (workflows as any).getMode(sid) as { mode: "normal" | "plan" | "corrupt"; epoch: number; selectedObject?: string }
    : { mode: "normal" as const, epoch: 0 };
  const disclosure = workflowDisclosure(pi, progressiveDisclosure, getMode);
  const setMode = (sid: string, mode: "normal" | "plan", selectedObject?: string, expectedEpoch?: number) => {
    if (typeof (workflows as any).setMode !== "function") throw new Error("Explicit session mode storage unavailable");
    const result = (workflows as any).setMode(sid, mode, selectedObject, expectedEpoch) as { mode: string; epoch: number; selectedObject?: string };
    disclosure.ensureModeTools(sid);
    return result;
  };
  const versionOf = (sid: string, object: string) => typeof (workflows as any).version === "function"
    ? (workflows as any).version(sid, object) as string
    : planVersion(workflows.decisionDigest(sid, object));
  const selectObject = async (sid: string, ctx: any, purpose: string): Promise<string> => {
    const states = workflows.snapshot(sid);
    if (!states.length) throw new Error(`No workflow object is bound to this session for ${purpose}`);
    if (typeof ctx?.ui?.select !== "function") throw new Error(`Object id required for ${purpose}; interactive selection is unavailable`);
    const answer = await ctx.ui.select(`Select object for ${purpose}`, states.map(s => s.object));
    if (!answer) throw new Error(`${purpose} cancelled: no object selected`);
    return validateId(answer, "object id");
  };
  const resolveObject = async (sid: string, object: string | undefined, ctx: any, purpose: string): Promise<string> => {
    if (object) return validateId(object, "object id");
    return selectObject(sid, ctx, purpose);
  };
  const boundary = (sid: string, object: string) => {
    const state = find(sid, object);
    return {
      state,
      generation: state.generation,
      digest: workflows.decisionDigest(sid, object),
      version: versionOf(sid, object),
      epoch: getMode(sid).epoch,
    };
  };
  const checkBoundary = (sid: string, object: string, ctx: any, ownerProject: string, snap: ReturnType<typeof boundary>, started: number, expiresAt: number) => {
    if (session(ctx) !== sid) throw new Error("Session changed during confirmation");
    if (getMode(sid).epoch !== snap.epoch) throw new Error("Session mode changed during confirmation");
    const current = find(sid, object);
    if (current.generation !== snap.generation || workflows.decisionDigest(sid, object) !== snap.digest || versionOf(sid, object) !== snap.version) throw new Error("Workflow changed during confirmation");
    if (Date.now() > expiresAt) throw new Error("Trusted confirmation expired; no decision was applied");
    requireTrusted(ctx, ownerProject);
  };
  const makeDecision = (sid: string, object: string, action: Decision["action"], snap: ReturnType<typeof boundary>, expiresAt: number, extra: Partial<Decision> = {}): Decision => ({
    id: randomUUID(), session: sid, object, generation: snap.generation, digest: snap.digest,
    action, shownVersion: snap.version, expiresAt, source: "trusted-ui", ...extra,
  });
  const applyDecision = (decision: Decision) => {
    if (typeof (workflows as any).decide === "function") return (workflows as any).decide(decision) as WorkflowState;
    throw new Error("Transactional decision application unavailable");
  };
  const showDiff = (sid: string, object: string, state: WorkflowState, snap: ReturnType<typeof boundary>) => {
    if (!state.plan) return "Plan: none";
    const prior = state.approvedDigest;
    const current = approvalDigest(state);
    const status = parsePlan(state.plan).status;
    return [
      `Displayed version: ${snap.version}`,
      `Approval digest: ${current}`,
      `Plan status: ${status}`,
      prior && prior !== current ? `Scope changed from previously approved digest ${prior}; this decision covers the displayed version only.` : "Scope matches the displayed plan and execution proposal.",
      "", state.plan,
      "", `Execution scope: ${JSON.stringify({ mode: state.mode, swarm: state.swarm ? { objective: state.swarm.objective, seats: state.swarm.seats, tasks: state.swarm.tasks.map(t => ({ id: t.id, description: t.description, dependencies: t.dependencies, claims: t.claims, acceptance: t.acceptance, agent: t.agent, isolation: t.isolation })) } : undefined, wave: state.wave }, null, 2)}`,
    ].join("\n");
  };
  const create = (sid: string, object: string, plan?: string) => {
    validateId(object, "object id");
    const mode = getMode(sid);
    if (mode.mode === "plan" && mode.selectedObject && mode.selectedObject !== object) throw new Error(`Plan Mode is bound to ${mode.selectedObject}; draft editing is limited to the selected object.`);
    if (mode.mode === "corrupt") throw new Error("Explicit session mode record is corrupt; only read-only operations are allowed until the trusted user explicitly chooses a mode.");
    const existing = workflows.snapshot(sid).find(s => s.object === object);
    if (existing) {
      if (existing.plan) {
        const status = parsePlan(existing.plan).status;
        if (status !== "draft") throw new Error(`Plan is ${status}; only draft plans may be edited (reopen or create a new revision explicitly).`);
      }
      if (existing.stopped && existing.plan) throw new Error("Execution is stopped; reopen or create a new object before editing.");
      const next = structuredClone(existing);
      if (next.plan !== plan) delete next.taskEvidence;
      next.plan = plan; next.revision = (next.revision ?? 0) + 1;
      return save(next, existing.generation) as WorkflowState;
    }
    const state: WorkflowState = { session: sid, object, generation: 0, revision: 0, plan, mode: "solo", paused: false, stopped: false, consumed: [] };
    workflows.bind(state);
    return { ...state, notice: "Draft saved only. No session mode, approval or execution authorization changed." };
  };
  const controlDecision = async (action: Decision["action"], object: string, ctx: ExtensionContext, extra: Partial<Decision> = {}, detail = "", alive?: () => boolean) => {
    validateId(object, "object id");
    const sid = session(ctx), state = find(sid, object), snap = boundary(sid, object);
    const ownerProject = requireTrusted(ctx);
    const service = workflows.getLaunchService?.();
    const mapped = action === "pause" ? "pause_dispatch" : action === "resume" ? "resume_dispatch" : action === "stop" ? "cancel" : undefined;
    const ref = mapped && service?.controlRef?.(sid, object);
    if (mapped && !ref && topLevelKind(state) === "dynamic") throw Error("Use /dynamic with the original execution binding");
    const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
    const title = `Workflow ${action}: ${object}`;
    const body = `Session: ${sid}\nMode: ${getMode(sid).mode}${getMode(sid).selectedObject ? ` (${getMode(sid).selectedObject})` : ""}\nGeneration: ${snap.generation}\nVersion: ${snap.version}\nDigest: ${snap.digest}\n${detail}\n${state.plan ?? JSON.stringify(state, null, 2)}`;
    const summary = `${detail}\n${object} · ${state.rootId ?? state.swarm?.runId ?? sid} · ${state.mode} · ${snap.version}`;
    if (alive ? !await confirmWorkflowScope(ctx, title, summary, alive) || !alive() : !await ctx.ui.confirm(title, body)) return { cancelled: true };
    checkBoundary(sid, object, ctx, ownerProject, snap, started, expiresAt);
    if (mapped && ref && service) {
      if (service !== workflows.getLaunchService()) throw Error("Execution owner changed");
      const result = workflowBackend(service, sid).control(ref, mapped, { eventId: randomUUID(), sessionId: sid,
        source: ctx.mode === "rpc" ? "rpc" : "interactive", objectId: object, preparedRef: ref, action: mapped, createdAt: started });
      if (result.status === "applied") {
        try { executionChanged?.(sid); } catch { result.reasons.push("control committed; verify reconciliation before retry"); }
      }
      return { ...result, action: mapped, detail: controlDetail(action === "stop" ? "cancel" : `${action}-dispatch`) };
    }
    if (action === "resume" && service instanceof WorkflowLaunchService) service.checkSourceForResume(state);
    const saved = applyDecision(makeDecision(sid, object, action, snap, expiresAt, extra));
    if (action === "pause" || action === "resume" || action === "stop") executionChanged?.(sid);
    return saved;
  };
  const authorizeRework = async (name: "crew" | "swarm", object: string, taskId: string, budgetArg: string | undefined, ctx: any) => {
    validateId(object, "object id");
    validateId(taskId, "task id");
    const sid = session(ctx), state = find(sid, object), snap = boundary(sid, object);
    const ownerProject = requireTrusted(ctx);
    if (!state.swarm) throw new Error(`No ${name} execution bound to ${object}`);
    if (topLevelKind(state) !== name) throw new Error(`/${name} rework only operates on ${name} executions; ${object} is ${state.mode}`);
    if (state.stopped || state.swarm.state === "stopped") throw new Error("Stopped execution cannot authorize rework; resume with a new trusted execution decision first");
    const task = state.swarm.tasks.find(t => t.id === taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    if (task.state === "accepted") throw new Error("Accepted tasks cannot be reworked");
    if (task.intervention && (!task.intervention.stopped || task.intervention.action !== "correct")) throw Error("Withdrawn or unconfirmed task cannot be retried");
    if (!task.attempts.length) throw new Error("Task has no failed attempt to rework");
    if (task.state !== "failed" && task.state !== "reported") throw new Error(`Task is not awaiting a rework decision (state: ${task.state})`);
    const prior = task.attempts.at(-1)!;
    if (task.state === "reported" && !prior.checkFailure) throw new Error("Task has no failed acceptance evidence to rework");
    if (prior.checkFailure?.startsWith("Pre-existing content already satisfied check: ")) throw new Error("Task requires a trusted no-modification decision, not rework");
    const budget = budgetArg === undefined ? 1 : Number(budgetArg);
    if (!Number.isSafeInteger(budget) || budget < 1 || budget > 8) throw new Error("Rework budget must be an integer between 1 and 8");
    const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
    const body = [
      `Session: ${sid}`, `Mode: ${getMode(sid).mode}${getMode(sid).selectedObject ? ` (${getMode(sid).selectedObject})` : ""}`,
      `Generation: ${snap.generation}`, `Version: ${snap.version}`, `Digest: ${snap.digest}`,
      `Task: ${taskId} (state ${task.state}, attempts ${task.attempts.length})`,
      `Rework budget: ${budget} new attempt(s). Old attempts and failure evidence are preserved and never replayed as acceptance.`,
      `Latest failure: ${prior.checkFailure ?? prior.report ?? "(none)"}`,
      "This explicit trusted decision authorizes bounded rework only for this task and this version. No new attempt is created while the previous writer stop is unconfirmed; accepted tasks and dependencies are not rerun.",
    ].join("\n");
    if (!await ctx.ui.confirm(`Workflow rework: ${object}/${taskId}`, body)) return { cancelled: true };
    checkBoundary(sid, object, ctx, ownerProject, snap, started, expiresAt);
    const current = find(sid, object);
    if (current.stopped || topLevelKind(current) !== name) throw new Error("Execution changed during confirmation");
    const currentTask = current.swarm?.tasks.find(t => t.id === taskId);
    if (!currentTask || currentTask.state === "accepted" || (currentTask.state !== "failed" && currentTask.state !== "reported")) throw new Error("Task changed during confirmation");
    currentTask.rework = { budget, used: 0, decisionId: randomUUID(), authorizedAt: started };
    if (currentTask.intervention) {
      currentTask.attempts.at(-1)!.intervention = currentTask.intervention;
      delete currentTask.intervention;
    }
    currentTask.state = "ready";
    delete currentTask.decision; delete currentTask.waitReason;
    if (current.goal) noteGoalProgress(current, `blocker:${object}:${taskId}:${currentTask.rework.decisionId}`, false);
    const saved = save(current, snap.generation);
    executionChanged?.(sid);
    return saved;
  };
  const approve = async (object: string, ctx: ExtensionCommandContext, combined: boolean) => {
    validateId(object, "object id");
    const sid = session(ctx), state = find(sid, object), snap = boundary(sid, object);
    const ownerProject = requireTrusted(ctx);
    if (!state.plan) throw new Error("No plan");
    const mode = getMode(sid);
    if (mixedCorrupt(mode)) throw new Error("Explicit session mode record is corrupt; trusted user must explicitly choose a mode first.");
    if (snap.state.stopped && combined) throw new Error("Execution is stopped; reopen or discard before approving");
    if (combined && parsePlan(state.plan).status === "approved" && state.approvedDigest === snap.digest && executionAuthorized(state)) {
      return { ...state, notice: "Already approved and execution-authorized for the displayed version; no new decision consumed." };
    }
    const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
    const title = combined ? `Approve and run: ${object}` : `Approve displayed version only: ${object}`;
    const body = [
      `Session: ${sid}`, `Mode: ${mode.mode}${mode.selectedObject ? ` (${mode.selectedObject})` : ""}`,
      combined ? "This single explicit decision records BOTH plan approval AND execution authorization, and exits Plan Mode." : "This approves the displayed version only; it starts nothing and keeps the current session mode.",
      showDiff(sid, object, state, snap), detailAction("approve", object, combined),
    ].join("\n\n");
    const confirmed = await confirmPlanVersion(ctx, title, body, () => session(ctx) === sid && ctx.cwd === ownerProject);
    if (session(ctx) !== sid) throw new Error("Session changed during confirmation");
    if (!confirmed) return { cancelled: true };
    checkBoundary(sid, object, ctx, ownerProject, snap, started, expiresAt);
    const action: Decision["action"] = combined ? "approve_run" : "approve";
    const saved = applyDecision(makeDecision(sid, object, action, snap, expiresAt, { scope: "plan:" + snap.version }));
    if (combined) {
      if (getMode(sid).mode === "plan") setMode(sid, "normal", undefined, snap.epoch);
      executionChanged?.(sid);
    }
    return saved;
  };
  const detailAction = (action: string, object: string, combined = false) =>
    `Requested action: ${action} ${object}${combined ? " (combined approve-and-run; one durable decision)" : ""}`;
  const mixedCorrupt = (mode: { mode: string }) => mode.mode === "corrupt";
  const explicitRun = async (object: string, ctx: ExtensionCommandContext, requestedMode?: string) => {
    validateId(object, "object id");
    const sid = session(ctx), state = find(sid, object), snap = boundary(sid, object);
    const ownerProject = requireTrusted(ctx);
    const mode = getMode(sid);
    if (mixedCorrupt(mode)) throw new Error("Explicit session mode record is corrupt; trusted user must explicitly choose a mode first.");
    if (mode.mode === "plan") throw new Error("Exit Plan Mode first (/plan exit) before explicit run; mode was not changed.");
    if (!state.plan) throw new Error("No plan");
    if (parsePlan(state.plan).status !== "approved" || state.approvedDigest !== snap.digest) throw new Error("Approved matching plan version required");
    if (executionAuthorized(state)) return { ...state, notice: "Already execution-authorized for the displayed version; no new decision consumed." };
    if (requestedMode && requestedMode !== state.mode) {
      if (requestedMode === "solo" && !state.swarm) { /* already solo */ }
      else throw new Error(`Execution mode change to ${requestedMode} changes the approved scope; build the concrete proposal and obtain a separate approval decision.`);
    }
    if (!requestedMode && typeof ctx?.ui?.select === "function") {
      const change = `Change scope first: /crew begin ${object}, /swarm begin ${object} or /goal attach ${object}; review and approve before running`;
      const choice = await ctx.ui.select(`Execution mode for ${object}`, [state.mode, change]);
      if (choice !== state.mode) return { cancelled: true, ...(choice && { notice: change }) };
    }
    const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
    const body = [
      `Session: ${sid}`, `Mode: ${mode.mode}`,
      "This explicit run authorizes only the displayed approved version and concrete execution proposal; it does not approve a different version.",
      showDiff(sid, object, state, snap),
      `Execution proposal: mode=${state.mode}, goal=${state.goal ? state.goal.description ?? "(attached)" : "(none)"}`,
    ].join("\n\n");
    if (!await ctx.ui.confirm(`Run approved workflow: ${object}`, body)) return { cancelled: true };
    checkBoundary(sid, object, ctx, ownerProject, snap, started, expiresAt);
    const saved = applyDecision(makeDecision(sid, object, "run", snap, expiresAt, { scope: "run:" + snap.version }));
    executionChanged?.(sid);
    return saved;
  };
  const enterPlan = async (action: "new" | "edit" | "enter", objectArg: string | undefined, ctx: any) => {
    const sid = session(ctx);
    const ownerProject = requireTrusted(ctx);
    let object = objectArg ? validateId(objectArg, "object id") : undefined;
    if (!object) {
      if (action === "new") {
        if (typeof ctx?.ui?.input !== "function") throw new Error("Object id required for new plan mode binding");
        const answer = await ctx.ui.input("New Plan Mode object id");
        object = validateId(answer, "object id");
      } else object = await selectObject(sid, ctx, `plan ${action}`);
    }
    const states = workflows.snapshot(sid);
    const existing = states.find(s => s.object === object);
    if (action === "new" && existing) throw new Error(`Object ${object} already exists; use edit or enter`);
    if (action === "edit") {
      if (!existing?.plan) throw new Error("No draft plan exists for edit");
      const status = parsePlan(existing.plan).status;
      if (status !== "draft") throw new Error(`Only draft plans may be edited; current status is ${status}`);
    }
    if (action === "enter" && !existing) throw new Error("Object is not bound to this session");
    const mode = getMode(sid), started = Date.now();
    const independent = countInFlight(states, object);
    const body = `Session: ${sid}\nBinding: object ${object}\nMode: plan (read-only planning)\nIndependent in-flight tasks: ${independent} (they are NOT cancelled; they keep running under their existing authorization and will not wake the main model automatically; use /plan pause <object> to pause a specific execution if desired).\nExit method: /plan exit (drafts, other workflows and existing authorization boundaries are retained; nothing is auto-dispatched and revoked tools are not restored).`;
    if (!await ctx.ui.confirm(`Enter Plan Mode (${action}): ${object}`, body)) return { cancelled: true };
    if (session(ctx) !== sid || getMode(sid).epoch !== mode.epoch) throw new Error("Session or mode changed during confirmation");
    requireTrusted(ctx, ownerProject);
    return setMode(sid, "plan", object, mode.epoch);
  };
  const countInFlight = (states: WorkflowState[], except?: string) => {
    const trackedIds = new Set<string>();
    let total = 0;
    for (const state of states) {
      if (state.object === except) continue;
      for (const task of state.swarm?.tasks ?? []) {
        if (!["reserved", "running", "unknown", "reported"].includes(task.state)) continue;
        total++;
        const callId = task.attempts.at(-1)?.callId;
        if (callId) trackedIds.add(callId);
      }
    }
    try {
      for (const id of backgroundTaskIds?.() ?? []) if (!trackedIds.has(id)) total++;
    } catch { /* background count is informational; never block mode entry */ }
    return total;
  };
  const exitPlan = async (ctx: any) => {
    const sid = session(ctx);
    const ownerProject = requireTrusted(ctx);
    const mode = getMode(sid);
    if (mode.mode === "normal") return { mode: "normal", epoch: mode.epoch, note: "Already normal; drafts and authorization boundaries retained." };
    if (mode.mode === "corrupt") {
      if (!await ctx.ui.confirm("Repair explicit session mode", "Stored explicit mode is corrupt. Choose normal mode explicitly? Only this choice is recorded; drafts are not inferred or changed.")) return { cancelled: true };
      if (session(ctx) !== sid || getMode(sid).epoch !== mode.epoch) throw new Error("Session or mode changed during confirmation");
      requireTrusted(ctx, ownerProject);
      const repaired = setMode(sid, "normal", undefined, mode.epoch);
      return repaired;
    }
    if (!await ctx.ui.confirm("Exit Plan Mode", `Session: ${sid}\nBound object: ${mode.selectedObject ?? "(none)"}\nReturning to normal mode keeps drafts, other workflows and existing authorization boundaries. Nothing is auto-dispatched and revoked tools are not restored.`)) return { cancelled: true };
    if (session(ctx) !== sid || getMode(sid).epoch !== mode.epoch) throw new Error("Session or mode changed during confirmation");
    requireTrusted(ctx, ownerProject);
    return setMode(sid, "normal", undefined, mode.epoch);
  };
  const commandTools = new Map<string, (args: any, sid: string, ctx: any, signal?: AbortSignal) => unknown | Promise<unknown>>();
  const ownedToolSources = new Map<string, string>();
  let sourceCaptureAttempted = false;
  const captureOwnedToolSources = () => {
    sourceCaptureAttempted = true;
    ownedToolSources.clear();
    try {
      // Extension registration runs before Pi binds getAllTools(). Wait until
      // session_start, then anchor ownership to a tool registered by the same
      // Forge extension rather than claiming a matching workflow name alone.
      const tools = pi.getAllTools();
      // --exclude-tools Agent removes the dispatch tool from the registry.
      // Use Forge's independent provenance anchors, never a write name alone.
      const forgeSource = tools.find(tool => tool.name === "Agent")?.sourceInfo?.path ??
        tools.find(tool => (tool.name === "plan_write" || tool.name === "goal_write" || tool.name === "workflow_create") &&
          toolProvenance(pi, tool.name) === "forge")?.sourceInfo?.path;
      if (!forgeSource) return;
      for (const name of [...WORKFLOW_TOOL_NAMES, "workflow_create"]) {
        if (tools.find(tool => tool.name === name)?.sourceInfo?.path === forgeSource) {
          ownedToolSources.set(name, forgeSource);
        }
      }
    } catch {
      // Missing runtime or source metadata leaves preparation fail-closed.
    }
  };
  const preparationHandle: WorkflowCommandPreparation = {
    prepareGroups(groups, source) {
      const context: WorkflowLoadoutContext = {
        getActiveTools: () => pi.getActiveTools(),
        getAllTools: () => pi.getAllTools(),
        ownedToolSources,
      };
      return prepareGroups(context, groups, source);
    },
  };
  const planProgress = async (ctx: ExtensionContext, object: string, alive: () => boolean) => {
    const sid = session(ctx), project = requireTrusted(ctx), row = workflows.planProgressRef(sid, object);
    const editable = () => alive() && session(ctx) === sid && ctx.cwd === project && currentTrust(ctx) &&
      getMode(sid).mode === "normal" && resolvePermission({ sessionId: sid, project, projectTrusted: true }).mode !== "readOnly";
    const marks = row.item?.notes?.marks;
    if (!marks?.length || row.item?.notes?.archived) throw Error("Active Plan task records unavailable");
    const result = await editPlanProgress(ctx, {
      alive: () => alive() && session(ctx) === sid && ctx.cwd === project && currentTrust(ctx),
      read: async () => ({ version: row.digest!, editable: editable(), tasks: marks.map(m => ({ id: m.id, text: m.text, done: m.done })) }),
      save: async (version, changes) => {
        requireTrusted(ctx, project);
        if (!editable()) throw Error("Project write permission unavailable");
        const current = workflows.planProgressRef(sid, object);
        if (current.path !== row.path || current.digest !== version || current.id !== row.id) throw Error("Plan changed; reopen progress");
        workflows.projectFileAction(sid, 'patch ' + JSON.stringify({ path: row.path, digest: version, changes }));
      },
    });
    workflowDiagnostic(ctx, result === "saved" ? t("Plan progress saved", "计划进度已保存") : t("Plan progress unchanged", "计划进度未更改"), "info");
  };
  const panels = workflowEntryActions(workflows, {
    main(ctx) { requireTrusted(ctx); dynamicContext(session(ctx), ctx); },
    workers: workers ? () => workers.listAgents() : undefined,
    workerSeatHeld: workers ? (id, kind) => workers.workerSeatHeld(id, kind) : undefined,
    stopWorker: workers ? async (ctx, id) => {
      requireTrusted(ctx);
      const sid = session(ctx);
      const record = workers.listAgents().find(item => item.id === id);
      const association = record?.cooperation as (import("../../types.js").AgentRecord["cooperation"] & { sessionId?: string });
      if (association?.sessionId !== sid || resolvePermission({ sessionId: sid, project: ctx.cwd, projectTrusted: true }).mode === "readOnly") return false;
      return workers.abort(id);
    } : undefined,
    planProgress,
    async runLimit(ctx, root, alive) {
      if (!concurrency) throw Error("Run concurrency unavailable");
      const sid = session(ctx), project = requireTrusted(ctx);
      await showRunControls(ctx, {
        alive: () => alive() && session(ctx) === sid && ctx.cwd === project && currentTrust(ctx),
        read: async () => {
          const state = concurrency.getRunConcurrency(sid, root);
          return {
            title: `${state.kind} · ${root}`,
            details: [
              `${t("Active (run / category)", "占用（本次／同类）")}: ${state.local} / ${state.active}`,
              `${t("Program seats", "程序席位")}: ${state.programSeats ?? "—"} · ${t("Waiting", "等待")}: ${state.waiting.length}`,
              ...(state.waitReason ? [state.waitReason] : []),
            ],
            actions: [], limit: `${t("Limit", "上限")}: ${state.value} (${t("Source", "来源")}: ${state.source})`,
          };
        },
        execute: async () => {},
        setLimit: async value => { requireTrusted(ctx, project); if (!alive() || session(ctx) !== sid) throw Error("Session changed"); concurrency.setRunConcurrency(sid, root, value); },
      });
    },
    decide: (ctx, action, ref, alive) => workflowCommand({ action, key: ref, alive }, ctx),
    async control(ctx, action, object, alive) {
      const sid = session(ctx), state = find(sid, object);
      if (topLevelKind(state) === "dynamic" || workflows.getLaunchService()?.controlRef(sid, object)) {
        await workflowCommand({ action, key: object, alive }, ctx);
      } else {
        // Legacy begin creates no unified launch binding. Use its original decision path.
        const legacy = ({ "pause-dispatch": "pause", "resume-dispatch": "resume", cancel: "stop" } as const)[action];
        await controlDecision(legacy, object, ctx, { scope: legacy }, controlDetail(action), alive);
      }
    },
  });
  const turns = createEntryTurns(pi, { planMode: ctx => getMode(ctx.sessionManager.getSessionId()).mode === "plan", preview: panels.showPreview, busy: () => panels.busy() || isAgentsMenuBusy(),
    valid(ctx, ref) {
      try { return panels.editable(ctx, ref).ref === ref; } catch { return false; }
    },
  });
  let sessionEpoch = 0;
  pi.on?.("session_start", () => { sessionEpoch++; });
  pi.on?.("session_shutdown", () => { sessionEpoch++; });

  pi.on?.("session_shutdown", () => { panels.reset(); pendingPreconfirm.clear(); preconfirmed.clear(); });
  const goalDashboard = (sid: string) => renderGoalDashboard(
    goalViewStates(workflows.snapshot(sid), getMode(sid).mode, workflows.goalDecision(sid).queue),
  );
  const handleEntry = async (kind: CommandKind, args: string, ctx: ExtensionContext) => {
    const entry = parseWorkflowEntry(kind, args);
    switch (entry.kind) {
      case "legacy": return false;
      case "error": workflowDiagnostic(ctx, entry.message, "error"); break;
      case "status":
        if (kind === "goal" && !ctx.hasUI) {
          workflowDiagnostic(ctx, `${goalDashboard(session(ctx))}\n/goal list · /goal help`, "info");
        } else await panels.showStatus(ctx, kind);
        break;
      case "draft": {
        if (kind === "plan" || kind === "goal") {
          const mode = getMode(session(ctx));
          const active = pi.getActiveTools();
          const name = mode.mode === "normal" && active.includes("workflow_create") ? "workflow_create" : `${kind}_write`;
          if (kind === "plan" && mode.mode === "plan" && mode.selectedObject &&
              workflows.snapshot(session(ctx)).some(state => state.object === mode.selectedObject)) {
            throw new Error(t(`Plan Mode is bound to existing object ${mode.selectedObject}. Use /plan exit before drafting a new plan.`,
              `规划模式已绑定现有对象 ${mode.selectedObject}。请先用 /plan exit 退出再起草新计划。`));
          }
          const call = { toolName: name, input: { object: mode.selectedObject, kind } };
          const permission = evaluatePermissionGate({ resolved: resolveOwnerPermission(permissionOwnerFromContext(ctx)), provenance: "forge", call });
          const blocked = evaluatePlanTool(mode, call) || (permission.block && permission.reason);
          if (blocked) throw new Error(blocked);
          checkOperation?.(name, call.input);
          const matches = pi.getAllTools().filter(tool => tool.name === name);
          const available = matches.length === 1 && !!ownedToolSources.get(name) && matches[0].sourceInfo?.path === ownedToolSources.get(name) &&
            (active.includes(name) || (disclosure.effective() && matches[0].exposure === "deferred" && active.includes("tool_search")));
          if (!available) throw new Error(t(`${name} unavailable; no draft submitted.`, `${name} 不可用，未提交起草请求。`));
        }
        await turns.submit(ctx, kind, entry.text);
        break;
      }
    }
    return true;
  };
  for (const name of ["plan", "goal", "crew", "swarm"] as const) {
    const completion = { getArgumentCompletions: (prefix: string) => workflowArgumentCompletions(name, prefix) };
    pi.registerCommand(name, { ...completion, description: `Inspect and control ${name} workflows`, handler: async (args, ctx) => {
      let notifyPreparationWarning = () => {};
      try {
        if (await handleEntry(name, args, ctx)) return;
        const tokens = args.trim() ? args.trim().split(/\s+/) : [];
        let [action = name === "plan" ? "entry" : "list", object, ...rest] = tokens;
        // The slash command is the trusted intent boundary. Inspect its matching
        // group directly before the existing business route; this read-only
        // handle never adds tools or changes confirmation/authorization rules.
        const group = name as WorkflowGroup;
        const preparation = sourceCaptureAttempted && WORKFLOW_COMMAND_ACTIONS[group].has(action)
          ? preparationHandle.prepareGroups([group], "command")
          : undefined;
        const preparationWarning = !disclosure.effective() && preparation?.unavailable.length
          ? `/${name}: workflow tools remain under the host's current loadout (${[...new Set(preparation.unavailable.map(({ reason }) => reason))].join(", ")}); continuing with existing command checks.`
          : undefined;
        notifyPreparationWarning = () => {
          if (preparationWarning) ctx.ui.notify(preparationWarning, "warning");
        };
        if (name === "goal" && action === "help") { workflowDiagnostic(ctx, workflowEntryHelp(name), "info"); return; }
        if (name === "plan" && action === "help") { notifyPreparationWarning(); workflowDiagnostic(ctx, PLAN_HELP, "info"); return; }
        if ((name === "crew" || name === "swarm") && action === "help") {
          notifyPreparationWarning();
          workflowDiagnostic(ctx, [
            workflowEntryHelp(name), `${name} control:`,
            `  /${name} list | show <object> inspect without switching or dispatching`,
            `  /${name} begin <object> {json-proposal} create the execution plan with trusted confirmation`,
            `  /${name} pause|resume|stop <object> operate only the specified ${name} execution`,
            `  /${name} accept <object> <task> independently review and accept a reported task`,
            `  /${name} rework <object> <task> [budget] authorize bounded rework of a failed task`,
            `  /${name} close <object> close the execution after all remaining tasks are accepted and stops confirmed`,
          ].join("\n"), "info");
          return;
        }
        if (name === "plan" && action === "entry") {
          const sid = session(ctx);
          workflowDiagnostic(ctx, JSON.stringify({ mode: getMode(sid), objects: workflows.snapshot(sid).map(s => s.object), help: `${PLAN_ENTRY_HINT}\n${launchUsage}` }, null, 2), "info");
          notifyPreparationWarning();
          return;
        }
        if (action === "list" || (name === "goal" && action === "dashboard")) {
          const sid = session(ctx);
          const text = name === "goal" ? goalDashboard(sid) : JSON.stringify(workflows.snapshot(sid).filter(
            state => (name !== "crew" && name !== "swarm") || topLevelKind(state) !== "dynamic",
          ), null, 2);
          workflowDiagnostic(ctx, text, "info");
          notifyPreparationWarning();
          return;
        }
        if (name === "plan" && action === "new") { ctx.ui.notify(JSON.stringify(await enterPlan("new", object, ctx), null, 2), "info"); notifyPreparationWarning(); return; }
        if (name === "plan" && action === "edit") { ctx.ui.notify(JSON.stringify(await enterPlan("edit", object, ctx), null, 2), "info"); notifyPreparationWarning(); return; }
        if (name === "plan" && action === "enter") { ctx.ui.notify(JSON.stringify(await enterPlan("enter", object, ctx), null, 2), "info"); notifyPreparationWarning(); return; }
        if (name === "plan" && action === "exit") {
          const sid = session(ctx);
          const result = await exitPlan(ctx);
          ctx.ui.notify(JSON.stringify({ ...result, mode: getMode(sid), drafts: workflows.snapshot(sid).filter(s => s.plan).map(s => s.object) }, null, 2), "info");
          notifyPreparationWarning();
          return;
        }
        if (name === "plan" && (action === "approve" || action === "approve-run" || action === "approve_run")) {
          const sid = session(ctx);
          const target = object ?? await selectObject(sid, ctx, "approve");
          const combined = action !== "approve" || rest[0] === "run";
          const result = await approve(target, ctx, combined);
          const summary = "cancelled" in result ? t("Approval cancelled", "已取消审批")
            : "notice" in result ? result.notice
            : combined ? t("Approved and authorized to run", "已批准并授权执行") : t("Approved only; nothing started", "仅批准，未启动");
          workflowDiagnostic(ctx, ctx.mode === "tui" ? `${target} · ${summary}` : JSON.stringify(result, null, 2), "info");
          notifyPreparationWarning();
          return;
        }
        if (name === "plan" && action === "progress") {
          const sid = session(ctx), target = object ?? await selectObject(sid, ctx, "progress");
          await planProgress(ctx, target, panels.scope(ctx));
          return;
        }
        if (name === "plan" && action === "run") {
          const sid = session(ctx);
          const target = object ?? await selectObject(sid, ctx, "run");
          const result = await explicitRun(target, ctx, rest[0]);
          ctx.ui.notify(JSON.stringify(result, null, 2), "info");
          notifyPreparationWarning();
          return;
        }
        if ((name === "crew" || name === "swarm") && action === "rework") {
          if (!object || !rest[0]) throw new Error(`Usage: /${name} rework <object> <task> [budget]`);
          const result = await authorizeRework(name, object, rest[0], rest[1], ctx);
          ctx.ui.notify(JSON.stringify(result, null, 2), "info");
          notifyPreparationWarning();
          return;
        }
        const controlAction = (name === "plan" || name === "crew" || name === "swarm") && ["pause", "resume", "stop"].includes(action);
        if (controlAction || (name === "plan" && ["discard", "reopen"].includes(action))) {
          const sid = session(ctx);
          const target = object ?? await selectObject(sid, ctx, action);
          const mode = getMode(sid);
          if (name !== "plan" && topLevelKind(find(sid, target)) !== name) throw new Error(`/${name} ${action} only operates on ${name} executions; ${target} is ${topLevelKind(find(sid, target))}`);
          const detail = action === "reopen" ? "Reopen creates a new UNAUTHORIZED version; old execution must be quiescent." : action === "stop" ? "Stop terminates only the specified execution and does not authorize anything." : action === "resume" ? "Resume operates only the specified execution and never restores a stopped or unapproved version." : "";
          let result: any;
          if (action === "discard" || action === "reopen") {
            const state = find(sid, target), snap = boundary(sid, target);
            const ownerProject = requireTrusted(ctx);
            const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
            if (!await ctx.ui.confirm(`Workflow ${action}: ${target}`, `Session: ${sid}\nMode: ${mode.mode}\nVersion: ${snap.version}\nDigest: ${snap.digest}\n${detail}\n\n${state.plan ?? JSON.stringify(state, null, 2)}`)) { ctx.ui.notify(JSON.stringify({ cancelled: true }), "info"); notifyPreparationWarning(); return; }
            checkBoundary(sid, target, ctx, ownerProject, snap, started, expiresAt);
            result = applyDecision(makeDecision(sid, target, action as Decision["action"], snap, expiresAt, { ...(action === "discard" && mode.selectedObject === target ? { scope: "discard-and-exit" } : {}) }));
            if (action === "discard" && getMode(sid).mode === "plan" && getMode(sid).selectedObject === target) setMode(sid, "normal", undefined, snap.epoch);
          } else {
            result = await controlDecision(action as Decision["action"], target, ctx, { scope: action }, detail);
          }
          ctx.ui.notify(JSON.stringify(result, null, 2), "info");
          notifyPreparationWarning();
          return;
        }
        if ((name === "crew" || name === "swarm") && action === "accept") {
          const sid = session(ctx);
          if (!manualAccept) throw new Error("Trusted interactive acceptance unavailable");
          if (!object || !rest[0]) throw new Error(`Usage: /${name} accept <object> <task>`);
          validateId(object, "object id");
          validateId(rest[0], "task id");
          const state = find(sid, object);
          if (!state.swarm) throw new Error(`No ${name} execution bound to ${object}`);
          if (topLevelKind(state) !== name) throw new Error(`/${name} accept only operates on ${name} executions; ${object} is ${state.mode}`);
          const result = await manualAccept(object, rest[0], ctx);
          ctx.ui.notify(JSON.stringify(result ?? { accepted: true, object, task: rest[0], mode: state.mode }, null, 2), "info");
          notifyPreparationWarning();
          return;
        }
        if (name === "goal" && (action === "pause" || action === "resume")) {
          if (rest.length) throw Error(`Usage: /goal ${action} [object]`);
          const result = await goalShortcut(session(ctx), ctx, action, object);
          workflowDiagnostic(ctx, JSON.stringify(result, null, 2), "info");
          return;
        }
        if (!object && name === "plan" && ["show", "status", "check"].includes(action)) object = await selectObject(session(ctx), ctx, action);
        if (!object) throw new Error(`Usage: /${name} <show|approve|reopen|pause|resume|stop|discard> <object>`);
        validateId(object, "object id");
        if (action === "show" || action === "status" || action === "check") {
          const state = find(session(ctx), object);
          if ((name === "crew" || name === "swarm") && topLevelKind(state) === "dynamic") throw new Error("Use /dynamic to inspect a Dynamic run");
          if (state.mappedPlans && state.proposalKind === "direct") {
            const service = workflows.getLaunchService();
            for (const task of state.swarm?.tasks ?? []) if (task.state === "ready") {
              try { service?.checkSourceForResume?.(state, task.id); }
              catch (error) { workflowDiagnostic(ctx, `${task.id}: ${String(error)}`, "warning"); }
            }
          }
          workflowDiagnostic(ctx, name === "goal" ? renderGoalDashboard(goalViewStates([state], getMode(session(ctx)).mode, workflows.goalDecision(session(ctx)).queue)) + (state.goal?.scope ? "\n" + JSON.stringify(state.goal.completed ? state.goal.scopeEvidence : workflows.scopeStatus(state.goal), null, 2) : "") : renderWorkflowPanel({ ...state, stopReceipts: workflows.stopReceipts?.(state) }), "info");
          notifyPreparationWarning();
          return;
        }
        // An idle slash command has no agent_settled event to finish the checks.
        if (name === "goal" && action === "complete" && ctx.isIdle?.()) {
          if (rest.length) throw new Error("Usage: /goal complete <object>");
          const sid = session(ctx);
          requireTrusted(ctx);
          const pending = workflows.requestGoalCompletion(sid, object);
          try {
            const { state, failures } = await workflows.completeGoal(sid, object, ctx.signal);
            ctx.ui.notify(renderGoalDashboard(goalViewStates([state], getMode(sid).mode, workflows.goalDecision(sid).queue)), failures.length ? "error" : "info");
          } catch (error) {
            if (find(sid, object).generation === pending.generation) workflows.failGoalCompletion(sid, object, String(error));
            throw error;
          }
          notifyPreparationWarning();
          return;
        }
        if (name === "goal" && (action === "attach" || action === "detach")) {
          const proposal = action === "attach" ? { maxTurns: Number(rest[0]), maxMinutes: rest[1] === undefined ? undefined : Number(rest[1]) } : undefined;
          const result = action === "attach"
            ? await confirmGoalAttach(session(ctx), object, ctx, proposal)
            : await confirmChange(session(ctx), object, ctx, "goal detach", removeGoal);
          ctx.ui.notify(JSON.stringify(result, null, 2), "info"); notifyPreparationWarning(); return;
        }
        if (name === "plan" && action === "handoff") {
          const targetSession = rest[0];
          if (!targetSession) throw new Error("Usage: /plan handoff <object> <targetSession>");
          const sid = session(ctx);
          const result = await confirmHandoff(sid, object, targetSession, ctx);
          ctx.ui.notify(JSON.stringify(result, null, 2), "info"); notifyPreparationWarning(); return;
        }
        if ((name === "crew" || name === "swarm") && action === "begin") {
          const proposal = JSON.parse(args.trim().replace(/^\S+\s+\S+\s+/, ""));
          const result = await confirmBegin(session(ctx), { ...proposal, object }, name, ctx);
          ctx.ui.notify(JSON.stringify(result, null, 2), "info"); notifyPreparationWarning(); return;
        }
        const tool = commandTools.get(`${name}_${action}`);
        if (!tool) throw new Error(`Unknown ${name} action: ${action}`);
        const options = rest.length ? JSON.parse(args.trim().replace(/^\S+\s+\S+\s+/, "")) : {};
        const result = await tool({ ...options, object }, session(ctx), ctx);
        workflowDiagnostic(ctx, JSON.stringify(result, null, 2), "info");
        notifyPreparationWarning();
      } catch (error) {
        workflowDiagnostic(ctx, error instanceof Error ? error.message : String(error), "error");
        notifyPreparationWarning();
      }
    } });
  }
  const launchArgument = (tokens: string[]) => {
    const text = tokens.join(" ").trim();
    if (!text) throw new Error("JSON argument required");
    return JSON.parse(text) as unknown;
  };
  const latestUserBasis = sessionSource;
  const pendingPreconfirm = new Map<string, symbol>();
  const preconfirmed = new Map<string, { event: TrustedWorkflowEvent; revision: string; generation: number }>();
  const controlDetail = (action: string) => action === "pause-dispatch"
    ? t("Pause future dispatch only; in-flight work and Goal supervision continue.", "仅暂停后续派工，在途任务和 Goal 监督继续。")
    : action === "cancel" ? t("Request cancellation; verify outstanding work before assuming it stopped.", "请求取消；请核实在途任务是否已停止。")
    : t("Resume dispatch under the existing authorization.", "按原授权恢复派工。");
  type PanelAction = { action: string; key: string; alive: () => boolean };
  const workflowCommand = async (input: string | PanelAction, ctx: ExtensionContext) => {
    const sid = session(ctx), panel = typeof input !== "string";
    const args = panel ? "" : input;
    const alive = panel ? input.alive : panels.scope(ctx);
    try {
      if (!alive()) return;
      const [action, ...rest] = panel ? [input.action, input.key] : args.trim().split(/\s+/).filter(Boolean);
      // Never normalize whitespace inside proposal descriptions or frozen checks.
      const jsonAfter = (count: number) => launchArgument([args.trim().replace(new RegExp(String.raw`^(?:\S+\s+){${count}}`), "")]);
      const service = workflows.getLaunchService();
      const notifyResult = (result: DecisionResult) => {
        const message = !panel ? JSON.stringify(result, null, 2) : result.status === "started"
          ? `${t("Started", "已启动")} · ${result.objectId}` : result.status === "deferred"
          ? t("Deferred. Reopen with /dynamic.", "已暂缓。可从 /dynamic 重新查看。")
          : [...result.missing, ...result.warnings].join("\n");
        workflowDiagnostic(ctx, message, result.status === "started" || result.status === "deferred" ? "info" : "warning");
      };
      if (action === "help" || !action) { workflowDiagnostic(ctx, launchUsage, "info"); return; }
      if (action === "files" || action === "report") {
        const project = requireTrusted(ctx);
        if (!sid || workflows.getDynamicHost()?.isWorker()) throw new Error("Trusted main session required");
        if (action === "report" && rest[0] === "set") {
          if (getMode(sid).mode !== "normal" || resolvePermission({ sessionId: sid, project, projectTrusted: true }).mode === "readOnly") throw new Error("Project write permission unavailable");
          const object = rest[1];
          if (!object || !workflows.snapshot(sid).some(state => state.object === object)) throw new Error("Existing session object required");
          const value = JSON.parse(args.trim().replace(/^report\s+set\s+\S+\s+/, ""));
          if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => key !== "path" && key !== "required") || (value.path !== undefined && typeof value.path !== "string") || (value.required !== undefined && typeof value.required !== "boolean")) throw new Error("Usage: /workflow report set <object> {\"path\":\"docs/result.md\",\"required\":true}");
          const state = workflows.getState(sid, object);
          const store = state.composite?.record.proposal.adapterId?.startsWith("dynamic.") ? workflows.dynamicStore<import("./dynamic/artifacts.js").Delivery>(sid) : undefined;
          const chain = resolveDeliveryFacts(state, store).chain;
          setDeliveryDeclaration(project, workflows.reportIndex(sid), chain, value);
          workflowDiagnostic(ctx, JSON.stringify({ status: "configured", chain, ...value }), "info"); return;
        }
        const usingTemplate = action === "files" && rest[0] === "use";
        const result = action === "files" ? workflows.projectFileAction(sid, args.trim().replace(/^files\s*/, ""), ctx) : readWorkflowDelivery(project, rest[0] ?? "", workflows.reportIndex(sid).get("report", rest[0])?.relative);
        if (usingTemplate) {
          const { files } = result as { files?: import("../ledger.js").FileReceipt[] };
          if (files?.length !== 1 || files[0]?.id !== rest[2] || files[0]?.revision !== rest[2])
            throw new Error("Template saved to ledger; project receipt unavailable. Retry the same revision.");
          workflowDiagnostic(ctx, JSON.stringify(result, null, 2), files[0].error ? "warning" : "info"); return;
        }
        workflowDiagnostic(ctx, JSON.stringify(result, null, 2), "info"); return;
      }
      if (!service) throw new Error("Unified workflow launch service is unavailable");
      const backend = workflowBackend(service, sid);
      if (action === "questions" || action === "answer") {
        requireTrusted(ctx);
        if (!questions) throw new Error("Coordinator messaging unavailable");
        const pending = questions.listPendingWorkerQuestions(ctx).map(({ questionId, question, context, agentId }) => ({ questionId, agentId, question, context }));
        if (action === "questions") { workflowDiagnostic(ctx, JSON.stringify(pending, null, 2), "info"); return; }
        const [id] = rest;
        const target = pending.find(q => q.questionId === id);
        const answer = args.trim().replace(/^answer\s+\S+\s*/, "");
        if (!target || !answer.trim()) throw new Error("An exact pending question ID and answer are required");
        if (!await ctx.ui.confirm("Answer Worker question (data only)", JSON.stringify({ ...target, answer }))) return;
        const result = questions.answerWorkerQuestion(target.questionId, answer, ctx);
        workflowDiagnostic(ctx, JSON.stringify(result), result.accepted ? "info" : "warning");
        return;
      }
      if (action === "update") {
        const project = requireTrusted(ctx);
        if (workflows.getDynamicHost()?.isWorker() || resolvePermission({ sessionId: sid, project, projectTrusted: true }).mode === "readOnly") throw Error("Main session write permission required");
        const updated = backend.update(rest[0]!, jsonAfter(2) as import("./arrangement.js").ArrangementUpdate);
        workflowDiagnostic(ctx, JSON.stringify({ generation: updated.generation, arrangement: updated.arrangement?.history.at(-1), settlementGaps: updated.settlementGaps, interventions: updated.swarm?.tasks.flatMap(t => t.intervention ?? []) }), "info");
        return;
      }
      if (action === "switch") {
        const project = requireTrusted(ctx);
        const [object, mode, ...tokens] = rest;
        if (!object || (mode !== "solo" && mode !== "crew" && mode !== "swarm")) throw new Error("Usage: /workflow switch <object> <solo|crew|swarm> [crew-wave-map.json]");
        const wave = tokens.length ? jsonAfter(3) as Record<string, number> : undefined;
        if (tokens.length && (!wave || typeof wave !== "object" || Array.isArray(wave))) throw new Error("Expected a Crew wave map");
        const snap = boundary(sid, object);
        const { before, next, scope, pending } = workflows.switchPreview(sid, object, mode, wave);
        const started = Date.now(), expiresAt = started + 300_000;
        const detail = JSON.stringify({ root: before.rootId, target: before.targetId, from: before.mode, to: mode,
          permissions: "unchanged", paused: before.paused, goal: before.goal, seats: mode === "solo" ? 1 : next.swarm!.seats,
          unfinished: next.swarm!.tasks.filter(t => !taskSettled(t)).map(t => ({ id: t.id, role: t.agent, claims: t.claims, dependencies: t.dependencies, wave: next.wave?.[t.id], acceptance: t.acceptance, attempts: t.attempts.length })) }, null, 2);
        if (!await ctx.ui.confirm(pending ? "Freeze dispatch only; confirm switch again after settlement" : `Switch ${object} without resetting progress or budget`, detail)) return;
        checkBoundary(sid, object, ctx, project, snap, started, expiresAt);
        if (service instanceof WorkflowLaunchService) service.checkSourceForResume(before);
        const result = workflows.switchExecution(makeDecision(sid, object, "run", snap, expiresAt, { scope }), mode, wave);
        if (!result.paused) executionChanged?.(sid);
        workflowDiagnostic(ctx, JSON.stringify({ object, mode, ownerEpoch: result.ownerEpoch, paused: result.paused }), "info");
        return;
      }
      if (action === "prepare") {
        const [objectId, targetId, kind] = rest;
        if (!objectId || !targetId || !kind || !["session", "plan", "file", "openspec"].includes(kind)) throw new Error(`Usage: /workflow ${launchUsage.split("\n")[0]}`);
        const envelope = kind === "file" || kind === "openspec" ? jsonAfter(4) as { source?: unknown; proposal?: unknown } : undefined;
        const proposal: unknown = envelope ? envelope.proposal : jsonAfter(4);
        const definitionRevision = (proposal as { definitionRevision?: number })?.definitionRevision;
        if ((proposal as WorkflowProposal | undefined)?.adapterId?.startsWith("dynamic.")) throw new Error("Use /dynamic prepare for a bound program");
        // Bind source details from the current session or Plan below; external JSON carries source and proposal.
        let basis: WorkflowBasis;
        const ctxAny = ctx as any;
        if (kind === "session") {
          basis = latestUserBasis(ctxAny).basis;
        } else if (kind === "plan") {
          const state = workflows.getState(sid, objectId);
          basis = { kind: "plan", objectId, revision: state.revision ?? 0, digest: workflows.decisionDigest(sid, objectId) };
        } else {
          if (!envelope || typeof envelope !== "object" || !envelope.source || !envelope.proposal) throw new Error(`${kind} preparation requires { source, proposal } JSON`);
          const source = envelope.source as Record<string, unknown>;
          const project = canonicalClaimPath(requireTrusted(ctx));
          if (kind === "file") {
            if (typeof source.path !== "string") throw new Error("file source requires a project-relative path");
            basis = bindWorkflowSourceSnapshot({ kind: "file", project, trustedProject: project, path: source.path, ...(typeof source.approvalRef === "string" ? { approvalRef: source.approvalRef } : {}) });
          } else {
            if (typeof source.changeId !== "string") throw new Error("OpenSpec source requires a changeId");
            basis = bindWorkflowSourceSnapshot({ kind: "openspec", project, trustedProject: project, changeId: source.changeId, ...(typeof source.approvalRef === "string" ? { approvalRef: source.approvalRef } : {}) });
          }
          const result = backend.prepare({ objectId, targetId, basis, proposal: envelope.proposal, definitionRevision });
          if (result.status === "prepared") {
            workflowDiagnostic(ctx, JSON.stringify({ ...result, prepared: { ...result.prepared, start: `/workflow start ${result.prepared.ref}`, defer: `/workflow defer ${result.prepared.ref}` } }, null, 2), "info");
          } else workflowDiagnostic(ctx, JSON.stringify(result, null, 2), "warning");
          return;
        }
        const result = backend.prepare({ objectId, targetId, basis, proposal, definitionRevision });
        if (result.status === "prepared") {
          workflowDiagnostic(ctx, JSON.stringify({ ...result, prepared: { ...result.prepared, start: `/workflow start ${result.prepared.ref}`, defer: `/workflow defer ${result.prepared.ref}` } }, null, 2), "info");
        } else workflowDiagnostic(ctx, JSON.stringify(result, null, 2), "warning");
        return;
      }
      if (action === "approve-source") {
        const owner = requireTrusted(ctx);
        if (!(service instanceof WorkflowLaunchService) || rest.length !== 1 || !rest[0]) throw new Error("Expected one current preparation reference");
        const record = service.getPrepared(rest[0]);
        const result = await service.approveSource(rest[0], sid, async prompt => {
          const title = "Approve source only (no execution or archive)";
          const approved = record?.proposal.adapterId?.startsWith("dynamic.")
            ? await confirmWorkflowScope(ctx, title, `${prompt}\n\n${workflowScopeText(record)}`, alive)
            : await ctx.ui.confirm(title, prompt);
          if (!alive()) return false;
          requireTrusted(ctx, owner);
          return approved && session(ctx) === sid;
        });
        workflowDiagnostic(ctx, result ? "Source approved only; a separate start decision is required" : "Source approval cancelled", "info");
        return;
      }
      if (["start", "preconfirm", "revoke", "defer", "attach-goal", "resume-goal"].includes(action ?? "")) {
        const ref = rest[0];
        if (!ref) throw new Error(`Usage: /workflow ${action} <preparation-ref>`);
        const prepared = backend.prepared(ref);
        const owner = requireTrusted(ctx);
        pendingPreconfirm.delete(ref);
        const previous = preconfirmed.get(ref);
        preconfirmed.delete(ref);
        if (action === "revoke") { workflowDiagnostic(ctx, "Preconfirmation revoked", "info"); return; }
        if (action !== "attach-goal" && rest.length !== 1) throw new Error("Unexpected decision arguments");
        const revision = action === "preconfirm" || previous ? workflowAutoStartRevision() : undefined;
        const generation = workflows.snapshot(sid).find(s => s.object === prepared.objectId)?.generation ?? -1;
        if (action === "preconfirm" && (!revision || prepared.proposal.supervision !== "none" || getMode(sid).mode !== "normal")) throw new Error("Preconfirmation requires global opt-in and ordinary execution in normal mode");
        if (action === "preconfirm" && service instanceof WorkflowLaunchService) service.requireApprovedSource(ref);
        if (action === "start" && previous) {
          if (!revision || previous.revision !== revision || generation !== previous.generation || getMode(sid).mode !== "normal") throw new Error("Preconfirmation revoked or stale");
          const result = backend.decide(ref, "start", previous.event);
          notifyResult(result);
          return;
        }
        const choice = action === "preconfirm" ? "start" : ({ start: "start", defer: "defer", "attach-goal": "attach_goal", "resume-goal": "resume_goal" } as const)[action as "start" | "defer" | "attach-goal" | "resume-goal"];
        const eventAction = choice;
        const trustedEvent: TrustedWorkflowEvent = {
          eventId: randomUUID(), sessionId: sid, source: ctx.mode === "rpc" ? "rpc" : "interactive",
          objectId: prepared.objectId, preparedRef: prepared.ref, action: eventAction, createdAt: Date.now(),
        };
        if (choice !== "defer") {
          const requestedGoal = choice === "attach_goal" ? (rest[1] ? jsonAfter(2) as GoalDecisionDefinition : undefined) : undefined;
          const proposalGoal = prepared.proposal.supervision === "goal" && prepared.proposal.tasks.some(task => task.checks?.length)
            ? { description: prepared.proposal.objective, checks: prepared.proposal.tasks.flatMap(task => task.checks ?? []), ...(prepared.proposal.maxMinutes !== undefined ? { maxMinutes: prepared.proposal.maxMinutes } : {}), ...(prepared.proposal.maxTurns !== undefined ? { maxTurns: prepared.proposal.maxTurns } : {}) }
            : undefined;
          const displayedGoal = choice === "attach_goal" ? requestedGoal ?? proposalGoal : workflows.snapshot(sid).find(s => s.object === prepared.objectId)?.goal;
          const title = action === "preconfirm" ? "Preconfirm once: /workflow start within five minutes (no dispatch now)" : choice === "start" ? "Start prepared workflow" : choice === "attach_goal" ? "Attach Goal supervision and run the displayed scope if not started" : "Resume original Goal supervision";
          const planScope = (choice === "start" || choice === "attach_goal") && prepared.basis.kind === "plan";
          const dynamic = prepared.proposal.adapterId?.startsWith("dynamic.");
          const scope = dynamic ? workflowScopeText(prepared) : `${basisSummary(prepared.basis)}${prepared.proposal.plans ? service.planPreview?.(sid, ref).join("; ") : ""}\n\n${JSON.stringify(prepared.proposal, null, 2)}`;
          const prompt = `${planScope ? "Approve this displayed execution scope for the already approved Plan and run it. No other permissions are granted.\n" : ""}${scope}\n\n${displayedGoal ? `Goal choice: ${choice}\\n${JSON.stringify(displayedGoal, null, 2)}\\n` : ""}This confirms only the displayed current decision; it does not imply source approval.`;
          const ticket = Symbol();
          pendingPreconfirm.set(ref, ticket);
          let confirmed: boolean;
          try {
            confirmed = dynamic ? await confirmWorkflowScope(ctx, title, prompt, alive) : await ctx.ui.confirm(title, prompt);
            if (!alive()) return;
            if (pendingPreconfirm.get(ref) !== ticket) throw new Error("Preconfirmation revoked");
          } finally {
            if (pendingPreconfirm.get(ref) === ticket) pendingPreconfirm.delete(ref);
          }
          if (!confirmed) {
            workflowDiagnostic(ctx, panel ? t("Start cancelled. Reopen with /dynamic.", "启动已取消。可从 /dynamic 重新查看。") : JSON.stringify({ status: "deferred", ref, reason: "trusted confirmation cancelled" }), "info");
            return;
          }
          if (session(ctx) !== sid || generation !== (workflows.snapshot(sid).find(s => s.object === prepared.objectId)?.generation ?? -1)) throw new Error("Workflow changed during confirmation");
          requireTrusted(ctx, owner);
          if (Date.now() >= trustedEvent.createdAt + DECISION_TTL_MS) throw new Error("Confirmation expired");
          if (action === "preconfirm" && revision) {
            if (service instanceof WorkflowLaunchService) service.requireApprovedSource(ref);
            if (revision !== workflowAutoStartRevision()) throw new Error("Preconfirmation revoked");
            preconfirmed.set(ref, { event: { ...trustedEvent, confirmPlanScope: planScope }, revision, generation });
            workflowDiagnostic(ctx, "Preconfirmed for one start within five minutes; no work dispatched", "info");
            return;
          }
          const result = backend.decide(ref, choice, { ...trustedEvent, confirmPlanScope: planScope }, requestedGoal);
          if (result.status === "started" && result.supervision === "queued") goalChanged?.(sid, true);
          notifyResult(result);
          return;
        }
        const result = backend.decide(ref, choice, trustedEvent);
        notifyResult(result);
        return;
      }
      if (["pause-dispatch", "resume-dispatch", "pause-supervision", "resume-supervision", "cancel"].includes(action ?? "")) {
        const objectId = rest[0];
        if (!objectId) throw new Error(`Usage: /workflow ${action} <object>`);
        requireTrusted(ctx);
        const mapped = ({ "pause-dispatch": "pause_dispatch", "resume-dispatch": "resume_dispatch", "pause-supervision": "pause_supervision", "resume-supervision": "resume_supervision", cancel: "cancel" } as const)[action as "pause-dispatch" | "resume-dispatch" | "pause-supervision" | "resume-supervision" | "cancel"];
        const controlRef = service.controlRef(sid, objectId);
        if (!controlRef) throw new Error("No control binding for this session and workflow");
        const event: TrustedWorkflowEvent = { eventId: randomUUID(), sessionId: sid, source: ctx.mode === "rpc" ? "rpc" : "interactive", objectId, preparedRef: controlRef, action: mapped, createdAt: Date.now() };
        const view = backend.inspect(objectId), title = `Workflow ${action}: ${objectId}`;
        const readable = panel || (view.kind === "composite" && topLevelKind(find(sid, objectId)) === "dynamic");
        const detail = readable ? [`Session: ${sid}`, `Run: ${view.rootId} · ${view.targetId}`, `Dispatch: ${view.dispatch} · Goal: ${view.supervision}`,
          ...(action.includes("supervision") ? [] : [controlDetail(action)]), ...view.reasons].join("\n") : JSON.stringify(view, null, 2);
        const confirmed = readable ? await confirmWorkflowScope(ctx, title, detail, alive) : await ctx.ui.confirm(title, detail);
        if (!alive()) throw new Error("Session changed during confirmation");
        if (!confirmed) { workflowDiagnostic(ctx, panel ? t("Control cancelled.", "已取消操作。") : JSON.stringify({ status: "deferred", reason: "trusted control confirmation cancelled" }), "info"); return; }
        requireTrusted(ctx);
        const result = backend.control(controlRef, mapped, event);
        if (result.status === "applied" && !result.reasons.length) {
          try { if (mapped === "resume_supervision") goalChanged?.(sid, true); executionChanged?.(sid); }
          catch { result.reasons.push("control committed; reconciliation pending verification; do not replay"); }
        }
        workflowDiagnostic(ctx, panel ? [result.status, objectId, ...result.reasons].join(" · ") : JSON.stringify(result, null, 2), result.status === "applied" && !result.reasons.length ? "info" : "warning");
        return;
      }
      if (action === "inspect") {
        if (!rest[0]) throw new Error("Usage: /workflow inspect <object>");
        workflowDiagnostic(ctx, JSON.stringify(backend.inspect(rest[0]), null, 2), "info");
        return;
      }
      if (action === "list") {
        requireTrusted(ctx);
        workflowDiagnostic(ctx, JSON.stringify(service.listProject(canonicalClaimPath(ctx.cwd), rest[0], rest[1] === undefined ? 20 : Number(rest[1])), null, 2), "info");
        return;
      }
      if (action === "delete") {
        const [id, version] = rest, revision = Number(version);
        if (rest.length !== 2 || !/^[1-9]\d*$/.test(version) || !Number.isSafeInteger(revision)) throw new Error("Usage: /workflow delete <definition-id> <revision>");
        const access = () => {
          const project = requireTrusted(ctx);
          if (!sid || !alive() || workflows.getDynamicHost()?.isWorker() || workflows.getLaunchService() !== service) throw new Error("Trusted main session required");
          if (getMode(sid).mode !== "normal" || resolvePermission({ sessionId: sid, project, projectTrusted: true }).mode === "readOnly") throw new Error("Project read/write permission unavailable");
          return canonicalClaimPath(project);
        };
        const project = access(), remove = service.prepareProjectRemoval(project, sid, id, revision);
        if (!await ctx.ui.confirm(`Remove saved definition ${id} v${revision}?`,
          `Project: ${project}
Only remove this /workflow save entry from the project library. Independent files, templates, runs and history are preserved.`)) return;
        if (access() !== project) throw new Error("Project changed");
        remove();
        workflowDiagnostic(ctx, `Removed saved definition ${id} v${revision} from the project library only.`, "info");
        return;
      }
      if (action === "save") {
        const [definitionId, kind] = rest;
        if (!definitionId || !kind || !["session", "plan"].includes(kind)) throw new Error("Usage: /workflow save <definition-id> <session|plan> <proposal.json>");
        requireTrusted(ctx);
        const proposal = jsonAfter(3) as WorkflowProposal;
        let basis: WorkflowBasis;
        if (kind === "session") {
          basis = latestUserBasis(ctx).basis;
        } else {
          const state = workflows.getState(sid, definitionId);
          basis = { kind: "plan", objectId: definitionId, revision: state.revision ?? 0, digest: workflows.decisionDigest(sid, definitionId) };
        }
        const revision = (proposal as WorkflowProposal & { definitionRevision?: number }).definitionRevision;
        const result = service.saveProjectDefinition(canonicalClaimPath(ctx.cwd), definitionId, revision, basis, proposal);
        workflowDiagnostic(ctx, JSON.stringify(result, null, 2), "info");
        return;
      }
      throw new Error(`Unknown workflow action: ${action ?? "(none)"}\n${launchUsage}`);
    } catch (error) { workflowDiagnostic(ctx, error instanceof Error ? error.message : String(error), "error"); }
  };
  pi.registerCommand("workflow", { description: "Prepare, start, control and inspect authorized workflows", handler: workflowCommand });
  const draftContract = 'Chat source: {"kind":"session"}; alternatives: plan, file + path, openspec + changeId. Serialize program and bindings separately as JSON strings. Formal program.final: nonempty array of bindings.checks keys. Use existing fixed project checks only; if none apply, report the gap, do not invent one. Task acceptance: ["receipt"] for typed output only; preserve independent checks.';
  const dynamicHelp = [
    workflowEntryHelp("dynamic"),
    "/dynamic prepare {objectId,targetId,objective,source,program,bindings} (for declarative source set format:typescript)", draftContract,
    "/dynamic preview <ref> | approve-source <ref> | start <ref> | defer <ref> | attach-goal <ref> <Goal JSON> | resume-goal <ref>",
    "/dynamic revise <runId> <{program,bindings}> | continue <runId> <handoff review digest> <same JSON> (review alone cannot continue)",
    "/dynamic eval {program,bindings} (read-only trial, JSON strings, final:[]; not preparation)",
    "/dynamic resize <runId> <pool> <parallel>",
    "/dynamic fill <runId> <requestId> <fragment JSON>",
    "/dynamic answer <runId> <requestId> <JSON>",
    "/dynamic list | status <runId> | history <runId> | cancel <runId> | pause-dispatch <runId> | resume-dispatch <runId>",
    "/dynamic pause-supervision <runId> | resume-supervision <runId> | switch <runId> <solo|crew|swarm>",
    "/dynamic template list | candidate <agentId> | view <revision> | save <name> <draft JSON> | derive <revision> <draft JSON>",
  ].join("\n");
  const dynamicContext = (sid: string, ctx: any) => {
    const host = workflows.getDynamicHost();
    const service = workflows.getLaunchService();
    if (!service || host?.isWorker() || !sid || session(ctx) !== sid || !currentTrust(ctx)) throw new Error("Trusted main session required");
    return { host, service };
  };
  const dynamicTrial = (draft: string, sid: string, ctx: any) => {
    dynamicContext(sid, ctx);
    return dynamicEval(draft, ctx.cwd, workflows.trustedCheckRoot(), getMode(sid).mode === "normal" && pi.getActiveTools().includes("read"), sid);
  };
  const dynamicRevision = async (sid: string, ctx: any, predecessor: string, draft: string, review?: string) => {
    const prepared = await prepareAuthoringEnvelope(draft);
    const { host } = dynamicContext(sid, ctx);
    if (review !== undefined && getMode(sid).mode !== "normal") throw new Error("Normal mode required");
    return reviseDynamic(host, sid, predecessor, prepared.raw, review, prepared.draft);
  };
  const dynamicPrepare = async (draft: string, sid: string, ctx: ExtensionContext, fromModel = false) => {
    const alive = panels.scope(ctx);
    if (fromModel) turns.requireCreation(ctx, "dynamic");
    const previousRef = fromModel ? turns.currentPreviousRef(ctx) : undefined;
    const prepared = await prepareAuthoringEnvelope(draft);
    if (!alive()) throw new Error("Session changed; prepare again");
    const { service, host } = dynamicContext(sid, ctx);
    const envelope = decode<Record<string,unknown>>(prepared.raw, "draft");
    let selected: (Template & { revision: string; scope: string }) | undefined;
    if (Object.hasOwn(envelope, "template")) {
      const { template, values, ...rest } = envelope;
      shape(template, "template", ["name"], ["scope", "revision"]);
      shape(rest, "draft", ["objectId", "targetId", "objective", "source", "bindings"], ["plans"]);
      selected = workflows.projectFileAction(sid, `template ${JSON.stringify(template)}`) as Template & { revision: string; scope: string };
      const preview = bindTemplate(workflows.trustedCheckRoot(), selected,
        typeof rest.bindings === "string" ? rest.bindings : JSON.stringify(rest.bindings), values as Record<string,unknown>);
      prepared.raw = JSON.stringify({ ...rest, program: JSON.stringify(preview.program), bindings: JSON.stringify(preview.bindings) });
    }
    const { input, ...parsed } = readCandidate(prepared.raw, sid, host);
    const { source, objective, objectId, targetId } = input;
    if (previousRef) {
      const previous = panels.editable(ctx, previousRef);
      if (objectId !== previous.objectId || targetId !== previous.targetId) {
        throw new Error(`Revise only the selected objectId ${previous.objectId} and targetId ${previous.targetId}; retry with the original identifiers.`);
      }
    }
    let basis: WorkflowBasis;
    if (source.kind === "session") basis = latestUserBasis(ctx).basis;
    else if (source.kind === "plan") {
      const state = workflows.snapshot(sid).find(state => state.object === objectId && state.plan);
      if (!state) throw new Error("Select an existing Plan");
      basis = { kind: "plan", objectId, revision: state.revision ?? 0, digest: workflows.decisionDigest(sid, objectId) };
    } else {
      const project = canonicalClaimPath(ctx.cwd);
      basis = source.kind === "file"
        ? bindWorkflowSourceSnapshot({ kind: "file", project, trustedProject: project, path: source.path! })
        : bindWorkflowSourceSnapshot({ kind: "openspec", project, trustedProject: project, changeId: source.changeId! });
    }
    const replaced = service.preparedFor(sid, objectId)?.ref;
    const result = prepareDynamic(service, { session: sid, objectId, targetId, objective, basis, plans: input.plans, ...parsed, sourceDraft: prepared.draft }, host);
    if (result.status === "prepared") {
      panels.remember(result.prepared, { preview: parsed.preview, sourceDraft: prepared.draft, previousRef }, replaced);
      if (fromModel) turns.prepared(ctx, result.prepared.ref);
    }
    if (selected) return { ...result, template: { name: selected.name, scope: selected.scope, revision: selected.revision } };
    return prepared.draft ? { ...result, sourceDraft: prepared.draft, locations: prepared.locations } : result;
  };
  const dynamicStatus = (sid: string, ctx: any, runId?: string) => {
    const { service, host } = dynamicContext(sid, ctx);
    const views = inspectDynamic(service, sid, workflows.snapshot(sid), host);
    const workerQuestions = questions?.listPendingWorkerQuestions(ctx).map(({ questionId, question, context, agentId, attempt }) =>
      ({ kind: "worker-question", questionId, agentId, attempt, question, context, nextAction: "answer_worker_question" })) ?? [];
    const withWorkers = views.map(view => {
      try {
        const snapshot = workflows.dynamicStore<OwnerState>(sid).read(view.runId);
        const inbox = ownerInbox(snapshot);
        let report: ReturnType<typeof readWorkflowDelivery> | undefined;
        try {
          const chain = snapshot.definition.succession ? resolveDeliveryFacts(workflows.getState(sid, view.objectId), workflows.dynamicStore(sid)).chain : view.runId;
          const path = workflows.reportIndex(sid).get("report", chain)?.relative;
          if (path) report = readWorkflowDelivery(ctx.cwd, chain, path);
        } catch { /* retain pending requests when the report is unavailable */ }
        return { ...view, ...inbox, ...(report && report.status === "available" && { report: report.reference }), workerQuestions: workerQuestions.filter(q => Object.hasOwn(snapshot.state.pending, q.agentId)) };
      } catch { return { ...view, pending: [], workerQuestions: [], missingReference: "Check original Dynamic checkpoint" }; }
    });
    if (!runId) return withWorkers;
    const view = withWorkers.find(item => item.runId === runId);
    if (!view) throw new Error("Unknown Dynamic run in this session");
    return view;
  };
  // Historical roots are discoverable, never candidates for control. Follow
  // only durable, reciprocal links from this session's current workflow heads.
  const supersededRoots = (sid: string, heads: Iterable<string>) => {
    const history = new Map<string, string>();
    const store = workflows.dynamicStore<{ control: { frozen: boolean } }>(sid);
    for (const head of heads) {
      let root = head;
      try {
        while (true) {
          const link = store.read(root).definition.succession;
          if (!link || history.has(link.predecessor)) break;
          const { snapshot, events } = store.history(link.predecessor);
          const last = events.at(-1);
          if (!snapshot.state.control.frozen || snapshot.seq !== link.seq + 1 ||
              last?.operation !== `superseded:${root}` || last.change?.root !== root || last.change?.review !== link.review) break;
          history.set(link.predecessor, root);
          root = link.predecessor;
        }
      } catch { /* Unverified history must not hide current heads or grant access. */ }
    }
    return history;
  };
  const dynamicTemplate = async (args: string, sid: string, ctx: ExtensionContext, fromModel = false) => {
    const { host } = dynamicContext(sid, ctx);
    const store = workflows.dynamicStore(sid);
    const [action, key, ...extra] = args.trim().split(/\s+/);
    if (action === "candidate" && key && !extra.length && host?.reference) return host.reference(sid, key);
    if (action === "list") {
      const files = workflows.projectFileAction(sid, "templates") as Array<{ scope: string; revision: string; name?: string; purpose?: string }>;
      const local = store.templates().filter(t => !files.some(f => f.scope === "project" && f.revision === t.revision))
        .map(({ name, revision, parent, parameters, defaults }) => ({ name, revision, parent, parameters, defaults, scope: "ledger" }));
      return [...files, ...local].filter(t => !key || `${t.name} ${"purpose" in t ? t.purpose : ""}`.includes([key,...extra].join(" ")));
    }
    if (action === "view" && key && !extra.length) return store.view(key);
    if (!key || !["save", "derive"].includes(action) || getMode(sid).mode !== "normal") throw new Error(dynamicHelp);
    // Both save and derive publish a new template-linked workflow.json, not a revision of a running root.
    if (fromModel) turns.requireCreation(ctx, "dynamic", "template");
    const draft = args.trim().replace(/^\S+\s+\S+\s+/, "");
    const prepared = await prepareAuthoringEnvelope(draft);
    if (dynamicContext(sid, ctx).host !== host || getMode(sid).mode !== "normal") throw new Error("Dynamic owner changed");
    const { info, ...raw } = decode<Record<string,unknown>>(prepared.raw, "draft");
    if (info !== undefined && action !== "save") throw Error("Use template save for new template metadata");
    const { preview, programDigest } = readCandidate(JSON.stringify(raw), sid, host);
    const { ledger, files, ...result } = action === "save" ? store.save(key, preview, undefined, prepared.draft, info as import("./dynamic/store.js").TemplateInfo) : store.derive(key, preview, prepared.draft);
    return { dispatched: false, programDigest, result, ledger, files, ...(prepared.draft && { sourceDraft: prepared.draft, locations: prepared.locations }) };
  };
  pi.registerCommand("dynamic", { getArgumentCompletions: prefix => workflowArgumentCompletions("dynamic", prefix), description: "Dynamic workflows / 动态工作流", handler: async (args, ctx) => {
    const [action, key, ...extra] = args.trim().split(/\s+/);
    const notify = (value: unknown, level: "info" | "error" = "info") => {
      try {
        const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
        if (action === "help" || action === "list" || action === "status") workflowDiagnostic(ctx, text, level);
        else ctx.ui?.notify(text, level);
      } catch { /* display only */ }
    };
    try {
      if (await handleEntry("dynamic", args, ctx)) return;
      if (action === "help") return notify(dynamicHelp);
      if (action === "edit") {
        const text = args.replace(/^\s*edit\s?/, "");
        const target = await panels.selectEdit(ctx, text);
        if (target) await turns.submit(ctx, "dynamic", text, target.ref, { objectId: target.objectId, targetId: target.targetId });
        return;
      }
      if (sourceCaptureAttempted && WORKFLOW_COMMAND_ACTIONS.dynamic.has(action)) preparationHandle.prepareGroups(["dynamic"], "command");
      const sid = session(ctx), { service, host } = dynamicContext(sid, ctx);
      const payload = args.trim().replace(/^\S+\s*/, "");
      if (action === "prepare") return notify(await dynamicPrepare(payload, sid, ctx));
      if (action === "eval") return notify(dynamicTrial(payload, sid, ctx));
      if (action === "template") return notify(await dynamicTemplate(payload, sid, ctx));
      if (action === "revise" || action === "continue") {
        const apply = action === "continue";
        if (!key || !extra[0] || (apply && (!extra[1] || getMode(sid).mode !== "normal"))) throw new Error(dynamicHelp);
        const draft = payload.replace(apply ? /^\S+\s+\S+\s+/ : /^\S+\s+/, "");
        return notify(await dynamicRevision(sid, ctx, key, draft, apply ? extra[0] : undefined));
      }
      if (action === "resize") {
        if (!host?.resize || !key || extra.length !== 2 || !/^[1-9]\d*$/.test(extra[1]) || getMode(sid).mode !== "normal") throw new Error(dynamicHelp);
        const state = dynamicRoots(workflows.snapshot(sid), sid).get(key);
        if (!state || !workflows.executionAuthorized(sid, state.object)) throw new Error("Select an authorized Dynamic run");
        service.checkSourceForResume?.(state);
        return notify(host.resize(sid, key, extra[0], Number(extra[1])));
      }
      if (action === "fill") {
        if (!host?.fill || !key || !extra[0]) throw new Error("Current pending fill required");
        host.fill(sid, key, extra[0], payload.replace(/^\S+\s+\S+\s+/, ""));
        return notify({ status: "installed" });
      }
      if (action === "answer") {
        const request = extra[0], raw = payload.replace(/^\S+\s+\S+\s+/, "");
        const question = key && host?.details?.(sid, key)?.questions.find(q => q.id === request);
        if (!question || !host?.answer || !ctx.hasUI || typeof ctx.ui.confirm !== "function") throw new Error("Current pending question required");
        if (!await ctx.ui.confirm("Answer Dynamic question (data only)", JSON.stringify({ key, question, raw }))) return;
        if (dynamicContext(sid, ctx).host !== host) throw new Error("Dynamic owner changed");
        host.answer(sid, key, request, raw);
        return notify({ status: "answered" });
      }
      if (action === "list" && !key) {
        const heads = dynamicRoots(workflows.snapshot(sid), sid);
        const history = heads.size ? [...supersededRoots(sid, heads.keys())] : [];
        return notify([...inspectDynamic(service, sid, workflows.snapshot(sid), host),
          ...history.map(([runId, successor]) => ({ runId, successor, status: "superseded", nextAction: `/dynamic history ${runId}` }))]);
      }
      if (action === "list" || action === "status") return notify(dynamicStatus(sid, ctx, key));
      if (["preview", "approve-source", "start", "defer", "attach-goal", "resume-goal", "preconfirm", "revoke"].includes(action)) {
        const prepared = key && service.getPrepared(key);
        if (!prepared || prepared.sessionId !== sid || !prepared.proposal.adapterId?.startsWith("dynamic.")) throw new Error("Select a current Dynamic preparation");
        if (action === "preview") return notify(prepared);
        return await workflowCommand(args, ctx);
      }
      if (!["history", "cancel", "pause-dispatch", "resume-dispatch", "pause-supervision", "resume-supervision", "switch"].includes(action)) throw new Error(dynamicHelp);
      const roots = dynamicRoots(workflows.snapshot(sid), sid);
      const state = key && roots.get(key);
      if (action === "history" && key && (state || (roots.size && supersededRoots(sid, roots.keys()).has(key))))
        return notify(host?.history?.(sid, key) ?? { reason: "History unavailable" });
      if (!state) return notify({ reason: "Select one runId", candidates: dynamicStatus(sid, ctx) });
      if (action !== "switch" && extra.length) throw new Error(dynamicHelp);
      return await workflowCommand(`${action} ${state.object}${payload.slice(key.length)}`, ctx);
    } catch (error) { notify(error instanceof Error ? error.message : String(error), "error"); }
  } });
  const objectSchema = Type.Object({ object: Type.String({ minLength: 1 }) }, { additionalProperties: false });
  const optionalObjectSchema = Type.Object({ object: Type.Optional(Type.String({ minLength: 1 })) });
  const definitions = new Map<string, ToolDefinition>();
  let checkOperation: ((name: string, input: any) => void) | undefined;
  const register = (name: string, description: string, parameters: any, execute: (args: any, sid: string, ctx: any, signal?: AbortSignal) => unknown | Promise<unknown>) => {
    commandTools.set(name, execute);
    definitions.set(name, { name, label: name, description, parameters, execute: async (_id, args, signal, _update, ctx) => {
      const sid = session(ctx);
      if (workflows.getDynamicHost?.()?.isWorker()) throw Error("Main session required");
      if (name !== "workflow_update" && name !== "workflow_archive") checkOperation?.(name, args);
      const call = { toolName: name, input: args as Record<string, unknown> };
      const blocked = evaluatePlanTool(getMode(sid), call);
      if (blocked) throw Error(blocked);
      const permission = evaluatePermissionGate({ resolved: resolveOwnerPermission(permissionOwnerFromContext(ctx)), provenance: "forge", call });
      if (permission.block) throw Error(permission.reason);
      if ((name === "plan_write" || name === "goal_write") && turns.draftKind(ctx) && !(args as { patch?: unknown }).patch && (name !== "plan_write" || workflows.hasCurrentOwner(sid))) {
        const { object } = args as { object: string };
        if (workflows.snapshot(sid).some(state => state.object === object)) {
          throw new Error(`Object ${object} already exists; choose a new draft ID.`);
        }
      }
      const result = await execute(args, sid, ctx, signal);
      const object = (args as { object?: string }).object;
      if (object && ["plan_show", "plan_write", "crew_begin", "swarm_begin", "swarm_update"].includes(name) && !(result as any)?.cancelled && !(result as any)?.item)
        workflows.focusObject?.(sid, object);
      if (name === "workflow_create" || name === "workflow_show" || name === "workflow_update") {
        const { id, kind, path, digest, revision, status } = result as Record<string, unknown>;
        return { ...output(result), details: { id, kind, path, digest, revision, status } };
      }
      if ((name === "plan_write" || name === "goal_write" || name === "dynamic_template" || name === "crew_begin" || name === "swarm_begin") && (result as any)?.files) {
        const files = (result as { files: import("../ledger.js").FileReceipt[] }).files;
        const errors = files.filter(file => file.error);
        if (errors.length || !files.length) {
          const error = errors.map(file => `${file.path}: ${file.error}`).join("; ") || "No project file receipt; check the original before continuing";
          const partial = { error: `Original not saved or unconfirmed: ${error}`, ...result as object,
            effect: workflows.hasCurrentOwner(sid) ? "Ledger saved; see individual file receipts" : "Session draft only; no project original saved" };
          return { ...output(partial), details: partial, isError: true };
        }
      }
      return output(result);
    } });
    disclosure.register(conciseTool(definitions.get(name)!));
  };
  const documentGuide = "risks: string. Plan: top-level acceptance, tasks only {text,id?,done?,evidence?}; nonGoals/requirements/checkPurposes Plan only. Crew/Swarm tasks may add role/wave/dependsOn/acceptance. Goal only: stopConditions and budgets; no tasks.";
  register("workflow_create", `Save a project draft only. ${documentGuide} To supervise use goal_start.`, documentSchemas.create, (args, sid, ctx) => {
    if (args.kind === "crew" || args.kind === "swarm") turns.requireCreation(ctx, args.kind);
    const { project, index } = workflows.projectWriter(sid, ctx);
    const input = newDocument(args);
    const issues = bindDocumentSources(project, input.notes?.work);
    const receipt = createProjectDocument(project, index, input);
    workflows.rememberDocument(sid, project, receipt);
    return { ...receipt, issues, dispatched: false };
  });
  register("workflow_update", `Patch original only (not Dynamic). ${documentGuide} Tasks: id edits supplied fields, id+remove deletes, text without id adds. closed records completion, not settlement; Plan needs all done and results.`, documentSchemas.update, ({ path, digest, patch }, sid, ctx) => {
    const { project, index } = workflows.projectWriter(sid, ctx);
    const ref = { path, digest };
    const { kind } = original(project, ref);
    checkOperation?.("workflow_update", { kind });
    const fields = documentFields(kind, patch);
    const issues = bindDocumentSources(project, fields.notes?.work);
    const receipt = updateProjectDocument(project, index, ref, fields);
    workflows.rememberDocument(sid, project, receipt);
    return { ...receipt, issues };
  });
  register("workflow_list", "Find open project originals by default. Session scope lists managed objects only (no project filters).", documentSchemas.list, ({ scope, ...query }, sid, ctx) => {
    if (scope === "session") {
      if (Object.keys(query).length) throw Error("Session scope takes no project filters");
      return { scope, ...workflows.snapshotView(sid) };
    }
    return { scope: "project", ...workflows.projectOriginals(sid, query, false, ctx) };
  });
  const readDocument = (sid: string, ctx: ExtensionContext, path: string) => {
    const { items, issues } = workflows.projectOriginals(sid, { path, status: "all", detail: true }, false, ctx);
    const row = items[0];
    if (!row?.digest) throw Error(`${path}: ${issues.find(issue => issue.path === path)?.error ?? "original not found; locate with workflow_list"}`);
    return { ...row, path, digest: row.digest, issues };
  };
  register("workflow_show", "Read project path or managed session object. No execution or transfer of control.", documentSchemas.show, ({ path, object }, sid, ctx) => {
    if (path) return { scope: "project", ...readDocument(sid, ctx, path), dispatched: false };
    const state = find(sid, object);
    return { scope: "session", state, ...(state.swarm && { stopReceipts: workflows.stopReceipts(state) }) };
  });
  register("workflow_validate", "Check original structure only, without running checks.", documentSchemas.validate, ({ path }, sid, ctx) => {
    const row = readDocument(sid, ctx, path);
    const validation = validateProjectDocument(canonicalClaimPath(ctx.cwd), row);
    return { ...validation, issues: row.issues };
  });
  register("workflow_archive", "Archive one completed document, keeping history. Does not close runs.", documentSchemas.archive, (ref, sid, ctx) => {
    const { project, index } = workflows.projectWriter(sid, ctx);
    checkOperation?.("workflow_archive", { kind: original(project, ref).kind });
    const [receipt] = archiveProjectDocuments(project, index, [ref]);
    if ("error" in receipt) throw Error(`${ref.path}: ${receipt.error}`);
    return { ...receipt, dispatched: false };
  });
  register("dynamic_prepare", "Preview JSON {objectId,targetId,objective,source:{kind:session|plan|file + path|openspec + changeId},program,bindings} (last two JSON strings). program.final: existing bindings.checks keys; receipt for typed output only. Optional plans:[{kind:plan,objectId,revision,digest,links:[{task:stage ID,entry:number}]}]. Or template:{name,scope?,revision?}+values+bindings, ledger revision or candidate:{agentId,version,digest}. predecessor revises; see dynamic-workflow.", Type.Object({ draft: Type.String(), predecessor: Type.Optional(Type.String()) }, { additionalProperties: false }), (args, sid, ctx) => {
    if (args.predecessor === undefined) return dynamicPrepare(args.draft, sid, ctx, true);
    turns.revisionStarted(ctx);
    return dynamicRevision(sid, ctx, args.predecessor, args.draft);
  });
  register("dynamic_eval", evalDescription, evalParameters, (args, sid, ctx) => dynamicTrial(args.draft, sid, ctx));
  register("dynamic_status", "Inspect Dynamic roots and pending requests in this session without control", Type.Object({ runId: Type.Optional(Type.String()) }, { additionalProperties: false }), (args, sid, ctx) => dynamicStatus(sid, ctx, args.runId));
  register("dynamic_respond", "Answer a technical ask, fill a bounded hole, or continue a handoff revision with identical draft and review digest (not review-only). Do not substitute for a user decision; Worker questions use answer_worker_question.", Type.Object({
    action: Type.Union([Type.Literal("answer"), Type.Literal("fill"), Type.Literal("continue")]),
    runId: Type.String({ minLength: 1 }), requestId: Type.Optional(Type.String({ minLength: 1 })),
    value: Type.Optional(Type.String()), draft: Type.Optional(Type.String()), review: Type.Optional(Type.String()),
  }, { additionalProperties: false }), (args, sid, ctx) => {
    const { host } = dynamicContext(sid, ctx);
    if (getMode(sid).mode !== "normal") throw new Error("Normal mode required");
    if (args.action === "continue") {
      if (!args.review || !args.draft || args.requestId !== undefined || args.value !== undefined) throw new Error("continue requires review and the same draft");
      return dynamicRevision(sid, ctx, args.runId, args.draft, args.review);
    }
    if (!args.requestId || typeof args.value !== "string" || args.draft !== undefined || args.review !== undefined) throw new Error("answer and fill require requestId and JSON value");
    if (!host || !["answer", "fill"].includes(args.action)) throw new Error("Unknown Dynamic response");
    const state = dynamicRoots(workflows.snapshot(sid), sid).get(args.runId);
    if (!state) throw new Error("Unknown Dynamic run in this session");
    const store = workflows.dynamicStore<OwnerState>(sid);
    if (alreadyResponded(store, args.runId, args.action, args.requestId, args.value)) return { status: "already processed", requestId: args.requestId };
    const snapshot = store.read(args.runId);
    if (state.ownerEpoch !== snapshot.state.control.ownerEpoch || state.composite?.modeEpoch !== getMode(sid).epoch ||
        workflows.trustedCheckRoot() !== snapshot.project || !ownerPermissionCurrent(state, snapshot)) throw new Error("Dynamic owner changed");
    if (args.action === "answer") {
      const ask = ownerInbox(snapshot).pending.find(p => p.kind === "ask" && p.requestId === args.requestId);
      if (ask && "userOnly" in ask && ask.userOnly) throw new Error(`User decision required: ${ask.nextAction}`);
      if (!host.answer) throw new Error("Dynamic answer unavailable");
      host.answer(sid, args.runId, args.requestId, args.value);
      return { status: "answered" };
    }
    if (!host?.fill) throw new Error("Dynamic fill unavailable");
    host.fill(sid, args.runId, args.requestId, args.value);
    return { status: "installed" };
  });
  register("dynamic_template", "list [name/purpose], view <revision>, save <name> <draft JSON incl info:{purpose,descriptions,defaults}>, derive <revision> <draft JSON>, candidate <agentId> for Agent output. No launch.", Type.Object({ request: Type.String() }, { additionalProperties: false }), (args, sid, ctx) => dynamicTemplate(args.request, sid, ctx, true));
  const removeGoal = (state: WorkflowState) => {
    const goal = state.goal;
    if (!goal) throw new Error("No goal");
    if (goal.activity || goal.activeSince !== undefined || goal.completionRequested || goal.completed || goal.completionEvidence?.length || goal.completionFailures?.length || goal.elapsedMinutes !== 0 || goal.turnsUsed !== 0 || goal.noProgress !== 0 || goal.lastTurnId || goal.progressEventIds?.length) {
      throw new Error("Goal has usage, evidence or unsettled responsibility; preserve the original record and pause supervision instead");
    }
    // Removing a Goal must not turn Goal-only legacy work into ordinary work.
    const auth = state.executionAuthorization;
    if (state.swarm && (!auth?.decisionId || auth.session !== state.session || !state.consumed.includes(auth.decisionId) || !executionAuthorized(state))) {
      throw new Error("Independent execution authorization required before detaching this Goal; pause supervision instead");
    }
    delete state.goal;
  };
  const confirmChange = async (sid: string, object: string, ctx: any, action: string, apply: (state: WorkflowState) => void, proposal?: unknown) => {
    validateId(object, "object id");
    const state = find(sid, object), generation = state.generation;
    const ownerProject = requireTrusted(ctx);
    const digest = workflows.decisionDigest(sid, object);
    const epoch = getMode(sid).epoch, started = Date.now();
    const binding = workflows.getLaunchService?.()?.currentGoalBinding?.(sid);
    const effect = action === "goal approve" ? binding && process.env.PI_FORGE_AUTO_WAKE_ENABLED !== "0"
      ? "Freeze checks and allow bounded automatic continuation in this session. No Worker execution authority is added."
      : "Freeze the Goal and checks only. Automatic continuation is unavailable." : undefined;
    if (!await ctx.ui.confirm(`Workflow ${action}: ${object}`, `Session: ${sid}
Generation: ${generation}
Digest: ${digest}

${JSON.stringify({ effect, state, proposal }, null, 2)}`)) return { cancelled: true };
    if (session(ctx) !== sid) throw new Error("Session changed during confirmation");
    if (getMode(sid).epoch !== epoch) throw new Error("Session mode changed during confirmation");
    if (Date.now() - started > DECISION_TTL_MS) throw new Error("Trusted confirmation expired; no change was applied");
    const current = find(sid, object);
    if (current.generation !== generation || workflows.decisionDigest(sid, object) !== digest) throw new Error("Workflow changed during confirmation");
    requireTrusted(ctx, ownerProject);
    if (action.startsWith("goal ") && (current.stopped || current.swarm?.state === "stopped" || current.goal?.completed)) throw new Error("terminal workflow or completed Goal cannot change supervision");
    if (action === "goal approve" && binding && current.goal && process.env.PI_FORGE_AUTO_WAKE_ENABLED !== "0") {
      current.goal.binding = binding;
      current.goal.id = randomUUID();
      if (!matchesGoalBinding(current.goal, workflows.getLaunchService?.()?.currentGoalBinding?.(sid))) throw new Error("Model changed during confirmation");
    }
    apply(current);
    if (action === "goal approve" && current.goal?.binding) noteGoalContinuation(current, `approve:${current.goal.id}`);
    const saved = save(current, generation);
    if (action.startsWith("goal ")) goalChanged?.(sid, action === "goal resume" || action === "goal approve");
    return action.startsWith("goal ") ? { ...saved, effect: effect ?? action, supervision: supervisionStatus(saved) } : saved;
  };
  const confirmHandoff = async (sid: string, object: string, targetSession: string, ctx: any) => {
    if (!targetSession || targetSession === sid) throw new Error("Handoff target session required and must differ");
    validateId(object, "object id");
    requireTrusted(ctx);
    const state = find(sid, object);
    const report = !workflows.getDynamicHost()?.isWorker() ? writeWorkflowDelivery({ project: ctx.cwd, state,
      store: state.composite?.record.proposal.adapterId?.startsWith("dynamic.") ? workflows.dynamicStore(sid) : undefined,
      index: workflows.reportIndex(sid), trigger: "handoff", writable: getMode(sid).mode === "normal" && resolvePermission({ sessionId: sid, project: ctx.cwd, projectTrusted: true }).mode !== "readOnly" }) : undefined;
    return { status: "not-transferred", report, object, next: "Resume in the original session or prepare an independent draft from project documents. No execution or Goal was transferred." };
  };

  const budget = (args: any) => {
    const maxMinutes = args.maxMinutes ?? 4320, maxTurns = args.maxTurns;
    if (!Number.isFinite(maxMinutes) || maxMinutes <= 0 || !Number.isSafeInteger(maxTurns) || maxTurns <= 0) throw new Error("Goal requires finite positive minutes and integer turns");
    return { maxMinutes, maxTurns, elapsedMinutes: 0, turnsUsed: 0, noProgress: 0 };
  };
  const confirmGoalAttach = async (sid: string, object: string, ctx: any, args: any, signal?: AbortSignal) => {
    validateId(object, "object id");
    const state = find(sid, object), generation = state.generation;
    if (state.goal) throw new Error("Goal already attached");
    const proposal = structuredClone(args);
    let description = proposal.description, checks = proposal.checks;
    if (description === undefined && checks === undefined && state.plan && executionAuthorized(state)) {
      const plan = parsePlan(state.plan);
      if (plan.status === "approved") { description = plan.goal; checks = plan.checks; }
    }
    if (typeof description !== "string" || !description.trim() || !Array.isArray(checks) || !checks.length) throw new Error("Goal description and checks required from an approved, execution-authorized plan or explicit proposal");
    for (const check of checks) {
      if (!check || (check.kind === "shell" ? typeof check.cmd !== "string" || !check.cmd.trim() || (check.timeoutSec !== undefined && (!Number.isFinite(check.timeoutSec) || check.timeoutSec <= 0)) : check.kind !== "contains" || typeof check.file !== "string" || !check.file.trim() || typeof check.text !== "string" || !check.text.trim())) throw new Error("Invalid goal check");
    }
    const goal = { ...budget(proposal), description, checks: structuredClone(checks) };
    if (signal?.aborted) throw new Error("Goal attachment cancelled");
    const ownerProject = requireTrusted(ctx);
    const digest = workflows.decisionDigest(sid, object);
    const epoch = getMode(sid).epoch, started = Date.now();
    const binding = workflows.getLaunchService?.()?.currentGoalBinding?.(sid);
    const shellChecks = goal.checks.filter((c: any) => c.kind === "shell");
    const shellNotice = shellChecks.length
      ? `\n\nSHELL CHECKS (separate authorization, host-executed, bounded timeout):\n` + shellChecks.map((c: any, i: number) => `#${i + 1}: ${c.cmd} (timeout ${c.timeoutSec ?? 120}s; side effects and repeat execution possible)`).join("\n")
      : "";
    if (!await ctx.ui.confirm(`Workflow goal attach: ${object}`, `Session: ${sid}\nGeneration: ${generation}\nDigest: ${digest}\n\n${JSON.stringify({ supervision: binding ? "bounded automatic continuation" : supervisionUnverified, state, proposal: goal }, null, 2)}${shellNotice}`)) return { cancelled: true };
    if (signal?.aborted) throw new Error("Goal attachment cancelled");
    if (session(ctx) !== sid) throw new Error("Session changed during confirmation");
    if (getMode(sid).epoch !== epoch) throw new Error("Session mode changed during confirmation");
    if (Date.now() - started > DECISION_TTL_MS) throw new Error("Trusted confirmation expired; goal was not attached");
    const current = find(sid, object);
    if (current.generation !== generation || workflows.decisionDigest(sid, object) !== digest) throw new Error("Workflow changed during confirmation");
    requireTrusted(ctx, ownerProject);
    if (current.stopped || current.swarm?.state === "stopped") throw new Error("terminal workflow cannot attach a Goal");
    const candidate = { ...current, goal: { ...goal, id: randomUUID(), binding, startedAt: Date.now(), authorization: goalDigest(goal) } };
    const decision = judgeSupervision(candidate, workflows.getLaunchService?.()?.currentGoalBinding?.(sid), "enqueue");
    if (decision.status === "blocked" || current.plan && !executionAuthorized(current)) return { status: "blocked", object,
      reason: decision.status === "blocked" ? decision.reasons.join("; ") : "Plan execution authorization required", nextAction: "No Goal attached. Check the original session and model." };
    noteGoalContinuation(candidate, `attach:${candidate.goal.id}`);
    const saved = save(candidate, generation);
    goalChanged?.(sid, true);
    return { status: "attached", object, supervision: supervisionStatus(saved) };
  };
  const taskSchema = Type.Object({ id: Type.String({ minLength: 1 }), description: Type.String({ minLength: 1 }), dependencies: Type.Array(Type.String()), claims: Type.Optional(Type.Array(Type.Object({ path: Type.String({ minLength: 1 }), mode: Type.Union([Type.Literal("read"), Type.Literal("write"), Type.Literal("exclusive")]) }))), acceptance: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }), checks: Type.Optional(Type.Array(Type.Object({ kind: Type.Literal("contains"), file: Type.String({ minLength: 1 }), text: Type.String({ minLength: 1 }) }), { minItems: 1 })), wave: Type.Optional(Type.Integer({ minimum: 1 })), agent: Type.Optional(Type.String({ minLength: 1 })), isolation: Type.Optional(Type.Literal("worktree")) });
  const workRecordSchema = Type.Object({
    agreement: Type.Optional(Type.String()), tentative: Type.Optional(Type.Array(Type.String())),
    feedback: Type.Optional(Type.Array(Type.String())), reason: Type.Optional(Type.String()), stopPoint: Type.Optional(Type.String()),
    sources: Type.Optional(Type.Array(Type.Object({ kind: Type.Union([Type.Literal("plan"), Type.Literal("file"), Type.Literal("openspec")]),
      id: Type.String(), task: Type.Optional(Type.String()), entry: Type.Optional(Type.String()),
      revision: Type.Optional(Type.Union([Type.Integer(), Type.String()])), digest: Type.Optional(Type.String()) }, { additionalProperties: false }))),
  }, { additionalProperties: false });
  const beginSchema = Type.Object({ update: Type.Optional(Type.Object({ generation: Type.Integer(), reason: Type.String(),
    control: Type.Optional(Type.Object({ task: Type.String(), callId: Type.Optional(Type.String()), action: Type.Union([Type.Literal("cancel"), Type.Literal("finish"), Type.Literal("correct")]) })),
    tasks: Type.Array(taskSchema), tentative: Type.Optional(Type.Array(Type.String())), remove: Type.Optional(Type.Array(Type.String())) }, { additionalProperties: false })), record: Type.Optional(workRecordSchema), recordOnly: Type.Optional(Type.Boolean()), generation: Type.Optional(Type.Integer()), object: Type.String({ minLength: 1 }), objective: Type.Optional(Type.String({ minLength: 1 })), seats: Type.Optional(Type.Integer({ minimum: 1 })), tasks: Type.Optional(Type.Array(taskSchema, { minItems: 1 })) }, { additionalProperties: false });
  const defaultTaskAgent = (claims: Array<{ mode: string }>) =>
    claims.length > 0 && claims.every(c => c.mode === "read") ? "Explore" : "general-purpose";
  const begin = (sid: string, args: any, mode: "crew" | "swarm", state: WorkflowState) => {
    if (state.mode !== "solo" || state.swarm) throw new Error("Execution mode already active");
    if (!args.objective?.trim() || !Array.isArray(args.tasks) || !args.tasks.length || !Number.isSafeInteger(args.seats ?? 4) || (args.seats ?? 4) < 1) throw new Error("Invalid execution plan");
    const ids = new Set<string>();
    const normalized: Array<{ task: any; claims: any[]; agent: string }> = [];
    for (const task of args.tasks) {
      validateId(task.id, "task id");
      if (mode === "crew" && (!Number.isSafeInteger(task.wave) || task.wave < 1)) throw new Error(`Crew task ${task.id}: set wave to a positive integer`);
      if (ids.has(task.id) || !task.description?.trim() || !Array.isArray(task.dependencies) || !Array.isArray(task.acceptance) || !task.acceptance.length || task.acceptance.some((criterion: any) => typeof criterion !== "string" || !criterion.trim())) throw new Error("Invalid or duplicate task");
      const claims = task.claims ?? [];
      if (!Array.isArray(claims)) throw new Error("Invalid task claims");
      ids.add(task.id);
      for (const claim of claims) { normalizeSwarmPath(claim.path); if (!["read", "write", "exclusive"].includes(claim.mode)) throw new Error("Invalid claim mode"); }
      if (task.agent !== undefined) {
        if (typeof task.agent !== "string" || !task.agent.trim()) throw new Error("Invalid task agent");
        if (!isValidType(task.agent)) throw new Error(`Unavailable role: ${task.agent}`);
      }
      if (task.isolation !== undefined && task.isolation !== "worktree") throw new Error("Invalid isolation: only worktree is supported");
      if (task.checks !== undefined) {
        if (!Array.isArray(task.checks) || !task.checks.length || task.checks.length !== task.acceptance.length) throw new Error("Checks must cover every acceptance criterion");
        for (const check of task.checks) {
          if (check.kind !== "contains" || typeof check.file !== "string" || typeof check.text !== "string" || !check.text.length || !normalizeSwarmPath(check.file)) throw new Error("Invalid contains check");
        }
      }
      normalized.push({ task, claims, agent: task.agent ?? defaultTaskAgent(claims) });
    }
    validateWorkflowTaskGraph(mode, args.tasks.map((task: any) => ({ id: task.id, dependencies: task.dependencies, ...(task.wave !== undefined ? { wave: task.wave } : {}) })));
    state.mode = mode;
    state.swarm = { version: 1, runId: randomUUID(), owner: sid, objective: args.objective, revision: 1, seats: args.seats ?? 4, state: "active", tasks: normalized.map(({ task: t, claims, agent }): SwarmTask => ({ id: t.id, description: t.description, dependencies: [...t.dependencies], claims: structuredClone(claims), acceptance: [...t.acceptance], agent, ...(t.checks ? { checks: structuredClone(t.checks) } : {}), ...(t.isolation ? { isolation: t.isolation } : {}), state: "ready", attempts: [] })), ownedChildren: [] };
    if (mode === "crew") state.wave = Object.fromEntries(args.tasks.map((t: any) => [t.id, t.wave]));
  };
  const confirmBegin = async (sid: string, args: any, mode: "crew" | "swarm", ctx: any, fromModel = false) => {
    validateId(args.object, "object id");
    const existing = workflows.snapshot(sid).find(s => s.object === args.object);
    const base: WorkflowState = existing ?? { session: sid, object: args.object, generation: 0, mode: "solo", paused: false, stopped: false, consumed: [] };
    const proposal = structuredClone(args);
    const proposed = structuredClone(base);
    begin(sid, proposal, mode, proposed);
    if (proposal.record) {
      proposed.workRecord = resolveWorkRecord(canonicalClaimPath(ctx.cwd), proposal.tasks, proposal.record);
      proposal.record = proposed.workRecord;
    }
    const ownerProject = requireTrusted(ctx);
    const digest = existing ? workflows.decisionDigest(sid, args.object) : digestPlan(JSON.stringify(base));
    const epoch = getMode(sid).epoch;
    const alive = panels.scope(ctx);
    const title = `Workflow ${mode} begin: ${args.object}`;
    const detail = `Session: ${sid}\nGeneration: ${base.generation}\nDigest: ${digest}\nProposed execution scope changes the approval digest and requires a matching plan approval/run decision.\n\n${JSON.stringify({ state: base, proposal }, null, 2)}`;
    const approved = fromModel ? await confirmWorkflowScope(ctx, title, detail, alive) : await ctx.ui.confirm(title, detail);
    if (!approved || !alive()) return { cancelled: true };
    if (session(ctx) !== sid || getMode(sid).epoch !== epoch) throw new Error("Session or mode changed during confirmation");
    requireTrusted(ctx, ownerProject);
    if (proposal.record) proposed.workRecord = resolveWorkRecord(canonicalClaimPath(ctx.cwd), proposal.tasks, proposal.record);
    if (existing) {
      const current = find(sid, args.object);
      if (current.generation !== base.generation || workflows.decisionDigest(sid, args.object) !== digest) throw new Error("Workflow changed during confirmation");
      begin(sid, proposal, mode, current);
      if (proposed.workRecord) current.workRecord = proposed.workRecord;
      delete current.executionAuthorization;
      return save(current, base.generation);
    }
    if (workflows.snapshot(sid).some(s => s.object === args.object)) throw new Error("Workflow created during confirmation");
    requireTrusted(ctx, ownerProject);
    workflows.bind(base);
    return save(proposed, base.generation);
  };
  register("plan_write", "Draft object+plan (no authorization) OR patch original using path+digest from plan_list.project. patch.task is the exact task ID (e.g. task-1), not its text; text replaces that task's wording, done records its checkbox, evidence appends a receipt, stopPoint updates the plan stop point. Progress is not acceptance; suggest undecided changes. OpenSpec stays external.", Type.Object({ object: Type.Optional(Type.String({ minLength: 1 })), plan: Type.Optional(Type.Object({ goal: Type.String(), context: Type.String(), approach: Type.String(), tasks: Type.Array(Type.String()), risks: Type.String(), acceptance: Type.Array(Type.String()), nonGoals: Type.Optional(Type.Array(Type.String())), requirements: Type.Optional(Type.Array(Type.String())), checkPurposes: Type.Optional(Type.Array(Type.String())), revisions: Type.Optional(Type.Array(Type.String())), stopPoint: Type.Optional(Type.String()), checks: Type.Optional(Type.Array(Type.Union([Type.Object({ kind: Type.Literal("shell"), cmd: Type.String(), timeoutSec: Type.Optional(Type.Number()) }), Type.Object({ kind: Type.Literal("contains"), file: Type.String(), text: Type.String() })]))) }, { additionalProperties: false })), patch: Type.Optional(Type.Object({ remove: Type.Optional(Type.Literal(true)), suggestion: Type.Optional(Type.String()), path: Type.String(), digest: Type.String(), task: Type.Optional(Type.String()),
    stopPoint: Type.Optional(Type.String()), text: Type.Optional(Type.String()), add: Type.Optional(Type.Array(Type.String())), check: Type.Optional(Type.String()),
    done: Type.Optional(Type.Boolean()), evidence: Type.Optional(Type.String()), reason: Type.Optional(Type.String()) }, { additionalProperties: false })) }, { additionalProperties: false, oneOf: [{ required: ["object", "plan"], not: { required: ["patch"] } }, { required: ["patch"], not: { anyOf: [{ required: ["object"] }, { required: ["plan"] }] } }] }),
    (args, sid, ctx) => {
      if (args.patch) return workflows.projectFileAction(sid, `patch ${JSON.stringify(args.patch)}`, ctx);
      const plan = renderPlan(args.plan as PlanInput, new Date().toISOString());
      if (!workflows.hasCurrentOwner(sid)) {
        validateId(args.object, "object id");
        return { item: workflows.createProjectPlan(sid, args.object, plan, ctx), dispatched: false };
      }
      return { ...create(sid, args.object, plan), files: workflows.fileReceipts() };
    });
  register("plan_help", "Show Plan Mode controls and restrictions", Type.Object({}), () => ({ help: PLAN_HELP }));
  register("plan_list", "List session objects by default; project searches originals (status open/completed/archived/all; detail for notes and history)", Type.Object({
    project: Type.Optional(Type.Object({ search: Type.Optional(Type.String()), kind: Type.Optional(Type.String()), path: Type.Optional(Type.String()), status: Type.Optional(Type.String()),
      offset: Type.Optional(Type.Integer()), limit: Type.Optional(Type.Integer()), detail: Type.Optional(Type.Boolean()) }, { additionalProperties: false })),
  }, { additionalProperties: false }), (args, sid, ctx) => args.project ? workflows.projectFileAction(sid, `query ${JSON.stringify(args.project)}`, ctx) : workflows.snapshot(sid));
  register("plan_show", "Refocus object or select original from plan_list.project this turn. No grants.", Type.Object({
    object: Type.Optional(Type.String({ minLength: 1 })), select: Type.Optional(Type.Object({ path: Type.String(), digest: Type.String() }, { additionalProperties: false })),
  }, { additionalProperties: false, oneOf: [{ required: ["object"] }, { required: ["select"] }] }), (args, sid, ctx) => {
    if (!args.select) {
      const state = workflows.snapshot(sid, args.object).find((candidate: WorkflowState) => candidate.object === args.object);
      if (state) return state.swarm ? { ...state, stopReceipts: workflows.stopReceipts?.(state) } : state;
      const result = workflows.projectOriginals(sid, { kind: "plan", status: "all", search: args.object, detail: true }, true, ctx);
      const matches = result.items.filter((row: any) => row.path && row.digest && (row.id === args.object ||
        (row.id.startsWith(`${args.object}:`) && /^[a-f0-9]{24}$/.test(row.id.slice(args.object.length + 1)))));
      if (matches.length !== 1) throw Error(matches.length ? "Plan identity is ambiguous; select a path from plan_list.project" : "Plan not found; locate it with plan_list.project");
      return workflows.projectFileAction(sid, `select ${JSON.stringify({ path: matches[0].path, digest: matches[0].digest })}`, ctx);
    }
    return workflows.projectFileAction(sid, `select ${JSON.stringify(args.select)}`, ctx);
  });
  register("plan_new", "Enter Plan Mode bound to a new object after trusted confirmation", optionalObjectSchema, (args, _sid, ctx) => enterPlan("new", args.object, ctx));
  register("plan_enter", "Enter Plan Mode bound to an existing object after trusted confirmation", optionalObjectSchema, (args, _sid, ctx) => enterPlan("enter", args.object, ctx));
  register("plan_edit", "Enter Plan Mode bound to one current draft after trusted confirmation", optionalObjectSchema, (args, _sid, ctx) => enterPlan("edit", args.object, ctx));
  register("plan_exit", "Exit Plan Mode without approving, dispatching or restoring revoked tools", Type.Object({}), (_args, _sid, ctx) => exitPlan(ctx));
  register("plan_approve", "Approve the displayed plan version only; keeps mode and starts nothing", objectSchema, (args, _sid, ctx) => approve(args.object, ctx, false));
  register("plan_approve_run", "Approve the displayed version and authorize execution in one trusted decision, exiting Plan Mode", objectSchema, (args, _sid, ctx) => approve(args.object, ctx, true));
  register("plan_run", "Explicit trusted run of an approved matching version outside Plan Mode", Type.Object({ object: Type.String({ minLength: 1 }), mode: Type.Optional(Type.String()) }), (args, _sid, ctx) => explicitRun(args.object, ctx, args.mode));
  for (const action of ["pause", "resume", "stop"] as const) register(`plan_${action}`, `Request trusted ${action} for the specified execution`, objectSchema, (args, _sid, ctx) => controlDecision(action, args.object, ctx, { scope: action }));
  register("plan_handoff", "Explain how to continue without transferring a workflow or Goal", Type.Object({ object: Type.String({ minLength: 1 }), targetSession: Type.String({ minLength: 1 }) }), (args, sid, ctx) => confirmHandoff(sid, args.object, args.targetSession, ctx));
  register("plan_tick", "Record progress only on an approved managed session Plan. For project originals use plan_write.patch with path, digest, task ID and done. Progress is not acceptance, closure or archival.", Type.Object({ object: Type.String(), task: Type.Integer({ minimum: 1 }), evidence: Type.Optional(Type.String()) }), (args, sid) => workflows.tick(sid, args.object, args.task, args.evidence));
  register("plan_close", "Run frozen checks and validate acceptance evidence", Type.Object({ object: Type.String(), evidence: Type.Array(Type.Object({ criterion: Type.String(), pass: Type.Boolean(), evidence: Type.String() })) }), (args, sid, _ctx, signal) => workflows.accept(sid, args.object, args.evidence, signal));
  register("plan_reopen", "Reopen a quiescent workflow as an unauthorized new version", objectSchema, async (args, _sid, ctx) => {
    const sid = session(ctx), state = find(sid, args.object), snap = boundary(sid, args.object), mode = getMode(sid);
    const ownerProject = requireTrusted(ctx); const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
    if (!await ctx.ui.confirm(`Workflow reopen: ${args.object}`, `Session: ${sid}\nVersion: ${snap.version}\nDigest: ${snap.digest}\nReopen requires quiescent old execution and produces an UNAUTHORIZED new version; approval and execution authorization are cleared.\n\n${state.plan ?? ""}`)) return { cancelled: true };
    checkBoundary(sid, args.object, ctx, ownerProject, snap, started, expiresAt);
    void mode;
    return applyDecision(makeDecision(sid, args.object, "reopen", snap, expiresAt, { scope: "reopen" }));
  });
  register("plan_discard", "Discard an object keeping evidence; exits planning if it was the current editing object", objectSchema, async (args, _sid, ctx) => {
    const sid = session(ctx), state = find(sid, args.object), snap = boundary(sid, args.object), mode = getMode(sid);
    const ownerProject = requireTrusted(ctx); const started = Date.now(), expiresAt = started + DECISION_TTL_MS;
    if (!await ctx.ui.confirm(`Workflow discard: ${args.object}`, `Session: ${sid}\nMode: ${mode.mode}${mode.selectedObject ? ` (${mode.selectedObject})` : ""}\nVersion: ${snap.version}\nDiscard keeps evidence; if this is the current editing object, Plan Mode exits (other objects are not harmed).\n\n${state.plan ?? JSON.stringify(state, null, 2)}`)) return { cancelled: true };
    checkBoundary(sid, args.object, ctx, ownerProject, snap, started, expiresAt);
    const saved = applyDecision(makeDecision(sid, args.object, "discard", snap, expiresAt, { scope: "discard" }));
    if (getMode(sid).mode === "plan" && getMode(sid).selectedObject === args.object) setMode(sid, "normal", undefined, snap.epoch);
    return saved;
  });
  const goalCheckSchema = Type.Union([Type.Object({kind:Type.Literal("shell"),cmd:Type.String({minLength:1}),timeoutSec:Type.Optional(Type.Number({exclusiveMinimum:0}))}),Type.Object({kind:Type.Literal("contains"),file:Type.String({minLength:1}),text:Type.String({minLength:1})})]);
  const goalPlans = Type.Array(Type.Object({ path: Type.String(), digest: Type.String(), stop: Type.Union([Type.Literal("checked"), Type.Literal("accepted")]) }), { minItems: 1 });
  register("goal_write", "Draft: maxTurns positive integer; checks or plans. checked stops on ticks, accepted needs verified closure. Additional checks apply.", Type.Object({ plans: Type.Optional(goalPlans), object: Type.String(), description: Type.Optional(Type.String({minLength:1})), checks: Type.Optional(Type.Array(goalCheckSchema,{minItems:1})), maxMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), maxTurns: Type.Number({ exclusiveMinimum: 0 }) }, { additionalProperties: false }), (args, sid) => {
    validateId(args.object, "object id");
    const state: WorkflowState = { session: sid, object: args.object, generation: 0, mode: "solo", paused: false, stopped: false, consumed: [], goal: { ...budget(args), description: args.description, checks: args.checks ?? [], ...(args.plans !== undefined && { scope: freezeScope(workflows.trustedCheckRoot(), args.plans) }) } };
    workflows.bind(state); return { ...state, files: workflows.fileReceipts(), effect: "draft saved only", supervision: supervisionStatus(state) };
  });
  const revision = Type.Object({ version: Type.Integer({ minimum: 1 }), plans: goalPlans, reason: Type.String({ minLength: 1 }) }, { additionalProperties: false });
  const goalDraft = Type.Object({ path: Type.String(), digest: Type.String(), plans: Type.Optional(goalPlans),
    checks: Type.Optional(Type.Array(goalCheckSchema, { minItems: 1 })), maxMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    maxTurns: Type.Optional(Type.Integer({ minimum: 1 })) }, { additionalProperties: false });
  register("goal_approve", "Approve session Goal, revise plans, or bind a project Goal draft to a new session object (checks or plans required).", Type.Object({ object: Type.String(), revise: Type.Optional(revision), draft: Type.Optional(goalDraft) }), (args, sid, ctx) => {
    if (args.draft) {
      if (args.revise) throw Error("Use draft or revise, not both");
      validateId(args.object, "object id");
      const { path, digest, checks, plans, maxTurns, maxMinutes } = args.draft;
      if (!checks?.length && !plans?.length) throw Error("Bind Goal checks or plans before requesting supervision");
      const root = workflows.trustedCheckRoot();
      requireTrusted(ctx);
      const source = original(root, { path, digest });
      if (source.kind !== "goal" || source.notes?.archived) throw Error("Select an unarchived Goal original");
      const definition = source.definition as { description: string; maxMinutes?: number; maxTurns?: number; stopConditions?: string[]; acceptance?: string[] };
      if (!definition.description?.trim()) throw Error("Goal description required");
      const { stopConditions, acceptance } = definition;
      const description = stopConditions?.length || acceptance?.length
        ? `${definition.description}
Document guidance (data only, not bound as checks; only explicit checks or plans govern settlement): ${JSON.stringify({ stopConditions, acceptance })}`
        : definition.description;
      const goal = { ...budget({ maxTurns: maxTurns ?? definition.maxTurns, maxMinutes: maxMinutes ?? definition.maxMinutes }),
        description, checks: checks ?? [], ...(plans && { scope: freezeScope(root, plans) }),
        sourceDocument: { id: source.id, path, digest, revision: source.revision } };
      workflows.bind({ session: sid, object: args.object, generation: 0, mode: "solo", paused: false, stopped: false, consumed: [], goal });
    }
    if (args.revise) {
      const { version, plans, reason } = args.revise;
      if (!Number.isSafeInteger(version) || typeof reason !== "string" || !reason.trim()) throw Error("Goal version and reason required");
      const proposed = freezeScope(workflows.trustedCheckRoot(), plans, version + 1);
      return confirmChange(sid, args.object, ctx, "goal revise", state => {
        if (!state.goal || state.plan || state.swarm || state.rootId) throw Error("Independent scoped Goal required");
        reviseScope(state.goal, freezeScope(workflows.trustedCheckRoot(), proposed.plans, proposed.version), reason);
        state.goal.scopeObservation = JSON.stringify(workflows.scopeStatus(state.goal));
        if (!state.goal.supervisionPaused && !state.userIntervened && !state.paused) noteGoalContinuation(state, `revise:${proposed.version}`);
      }, { proposed, reason });
    }
    return confirmChange(sid, args.object, ctx, "goal approve", state => {
      const goal = state.goal;
      if (!goal || goal.completed || goal.authorization || !goal.description?.trim() || !Array.isArray(goal.checks) || (!goal.checks.length && !goal.scope)) throw new Error("Unapproved goal description and checks required");
      for (const check of goal.checks) if (check.kind === "shell" ? !check.cmd?.trim() : check.kind !== "contains" || !check.file?.trim() || !check.text?.trim()) throw new Error("Invalid goal check");
      if (goal.sourceDocument) original(workflows.trustedCheckRoot(), goal.sourceDocument);
      if (goal.scope) {
        freezeScope(workflows.trustedCheckRoot(), goal.scope.plans, goal.scope.version);
        goal.scopeObservation = JSON.stringify(workflows.scopeStatus(goal));
      }
      goal.startedAt = Date.now(); goal.authorization = goalDigest(goal);
    });
  });
  commandTools.set("goal_revise", (args, sid, ctx) => commandTools.get("goal_approve")!({ object: args.object, revise: args }, sid, ctx));
  register("goal_check", "Show goal budget and supervision status", objectSchema, (args, sid) => {
    const state = find(sid, args.object);
    if (!state.goal) throw new Error("No goal");
    return { ...state, ...(state.goal.scope && { conditions: workflows.scopeStatus(state.goal) }), supervision: supervisionStatus(state) };
  });
  register("swarm_status", "Show swarm state and currently admissible tasks", objectSchema, (args, sid) => {
    const state = find(sid, args.object);
    if (topLevelKind(state) === "dynamic") throw new Error("Use dynamic_status for a Dynamic run");
    return { state, stopReceipts: workflows.stopReceipts?.(state), ready: workflows.dispatch(sid, args.object) };
  });
  const changeGoal = (sid: string, action: "pause" | "resume" | "discard", state: WorkflowState) => {
    if (!state.goal) throw new Error("No goal");
    if (action === "discard") removeGoal(state);
    else if (action === "pause") state.goal.supervisionPaused = true;
    else {
      if (state.stopped || state.swarm?.state === "stopped") throw new Error("terminal workflow cannot resume");
      if (state.goal.activity) throw new Error(supervisionUnverified);
      const service = workflows.getLaunchService?.();
      if (service instanceof WorkflowLaunchService) service.checkSourceForResume(state);
      const binding = service?.currentGoalBinding?.(sid);
      state.goal.binding ??= binding;
      state.goal.id ??= randomUUID();
      state.goal.supervisionPaused = false;
      delete state.userIntervened;
      const decision = judgeSupervision(state, binding, "enqueue");
      if (decision.status === "blocked") throw new Error(decision.reasons.join("; "));
      noteGoalContinuation(state, `resume:${state.object}:${state.generation}:${state.goal.id}`);
    }
  };
  // Slash intent is already a user decision. Model requests still require confirmation.
  const goalShortcut = async (sid: string, ctx: ExtensionContext, action: "pause" | "resume", object?: string) => {
    const project = ctx.cwd, epoch = getMode(sid).epoch, owner = sessionEpoch, started = Date.now();
    const check = () => {
      if (!sid || session(ctx) !== sid || project !== ctx.cwd || !currentTrust(ctx) || workflows.getDynamicHost()?.isWorker() ||
          epoch !== getMode(sid).epoch || owner !== sessionEpoch || Date.now() - started > DECISION_TTL_MS)
        throw Error("Trusted main session changed or selection expired; retry /goal list");
    };
    check();
    if (!object) {
      const candidates = workflows.snapshot(sid).filter(s => s.session === sid && s.goal && goalAuthorized(s.goal) && !s.goal.completed &&
        !s.stopped && s.swarm?.state !== "stopped" && Boolean(s.goal.supervisionPaused || s.userIntervened) === (action === "resume"));
      // A live supervised turn is attributable; queue order alone is not a decision.
      const live = candidates.filter(s => action === "pause" && liveGoal(s.goal!));
      const rows = (live.length ? live : candidates)
        .map(s => ({ object: s.object, generation: s.generation, digest: workflows.decisionDigest(sid, s.object),
          label: `${s.object} · ${supervisionStatus(s)} · ${s.goal!.description?.replace(/[\p{Cc}\p{Cf}]/gu, " ")}` }));
      const usage = `/goal ${action} <object> · /goal list`;
      if (!rows.length) throw Error(`No matching supervised Goal; ${usage}`);
      let row = rows[0];
      if (rows.length > 1) {
        const labels = rows.map(r => r.label);
        if (!ctx.hasUI || !ctx.ui?.select) throw Error(`Ambiguous Goal; ${usage}
${labels.join("\n")}`);
        const answer = await ctx.ui.select(`Goal ${action} · ${usage}`, labels);
        const selected = rows.find(r => r.label === answer);
        if (!selected) throw Error(`Selection cancelled or invalid; ${usage}`);
        row = selected;
        check();
      }
      object = row.object;
      if (find(sid, object).generation !== row.generation || workflows.decisionDigest(sid, object) !== row.digest)
        throw Error(`Goal changed during selection; ${usage}`);
    }
    const state = find(sid, validateId(object, "object id"));
    if (!state.goal || state.goal.completed || state.stopped || state.swarm?.state === "stopped") throw Error("No controllable Goal; /goal list");
    if (Boolean(state.goal.supervisionPaused || state.userIntervened) !== (action === "resume"))
      return { object, unchanged: true, supervision: supervisionStatus(state) };
    changeGoal(sid, action, state);
    const saved = save(state, state.generation);
    goalChanged?.(sid, action === "resume");
    return { object, effect: `goal ${action}`, supervision: supervisionStatus(saved), turnsUsed: saved.goal?.turnsUsed, maxTurns: saved.goal?.maxTurns };
  };
  for (const action of ["pause", "resume", "discard"] as const) register(`goal_${action}`, `Request trusted goal ${action}`, objectSchema, (args, sid, ctx) =>
    confirmChange(sid, args.object, ctx, `goal ${action}`, state => changeGoal(sid, action, state)));

  register("goal_complete", "Signal that the goal is ready for automatic frozen-check settlement", objectSchema, (args, sid) => workflows.requestGoalCompletion(sid, args.object));
  for (const mode of ["crew", "swarm"] as const) register(`${mode}_begin`, `Request trusted ${mode} execution plan with objective and tasks, or use recordOnly with current generation to update work notes without dispatch. For adaptive runs submit object and update after reviewing feedback; no new launch. For control use tasks:[], exact task and current callId (omit for queued cancellation); delivery never proves adoption or stop`, beginSchema, (args, sid, ctx) => {
    if (args.recordOnly && (args.update || args.tasks || args.objective || args.seats)) throw Error("Notes cannot include execution or adjustment");
    if (args.update) {
      const project = requireTrusted(ctx), service = workflows.getLaunchService();
      if (!service || workflows.getDynamicHost()?.isWorker() || resolvePermission({ sessionId: sid, project, projectTrusted: true }).mode === "readOnly" ||
          args.record || args.recordOnly || args.tasks || args.objective || args.seats || find(sid, args.object).mode !== mode) throw Error("Use only object and update in the authorized main session");
      return workflowBackend(service, sid).update(args.object, args.update);
    }
    if (args.record || args.recordOnly) {
      const project = canonicalClaimPath(ctx.cwd);
      if (!currentTrust(ctx) || workflows.getDynamicHost()?.isWorker() || getMode(sid).mode !== "normal" ||
          resolvePermission({ sessionId: sid, project, projectTrusted: true }).mode === "readOnly") throw new Error("Project write permission unavailable");
      workflows.reportIndex(sid);
      if (workflows.trustedCheckRoot() !== project) throw new Error("Project owner changed");
      if (args.recordOnly) {
        const state = find(sid, args.object);
        if (!args.record || !state.swarm || state.mode !== mode || topLevelKind(state) !== mode || args.generation !== state.generation)
          throw new Error("Work record needs the current object, mode and generation");
        const record = resolveWorkRecord(project, state.swarm.tasks, args.record);
        state.workRecord = { ...state.workRecord, ...Object.fromEntries(Object.entries(record).filter(([, v]) => v !== undefined)) };
        const updated = save(state, state.generation);
        return { generation: updated.generation, record: updated.workRecord, files: workflows.fileReceipts(), dispatched: false };
      }
    }
    turns.requireCreation(ctx, mode);
    return confirmBegin(sid, args, mode, ctx, true);
  });
  for (const mode of ["crew", "swarm"] as const) register(`${mode}_close`, `Close ${mode} only after remaining tasks are accepted and stops confirmed`, objectSchema, (args, sid) => {
    validateId(args.object, "object id");
    if (topLevelKind(find(sid, args.object)) === "dynamic") throw new Error("Use /dynamic to control a Dynamic run");
    if (typeof (workflows as any).closeExecution === "function") return (workflows as any).closeExecution(sid, args.object, mode);
    const state = find(sid, args.object), ledger = state.swarm;
    if (state.mode !== mode || !ledger || ledger.state === "closed" || ledger.tasks.some(t => !taskSettled(t)) || ledger.ownedChildren.length) throw new Error("Execution has unfinished tasks or unconfirmed children");
    ledger.state = "closed"; return save(state, state.generation);
  });
  register("swarm_update", "Inspect swarm progress; updates require authoritative manager receipts", objectSchema, (args, sid) => {
    const state = find(sid, args.object); if (topLevelKind(state) !== "swarm" || !state.swarm) throw new Error("No active swarm");
    return { state, stopReceipts: workflows.stopReceipts?.(state), ready: workflows.dispatch(sid, args.object), note: "Task transitions require authoritative manager receipts" };
  });
  register("goal_attach", "Request goal supervision with an approved, execution-authorized plan or explicit description and checks", Type.Object({ object: Type.String({ minLength: 1 }), description: Type.Optional(Type.String({ minLength: 1 })), checks: Type.Optional(Type.Array(goalCheckSchema, { minItems: 1 })), maxMinutes: Type.Optional(Type.Number({ exclusiveMinimum: 0 })), maxTurns: Type.Integer({ minimum: 1 }) }), (args, sid, ctx, signal) => confirmGoalAttach(sid, args.object, ctx, args, signal));
  register("goal_detach", "Request removal of goal supervision without resetting execution", objectSchema, (args, sid, ctx) => confirmChange(sid, args.object, ctx, "goal detach", removeGoal));
  const surface = registerOperations(pi, definitions, beginSchema, progressiveDisclosure, disclosure.register, getMode);
  checkOperation = surface.checkLegacy;
  pi.on?.("session_start", captureOwnedToolSources);
  return Object.assign(preparationHandle, { recallTools: surface.recallTools, ensureModeTools: disclosure.ensureModeTools, showStatus: panels.showStatus, busy: panels.busy });
}
