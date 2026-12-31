import { countedTask, executionFacts } from "./execution-facts.js";
import { reviseArrangement } from "./arrangement.js";
import { sessionSource } from "./session-source.js";
import { directSourcePrompt } from "./basis-adapter.js";
import { compatibleGoal, reserveComposite, type CompositeAdapter, type StageAdmission } from "./composite-admission.js";
import { createHash, randomUUID } from "node:crypto";
import { canonicalClaimPath, type ForgeLedger, type WorkflowStartCommit } from "../ledger.js";
import type { Decision, WorkflowState } from "./workflow-types.js";
import { parsePlan } from "./plan-file.js";
import { approvalDigest, arrangementDigest, planVersion } from "../plan-policy.js";
import type { DecisionChoice, GoalDecisionDefinition, DecisionResult, ModelBinding, WorkflowInspectProjection, WorkflowLaunchDependencies, WorkflowLaunchServiceContract, WorkflowStore } from "./workflow-launch-types.js";
import { liveGoal, goalBudgetReason, goalDigest, noteGoalContinuation, judgeSupervision, supervisionUnverified } from "./workflow-state.js";
import { portableProjectDefinition } from "./project-workflow-files.js";
import { basisLabel, createPreparedWorkflow, validateWorkflowBasis, validateWorkflowProposal, workflowDigest, workflowProposalWarnings, type PreparationResult, type PreparedWorkflow, type TrustedWorkflowEvent, type WorkflowBasis, type WorkflowProposal } from "./launch-control.js";
import { projectWorkflowStore } from "./workflow-ledger-store.js";

export type { Decision, ExecutionAuthorization, GoalState, WorkflowState } from "./workflow-types.js";
// Pi 1.10 SDK drops the model argument; ExtensionRunner treats results as
// replacement payloads and reports handler exceptions without cancelling I/O.
const supervisionBlocker = supervisionUnverified;

export type { DecisionResult, ModelBinding, WorkflowLaunchDependencies, WorkflowStore } from "./workflow-launch-types.js";

const validId = (input: unknown, name: string): string => {
  if (typeof input !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(input)) throw new TypeError(`invalid ${name}`);
  return input;
};

function boundedInspectLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const clean = raw.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\b(?:Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\b([A-Z0-9_]*(?:API[_-]?KEY|TOKEN|PASSWORD|SECRET)[A-Z0-9_]*)\s*[:=]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[A-Z0-9]{16})\b/g, "[redacted]")
    .replace(/\b(?:https?|ftp):\/\/[^\s<>\"']+/gi, "[redacted-url]")
    .trim();
  return clean ? clean.slice(0, 120) : undefined;
}

function boundedInspectId(raw: unknown): string | null {
  return typeof raw === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(raw) ? raw : null;
}

function boundedInspectCounter(raw: unknown): number | null {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

type SourceReceipt = { basis: WorkflowBasis; session: string; project: string; object: string; target: string;
  root: string; preparation: string; approvedAt: number; approvalId: string };
type BoundState = WorkflowState & { sourceReceipt?: SourceReceipt; attestedBasis?: Extract<WorkflowBasis, { kind: "session" }> };

export class WorkflowLaunchService implements WorkflowLaunchServiceContract {
  private readonly sourceReceipts = new Map<string, SourceReceipt>();
  private readonly targetGenerations = new Map<string, number>();
  private readonly owners = new Map<string, string>();
  private readonly prepared = new Map<string, PreparedWorkflow>();
  private readonly decisions = new Map<string, { ref: string; choice: DecisionChoice; result: DecisionResult }>();
  private readonly roles = new Map<string, Record<string, string>>();
  private readonly modeEpochs = new Map<string, number>();
  private readonly roots = new Map<string, string>();
  private readonly definitionToObject = new Map<string, string>();
  private readonly requestBindings = new Map<string, ModelBinding>();
  private readonly actionRefs = new Map<string, string>();
  private readonly controlEvents = new Map<string, { status: "applied" | "blocked" | "stale"; objectId?: string; reasons: string[] }>();
  private readonly compositeAdapters = new Map<string, { adapter?: CompositeAdapter }>();
  private readonly stageScopes = new Map<string, string>();
  private readonly preparedAdapters = new Map<string, CompositeAdapter>();
  private readonly stageAdmissions = new Map<string, { admit: StageAdmission; generation: number; adapter: CompositeAdapter }>();
  private compositeDispatchAllowed(adapter: CompositeAdapter, adapterId: string): boolean {
    try {
      // An embedded, fixed-ledger service has no Pi runtime. A host with a
      // replaceable ledger or admission context must supply a live guard.
      const gate = this.deps.canDispatch;
      const result = gate ? gate() : Boolean(this.deps.ledger && !this.deps.getLedger && !this.deps.getAdmissionContext);
      const ready = result === true || (typeof result === "object" && result?.ok === true);
      return ready && this.compositeAdapters.get(adapterId)?.adapter === adapter;
    } catch { return false; }
  }
  private publishComposite(id: string, generation: number, adapter: CompositeAdapter, batch: ReturnType<typeof reserveComposite>) {
    this.compositeSignals.get(id)?.abort();
    this.compositeSignals.set(id, batch.controller);
    this.stageAdmissions.set(id, { admit: batch.admit, generation, adapter });
    batch.controller.signal.addEventListener("abort", () => {
      if (this.compositeSignals.get(id) === batch.controller) this.stageAdmissions.delete(id);
    }, { once: true });
    batch.publish();
  }
  readonly admit: StageAdmission = (...args) => {
    try {
      const session = this.deps.currentSession?.();
      const roots = session && this.deps.workflows.snapshot(session).filter(state => state.rootId === args[0] && state.proposalKind === "composite");
      if (!session || !roots || roots.length !== 1) throw new Error("ambiguous composite root");
      const state: BoundState = roots[0];
      const id = state.executionAuthorization?.decisionId;
      const scope = state.composite;
      const run = this.deps.runId?.(), generation = this.deps.ownerGeneration?.();
      if (!id || !scope || !run || generation === undefined || state.ownerEpoch !== args[4] || state.stopped || state.paused ||
          !compatibleGoal(state) || !this.deps.workflows.executionAuthorized(session, state.object)) throw new Error("inactive root");
      const { record, project } = scope;
      const adapter = this.compositeAdapters.get(record.proposal.adapterId!)?.adapter;
      const task = record.proposal.tasks.find(item => item.id === args[2]);
      const context = this.deps.createContext(session);
      if (!adapter || !this.compositeDispatchAllowed(adapter, record.proposal.adapterId!) || record.sessionId !== session || record.rootId !== state.rootId || record.objectId !== state.object ||
          record.targetId !== state.targetId || record.proposal.supervision !== "none" || !context ||
          !this.deps.isTrustedContext(context, project) || this.deps.projectForSession(session) !== project ||
          workflowDigest([adapter.stages, adapter.initialTaskIds ?? null]) !== workflowDigest([scope.stages, scope.initialTaskIds ?? null]) ||
          !task || !this.deps.isRoleAvailable(task.agent) || !state.roleDigests?.[task.id] ||
          state.roleDigests[task.id] !== this.deps.roleDigest?.(task.agent, context)) throw new Error("stage scope changed");
      const source = this.deps.verifyBasis(record.basis, session, project);
      if (!source.valid || source.digest !== (record.basis.kind === "session" ? record.basis.summaryDigest : record.basis.digest) ||
          (!source.approved && !state.sourceReceipt)) throw new Error("source changed");
      if (state.sourceReceipt) this.checkSourceForResume(state);
      const bound = this.stageAdmissions.get(id);
      if (bound?.generation === generation && bound.adapter === adapter) return bound.admit(...args);
      // Reattach only on an explicit request. Never publish a prior attempt again.
      if (this.compositeSignals.has(id) && (!bound || bound.generation === generation)) throw new Error("adapter detached");
      const batch = reserveComposite(adapter, record, state, id, run, generation, this.deps, this.now,
        () => this.compositeDispatchAllowed(adapter, record.proposal.adapterId!), true);
      this.publishComposite(id, generation, adapter, batch);
      return batch.admit(...args);
    } catch { /* Fail closed if the durable owner or reservation changed. */ }
    return { status: "blocked", reason: "review committed composite root" };
  };
  prepareCompositeSwitch(before: WorkflowState, next: WorkflowState, ledger: ForgeLedger, run: string, generation: number) {
    const scope = before.composite!, { project, record } = scope, session = before.session;
    const adapterId = record.proposal.adapterId!, adapter = this.compositeAdapters.get(adapterId)?.adapter;
    const oldId = before.executionAuthorization!.decisionId, bound = this.stageAdmissions.get(oldId);
    const ctx = this.deps.createContext(session);
    const source = this.deps.verifyBasis(record.basis, session, project);
    if (!adapter || !bound || bound.adapter !== adapter || bound.generation !== generation ||
        !this.compositeDispatchAllowed(adapter, adapterId) || this.deps.currentSession?.() !== session ||
        this.deps.runId?.() !== run || this.deps.ownerGeneration?.() !== generation ||
        ledger !== (this.deps.getLedger?.() ?? this.deps.ledger) || !ctx || !this.deps.isTrustedContext(ctx, project) ||
        this.deps.projectForSession(session) !== project || !compatibleGoal(before) || record.proposal.supervision !== "none" ||
        this.deps.workflows.getMode(session).epoch !== scope.modeEpoch || !source.valid ||
        source.digest !== (record.basis.kind === "session" ? record.basis.summaryDigest : record.basis.digest) ||
        (!source.approved && !(before as BoundState).sourceReceipt) || record.proposal.tasks.some(task =>
          !this.deps.isRoleAvailable(task.agent) || before.roleDigests?.[task.id] !== this.deps.roleDigest?.(task.agent, ctx)))
      throw new Error("Composite handoff requires the original trusted adapter, source and roles");
    this.checkSourceForResume(before);
    const id = next.executionAuthorization!.decisionId;
    const batch = reserveComposite(adapter, record, next, id, run, generation, this.deps, this.now,
      () => this.compositeDispatchAllowed(adapter, adapterId), true);
    return () => {
      this.compositeSignals.get(oldId)?.abort();
      this.compositeSignals.delete(oldId);
      this.publishComposite(id, generation, adapter, batch);
      adapter.interpreter?.publish(structuredClone(next), batch.controller.signal);
    };
  }
  commitRevision<P extends { succession: { predecessor: string; seq: number; review: string } }>(
    session: string, predecessor: string, prepare: () => P,
    install: (plan: P) => { adapter: CompositeAdapter; objective: string }) {
    const ledger = this.deps.getLedger?.() ?? this.deps.ledger, run = this.deps.runId?.(), generation = this.deps.ownerGeneration?.();
    const before = this.deps.workflows.snapshot(session).find(s => s.rootId === predecessor);
    if (!ledger || !run || generation === undefined || !before?.composite || !before.executionAuthorization ||
        this.deps.currentSession?.() !== session || !compatibleGoal(before) || before.composite.record.proposal.supervision !== "none" ||
        !this.deps.workflows.executionAuthorized(session, before.object)) throw new Error("invalid revision owner");
    const old = before.executionAuthorization, root = randomUUID(), id = `revision-${root}`, adapterId = `dynamic.${root}`;
    let remove: (() => void) | undefined;
    let publish: (() => void) | undefined;
    try {
      ledger.commitDynamicRevision(run, generation, before, root, () => {
        this.checkSourceForResume(before);
        const plan = prepare();
        const { adapter, objective } = install(plan), scope = before.composite!, previous = scope.record;
        if (!adapter.interpreter || plan.succession.predecessor !== predecessor ||
            workflowDigest([adapter.stages, adapter.initialTaskIds]) !== workflowDigest([scope.stages, scope.initialTaskIds]))
          throw new Error("revision changed stages");
        const record = createPreparedWorkflow({ sessionId: session, rootId: root, objectId: before.object, targetId: previous.targetId,
          basis: previous.basis, proposal: { ...previous.proposal, objective, adapterId } }, this.now());
        const next: BoundState = structuredClone(before);
        next.rootId = root; next.ownerEpoch = before.ownerEpoch! + 1; next.generation++;
        next.revision = (before.revision ?? 0) + 1; next.swarm!.revision = next.revision; next.swarm!.runId = root;
        next.composite = { ...next.composite!, record };
        if (next.sourceReceipt) next.sourceReceipt = { ...next.sourceReceipt, root, preparation: record.ref };
        const digest = approvalDigest(next);
        if (digest !== old.digest) throw new Error("revision changed approved task");
        next.executionAuthorization = { ...old, decisionId: id,
          scope: `launch:${root}:${record.targetId}:${digest}:${workflowDigest([old.scope, plan.succession, record.digest])}` };
        next.consumed.push(id);
        this.checkSourceForResume(next);
        remove = this.registerCompositeAdapter(adapterId, adapter);
        const registered = this.compositeAdapters.get(adapterId)!.adapter!;
        const batch = reserveComposite(registered, record, next, id, run, generation, this.deps, this.now,
          () => this.compositeDispatchAllowed(registered, adapterId));
        publish = () => this.publishComposite(id, generation, registered, batch);
        return { next, succession: plan.succession };
      });
    } catch (error) { remove?.(); throw error; }
    this.roots.set(`${session}:${before.object}`, root);
    this.compositeSignals.get(old.decisionId)?.abort();
    this.compositeSignals.delete(old.decisionId);
    publish!();
    return remove!;
  }
  restoreInterpreter(state: WorkflowState, adapter: CompositeAdapter) {
    const scope = state.composite, generation = this.deps.ownerGeneration?.(), run = this.deps.runId?.();
    const ledger = this.deps.getLedger?.() ?? this.deps.ledger;
    const id = scope?.record.proposal.adapterId, decision = state.executionAuthorization?.decisionId;
    if (!ledger || !run || generation === undefined || !id || !scope || !decision || !adapter.interpreter ||
        !this.deps.workflows.executionAuthorized(state.session, state.object) || this.deps.currentSession?.() !== state.session ||
        workflowDigest([adapter.stages, adapter.initialTaskIds]) !== workflowDigest([scope.stages, scope.initialTaskIds])) throw new Error("invalid recovered interpreter");
    this.checkSourceForResume(state);
    ledger.restoreDynamicOwner(run, generation, state);
    const remove = this.registerCompositeAdapter(id, adapter);
    try {
      const registered = this.compositeAdapters.get(id)!.adapter!;
      const batch = reserveComposite(registered, scope.record, state, decision, run, generation, this.deps, this.now,
        () => this.compositeDispatchAllowed(registered, id), true);
      this.publishComposite(decision, generation, registered, batch);
      registered.interpreter!.publish(state, batch.controller.signal);
      return remove;
    } catch (error) { remove(); throw error; }
  }
  private readonly compositeSignals = new Map<string, AbortController>();
  private readonly now: () => number;
  constructor(private readonly deps: WorkflowLaunchDependencies) { this.now = deps.now ?? Date.now; }

  registerCompositeAdapter(id: string, adapter?: CompositeAdapter): () => void {
    validId(id, "composite adapter id");
    if (this.compositeAdapters.has(id)) throw new Error("duplicate composite adapter");
    const registration = { adapter: adapter && {
      stages: structuredClone(adapter.stages),
      initialTaskIds: structuredClone(adapter.initialTaskIds),
      run: adapter.run.bind(adapter),
      interpreter: adapter.interpreter,
    } };
    this.compositeAdapters.set(id, registration);
    return () => {
      if (this.compositeAdapters.get(id) === registration) {
        this.compositeAdapters.delete(id);
        for (const [decision, bound] of this.stageAdmissions) {
          if (bound.adapter === registration.adapter) this.compositeSignals.get(decision)?.abort();
        }
      }
    };
  }

  planPreview(session: string, ref: string) {
    const prepared = this.prepared.get(ref);
    if (!prepared || prepared.sessionId !== session) throw Error("Current preparation required");
    return this.planScope(session, prepared.proposal.plans, true);
  }

  updateArrangement(session: string, object: string, input: import("./arrangement.js").ArrangementUpdate) {
    const project = this.deps.projectForSession(session), ctx = this.deps.createContext(session);
    const workflows = this.deps.workflows;
    if (!ctx || !project || this.deps.currentSession?.() !== session || !this.deps.isTrustedContext(ctx, project) ||
        workflows.getMode(session).mode !== "normal" || !workflows.executionAuthorized(session, object)) throw Error("Current authorized main session required");
    const state = workflows.getState(session, object);
    if (!input.control || input.control.action === "correct") {
      const affected = new Set(input.control ? [input.control.task] : input.tasks.map(task => task.id));
      for (const id of affected) {
        const task = input.tasks?.find(t => t.id === id) ?? state.swarm?.tasks.find(t => t.id === id);
        for (const dependency of task?.dependencies ?? []) affected.add(dependency);
      }
      this.checkSourceForResume({ ...state, mappedPlans: state.mappedPlans?.filter(p => p.links.some(link => affected.has(link.task))) });
    }
    const next = reviseArrangement(state, input, agent => this.deps.isRoleAvailable(agent) ? this.deps.roleDigest?.(agent, ctx) : undefined);
    if (approvalDigest(next) !== state.executionAuthorization?.digest) throw Error("Execution scope changed");
    const saved = workflows.replace(next, input.generation);
    const control = input.control;
    if (control?.callId) {
      const { callId, task, action } = control;
      const record = (delivery: string) => {
        const latest = workflows.getState(session, object);
        const change = latest.swarm?.tasks.find(t => t.id === task)?.intervention;
        if (change?.callId !== callId || change.generation !== input.generation) return;
        change.delivery = delivery;
        workflows.replace(latest, latest.generation);
      };
      // Persist the hold before touching transport. Never resend on restart or infer adoption.
      void Promise.resolve().then(() => {
        const current = workflows.getState(session, object).swarm?.tasks.find(t => t.id === task);
        if (current?.intervention?.generation !== input.generation || current.attempts.at(-1)?.callId !== callId || !["running", "reserved"].includes(current.state)) return "not sent";
        return this.deps.intervene?.(callId, action, input.reason, ctx);
      })
        .then(result => record(result ?? "unavailable"), () => record("unknown")).catch(() => { /* durable unconfirmed hold */ });
    }
    try { this.deps.onStarted?.(session, object); }
    catch { throw Error(`Arrangement committed at generation ${saved.generation}; inspect before continuing, do not replay`); }
    return workflows.getState(session, object);
  }

  private planScope(session: string, plans: WorkflowProposal["plans"], preview = false) {
    const warnings: string[] = [];
    for (const p of plans ?? []) {
      const current = this.deps.workflows.snapshot(session, p.objectId).find(s => s.object === p.objectId);
      if (!current?.plan || current.revision !== p.revision || approvalDigest(current) !== p.digest) throw Error(`Plan ${p.objectId} missing or changed: expected revision ${p.revision}, current ${current?.revision ?? "missing"}; review tasks ${JSON.stringify(p.links)}, inputs and acceptance checks before preparing again`);
      this.deps.workflows.verifyMirror?.(current);
      const doc = parsePlan(current.plan);
      if (p.links.some(link => !doc.tasks.some(t => t.n === link.entry))) throw Error(`Missing Plan entry: ${p.objectId}`);
      if (doc.status !== "approved" || current.approvedDigest !== p.digest) {
        if (!preview) throw Error(`Plan ${p.objectId} is not approved`);
        warnings.push(`Plan ${p.objectId} is not approved`);
      }
      warnings.push(JSON.stringify({ plan: p.objectId, revision: p.revision, goal: doc.goal, requirements: doc.sections.get("Requirements"),
        tasks: doc.tasks.filter(t => p.links.some(l => l.entry === t.n)), acceptance: doc.acceptance, checks: doc.checks }));
    }
    return warnings;
  }

  prepare(input: { session: string; rootId?: string; objectId: string; targetId: string; basis: unknown; proposal: unknown; definitionRevision?: number }): PreparationResult {
    const session = validId(input.session, "session id"), objectId = validId(input.objectId, "object id"), targetId = validId(input.targetId, "target id");
    const project = this.deps.projectForSession(session);
    if (!project) return { status: "blocked", missing: ["current trusted project binding"], warnings: [] };
    const context = this.deps.createContext(session);
    if (!context || !this.deps.isTrustedContext(context, project)) return { status: "blocked", missing: ["current trusted Pi project context"], warnings: [] };
    const basis = validateWorkflowBasis(input.basis);
    if ((basis.kind === "openspec" || basis.kind === "file") && basis.project !== project) {
      return { status: "blocked", missing: ["workflow basis project does not match the current trusted project"], warnings: [] };
    }
    if (basis.kind === "session" && basis.sessionId !== session) return { status: "blocked", missing: ["session basis belongs to another session"], warnings: [] };
    const proposal = validateWorkflowProposal(input.proposal, { isRoleAvailable: this.deps.isRoleAvailable, compositeRegistered: id => this.compositeAdapters.has(id) });
    const source = this.deps.verifyBasis(basis, session, project);
    const warnings: string[] = workflowProposalWarnings(proposal);
    if (proposal.adaptive) warnings.push("Only the current Crew wave or initial Swarm tasks are issued. Further adjustments stay within the displayed roles, isolation, resource claims, seats and objective; tentative suggestions never dispatch automatically.");
    try {
      if (proposal.plans?.some(p => p.objectId === objectId || (basis.kind === "plan" && p.objectId === basis.objectId))) throw Error("Use a separate run object for mapped Plans");
      warnings.push(...this.planScope(session, proposal.plans, true));
    } catch (error) { return { status: "blocked", missing: [String(error)], warnings }; }
    const missing: string[] = [];
    if (!source.valid) missing.push(source.reason ?? "basis cannot be verified");
    if (source.valid && (basis.kind === "openspec" || basis.kind === "file") && source.digest !== basis.digest) {
      missing.push("source content digest does not match the prepared basis");
    }
    if (!source.approved) warnings.push("source approval is not independently verified; preparation is read-only and a start decision will remain blocked");
    if (basis.kind === "plan") {
      try {
        const state = this.deps.workflows.getState(session, basis.objectId);
        if (!state.plan || state.revision !== basis.revision || source.digest !== basis.digest) missing.push("Plan object/revision/digest no longer matches");
        else if (state.executionAuthorization) warnings.push("the matching Plan already has separate execution authority; this preparation does not consume or replace it");
      } catch { missing.push("Plan object is not bound to this session"); }
    }
    if (proposal.kind === "composite" && !proposal.adapterId) missing.push("composite adapter is not registered");
    if (missing.length) return { status: "blocked", missing, warnings };
    const target = this.deps.workflows.snapshot(session).find(state => state.object === objectId);
    const existingRoot = target?.targetId === targetId && target.executionAuthorization ? target.rootId : undefined;
    const rootId = input.rootId ? validId(input.rootId, "root id") : existingRoot ?? this.roots.get(`${session}:${objectId}`) ?? randomUUID();
    if ([...this.roots.entries()].some(([key, id]) => key.startsWith(`${session}:`) && id === rootId && key !== `${session}:${objectId}`)) return { status: "blocked", missing: ["root id is already bound to another object in this session"], warnings };
    this.roots.set(`${session}:${objectId}`, rootId);
    let definitionSource: PreparedWorkflow["definitionSource"];
    if (input.definitionRevision !== undefined) {
      const saved = this.projectStore(project)?.get(targetId) as { project?: string; definitionId?: string; revision?: number; fileId?: string; digest?: string; basis?: WorkflowBasis; proposal?: WorkflowProposal } | undefined;
      if (!saved?.project || canonicalClaimPath(saved.project) !== canonicalClaimPath(project) || saved.definitionId !== targetId ||
          !Number.isSafeInteger(input.definitionRevision) || saved.revision !== input.definitionRevision ||
          saved.digest !== workflowDigest({ basis: saved.basis, proposal: saved.proposal }) || proposal.kind !== "direct" ||
          !["crew", "swarm"].includes(proposal.mode) || (workflowDigest(saved.proposal) !== workflowDigest(proposal) &&
            !(proposal.mode === "crew" && proposal.adaptive && !saved.proposal?.adaptive &&
              workflowDigest({ ...saved.proposal, adaptive: true }) === workflowDigest(proposal)))) {
        return { status: "blocked", missing: ["saved project definition revision and matching proposal"], warnings };
      }
      definitionSource = { project: canonicalClaimPath(project), definitionId: targetId, fileId: saved.fileId ?? targetId,
        revision: saved.revision, digest: saved.digest, bindingDigest: workflowDigest({ basis, proposal }) };
    }
    const prepared = createPreparedWorkflow({ sessionId: session, rootId, objectId, targetId, basis, proposal, ...(definitionSource && { definitionSource }) });
    if (this.deps.roleDigest) {
      const roles = Object.create(null) as Record<string, string>;
      for (const task of proposal.tasks) {
        const digest = this.deps.roleDigest(task.agent, context);
        if (!digest) return { status: "blocked", missing: ["effective role binding unavailable"], warnings };
        roles[task.id] = digest;
      }
      this.roles.set(prepared.ref, roles);
    }
    if (proposal.kind === "composite") {
      const adapter = this.compositeAdapters.get(proposal.adapterId!)?.adapter;
      if (adapter) {
        this.preparedAdapters.set(prepared.ref, adapter);
        this.stageScopes.set(prepared.ref, workflowDigest([adapter.stages, adapter.initialTaskIds ?? null]));
      }
    }
    this.targetGenerations.set(prepared.ref, target?.generation ?? 0);
    this.owners.set(prepared.ref, this.ownerBinding(project));
    this.modeEpochs.set(prepared.ref, this.deps.workflows.getMode(session).epoch);
    this.prepared.set(prepared.ref, structuredClone(prepared));
    this.actionRefs.set(`${session}:${objectId}`, prepared.ref);
    return { status: "prepared", prepared, warnings };
  }

  private ownerBinding(project: string): string {
    return workflowDigest([project, this.deps.runId?.(), this.deps.ownerGeneration?.()]);
  }

  private sourceReview(record: PreparedWorkflow) {
    const { sessionId: session, basis, ref, objectId } = record;
    const project = this.deps.projectForSession(session), ctx = this.deps.createContext(session);
    if (!project || !ctx || !this.deps.isTrustedContext(ctx, project) || this.owners.get(ref) !== this.ownerBinding(project) ||
        this.actionRefs.get(`${session}:${objectId}`) !== ref || this.modeEpochs.get(ref) !== this.deps.workflows.getMode(session).epoch) {
      throw new Error("Preparation or trusted project changed");
    }
    const source = this.deps.verifyBasis(basis, session, project);
    if (!source.valid || source.digest !== (basis.kind === "session" ? basis.summaryDigest : basis.digest)) throw new Error("Source changed; prepare again");
    return { source, project, ctx };
  }

  private sessionAgreement(basis: Extract<WorkflowBasis, { kind: "session" }>, ctx: ReturnType<WorkflowLaunchDependencies["createContext"]>): string {
    return sessionSource(ctx, basis).content;
  }

  private approvalPrompt(record: PreparedWorkflow): string {
    const { project, ctx } = this.sourceReview(record);
    const basis = record.basis;
    if (basis.kind === "plan") throw new Error("Use /plan approve for Plan approval");
    const dynamic = record.proposal.adapterId?.startsWith("dynamic.");
    if (basis.kind !== "session") {
      const detail = directSourcePrompt(basis, project);
      if (!dynamic) return detail;
      // Keep the canonical path and digest returned by the trusted snapshot verifier.
      const verified = JSON.parse(detail);
      return [`Project: ${JSON.stringify(verified.project)}`, `${verified.kind}: ${JSON.stringify(verified.source)}`,
        `SHA-256: ${verified.digest}`].join("\n");
    }
    const text = this.sessionAgreement(basis, ctx);
    if (!dynamic) return JSON.stringify({ project, basis, text });
    // Quote each user line so that it cannot masquerade as approval instructions.
    const quoted = text.split("\n").map(line => `│ ${line.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, c => `\\u{${c.codePointAt(0)!.toString(16)}}`)}`);
    return [`Project: ${JSON.stringify(project)}`, `Session: ${JSON.stringify(basis.sessionId)}`, `Message: ${JSON.stringify(basis.messageId)}`,
      `SHA-256: ${basis.summaryDigest}`, "User message:", ...quoted].join("\n");
  }

  async approveSource(ref: string, session: string, confirm: (detail: string) => Promise<boolean>): Promise<boolean> {
    const record = this.prepared.get(ref);
    if (!record || record.sessionId !== session) throw new Error("Missing same-session preparation");
    const detail = this.approvalPrompt(record), started = this.now();
    if (!await confirm(`Object: ${record.objectId}; target: ${record.targetId}\n${detail}\nApprove this exact source only if your direct approval suffices under its rules. Decline if another record is required or rules are unclear.`)) return false;
    const now = this.now();
    if (now < started || now - started >= 300_000 || this.approvalPrompt(record) !== detail) throw new Error("Source approval expired or changed");
    this.sourceReceipts.set(ref, { basis: structuredClone(record.basis), session, project: this.deps.projectForSession(session)!,
      object: record.objectId, target: record.targetId, root: record.rootId, preparation: record.digest, approvedAt: now, approvalId: randomUUID() });
    return true;
  }

  requireApprovedSource(ref: string): void {
    const record = this.prepared.get(ref);
    if (!record) throw new Error("Preparation missing");
    const { source } = this.sourceReview(record);
    if (source.approved) return;
    if (!this.sourceReceipts.has(ref)) throw new Error("Independent source approval required before preconfirmation");
    this.approvalPrompt(record);
  }

  checkSourceForResume(state: BoundState, taskId?: string): void {
    this.planScope(state.session, state.mappedPlans?.filter(p => !taskId || p.links.some(link => link.task === taskId)));
    const receipt = state.sourceReceipt;
    if (!receipt) {
      if (state.basisKind === "session") {
        // A provider may independently attest the exact binding. The
        // native session adapter never treats readable text as approval.
        const basis = state.attestedBasis ?? state.composite?.record.basis;
        const project = this.deps.projectForSession(state.session);
        if (!project || basis?.kind !== "session" || basis.sessionId !== state.session) throw Error("Missing session approval; rebind");
        const verified = this.deps.verifyBasis(basis, state.session, project);
        if (!verified.valid || !verified.approved || verified.digest !== basis.summaryDigest) throw Error("Missing session approval; rebind");
      }
      if (state.basisKind === "file" || state.basisKind === "openspec") throw new Error("Missing external source approval");
      return;
    }
    const project = this.deps.projectForSession(state.session);
    if (!project || project !== receipt.project || receipt.object !== state.object || receipt.session !== state.session ||
        receipt.target !== state.targetId || receipt.root !== state.rootId || receipt.basis.kind !== state.basisKind || !receipt.approvalId) throw new Error("Source approval binding changed");
    const source = this.deps.verifyBasis(receipt.basis, state.session, project);
    if (!source.valid || source.digest !== (receipt.basis.kind === "session" ? receipt.basis.summaryDigest : receipt.basis.digest)) throw new Error("Source changed; review again");
    if (receipt.basis.kind === "session") {
      if (receipt.basis.sessionId !== state.session) throw new Error("Session agreement unavailable; rebind");
      this.sessionAgreement(receipt.basis, this.deps.createContext(state.session));
    } else if (receipt.basis.kind === "plan" || receipt.basis.approvalRef !== undefined ||
        (receipt.basis.kind === "openspec" && receipt.basis.revision !== `sha256:${source.digest}`)) throw Error("Invalid external source binding");
  }

  decide(ref: string, choice: DecisionChoice, trustedEvent: TrustedWorkflowEvent, goal?: GoalDecisionDefinition): DecisionResult {

    const record = this.prepared.get(validId(ref, "preparation reference"));
    if (!record) return { status: "stale", ref, missing: ["preparation is missing or expired"], warnings: [] };
    const eventCheck = this.verifyEvent(record, trustedEvent, choice);
    if (eventCheck.length) return { status: "blocked", ref, objectId: record.objectId, missing: eventCheck, warnings: [] };
    const previous = this.decisions.get(trustedEvent.eventId);
    if (previous) return previous.ref === ref && previous.choice === choice ? previous.result
      : { status: "blocked", ref, objectId: record.objectId, missing: ["event already consumed for another decision"], warnings: [] };
    if (choice === "defer" || trustedEvent.action === "defer") {
      const result: DecisionResult = { status: "deferred", ref, objectId: record.objectId, reason: "explicitly deferred; no execution authority or resource reservation was created" };
      this.decisions.set(trustedEvent.eventId, { ref, choice, result });
      return result;
    }
    const composite = this.preparedAdapters.get(ref);
    if (choice === "start" && goal !== undefined) {
      return { status: "blocked", ref, objectId: record.objectId, missing: ["explicit Goal decision required"], warnings: [supervisionBlocker] };
    }
    if (record.proposal.kind === "composite") {
      const registration = this.compositeAdapters.get(record.proposal.adapterId!);
      if (!registration || !composite || registration.adapter !== composite || (goal && choice === "start") || this.stageScopes.get(ref) !== workflowDigest([composite.stages, composite.initialTaskIds ?? null])) {
        const reason = !registration ? "composite adapter is no longer registered; prepare again"
          : "composite child admission unavailable or changed; review root scope again";
        return { status: "blocked", ref, objectId: record.objectId, missing: [reason], warnings: [] };
      }
    }
    const project = this.deps.projectForSession(record.sessionId);
    const ctx = this.deps.createContext(record.sessionId);
    if (!project || !ctx || !this.deps.isTrustedContext(ctx, project)) return { status: "blocked", ref, objectId: record.objectId, missing: ["trusted current Pi context"], warnings: [] };
    const mode = this.deps.workflows.getMode(record.sessionId);
    if (this.owners.get(ref) !== this.ownerBinding(project) || mode.mode !== "normal" || mode.epoch !== this.modeEpochs.get(ref) || this.actionRefs.get(record.sessionId + ":" + record.objectId) !== ref)
      return { status: "blocked", ref, objectId: record.objectId, missing: ["planning mode or proposal changed; prepare again in normal mode"], warnings: [] };
    const roles = this.roles.get(ref);
    if (record.proposal.tasks.some(task => !this.deps.isRoleAvailable(task.agent) || (roles && roles[task.id] !== this.deps.roleDigest?.(task.agent, ctx))))
      return { status: "blocked", ref, objectId: record.objectId, missing: ["prepared Worker role is no longer available"], warnings: [] };
    try { this.planScope(record.sessionId, record.proposal.plans); }
    catch (error) { return { status: "blocked", ref, missing: [String(error)], warnings: [] }; }
    const basis = this.deps.verifyBasis(record.basis, record.sessionId, project);
    const expectedDigest = record.basis.kind === "session" ? record.basis.summaryDigest : record.basis.digest;
    if (!basis.valid || basis.digest !== expectedDigest) return { status: "stale", ref, objectId: record.objectId, missing: [basis.reason ?? "basis revision or digest changed"], warnings: [] };
    const receipt = this.sourceReceipts.get(ref);
    if (receipt) {
      try { this.approvalPrompt(record); }
      catch { return { status: "stale", ref, missing: ["Source approval changed; review again"], warnings: [] }; }
    }
    if (!basis.approved && !receipt) return { status: "blocked", ref, objectId: record.objectId, missing: [basis.reason ?? "source approval is not independently verified"], warnings: [] };
    if (record.proposal.supervision === "goal" && !record.proposal.tasks.some(task => task.checks?.length)) {
      return { status: "blocked", ref, objectId: record.objectId, missing: ["supervised workflows require at least one frozen Goal check"], warnings: [] };
    }
    const dynamic = Boolean(composite?.interpreter && record.proposal.adapterId?.startsWith("dynamic."));
    const supervised = record.proposal.supervision === "goal" || choice === "attach_goal" || choice === "resume_goal";
    const binding = supervised ? this.currentGoalBinding(record.sessionId) : undefined;
    let existing = this.deps.workflows.snapshot(record.sessionId).find(state => state.object === record.objectId);
    if (((choice === "start" || !existing?.executionAuthorization) && (existing?.generation ?? 0) !== this.targetGenerations.get(ref)) || this.owners.get(ref) !== this.ownerBinding(project))
      return { status: "blocked", ref, objectId: record.objectId, missing: ["target generation or owner changed; prepare again"], warnings: [] };
    if (existing && (existing.stopped || existing.paused || (choice === "start" && existing.swarm && existing.swarm.state !== "closed"))) return { status: "blocked", ref, objectId: record.objectId, missing: ["target workflow is stopped, paused, or already running"], warnings: [] };
    const store = this.projectStore(project);
    if (store && !(choice !== "start" && existing?.executionAuthorization)) {
      const claimed = store.get(`claim:${record.targetId}`) as { state?: unknown; session?: unknown; executionId?: unknown } | undefined;
      if (claimed?.state === "active" || claimed?.state === "unknown") return { status: "blocked", ref, objectId: record.objectId, missing: ["project definition already active or uncertain; reconcile its original execution before starting"], warnings: [] };
    }
    const currentDigest = existing ? this.deps.workflows.decisionDigest(record.sessionId, record.objectId) : "workflow:new";
    const currentVersion = existing ? this.deps.workflows.version(record.sessionId, record.objectId) : "workflow:new";
    const original = existing ? structuredClone(existing) : undefined;
    const definition = goal ?? { description: record.proposal.objective, checks: record.proposal.tasks.flatMap(task => task.checks ?? []),
      maxTurns: record.proposal.maxTurns, maxMinutes: record.proposal.maxMinutes };
    if (choice === "resume_goal" || choice === "attach_goal" && existing?.executionAuthorization) {
      if (!existing?.goal && choice === "resume_goal") return { status: "blocked", ref, objectId: record.objectId, missing: ["original Goal unavailable"], warnings: [] };
      if (!existing?.executionAuthorization || existing.targetId !== record.targetId || existing.rootId !== record.rootId || (composite && !dynamic) || !this.deps.workflows.executionAuthorized(record.sessionId, record.objectId))
        return { status: "blocked", ref, objectId: record.objectId, missing: ["matching original execution required"], warnings: [] };
      try {
        this.checkSourceForResume(existing);
        const originalGoal = existing.goal;
        const frozen = choice === "resume_goal" && originalGoal ? { id: originalGoal.id, description: originalGoal.description!, checks: originalGoal.checks!,
          maxMinutes: originalGoal.maxMinutes, maxTurns: originalGoal.maxTurns } : definition;
        const changed = this.deps.workflows.decide({ action: choice, session: record.sessionId, object: record.objectId, id: `goal-${trustedEvent.eventId}`,
          generation: existing.generation, digest: currentDigest, shownVersion: currentVersion, source: "trusted-ui", expiresAt: trustedEvent.createdAt + 300_000, goal: frozen });
        const result: DecisionResult = { status: "started", objectId: changed.object, revision: changed.revision ?? 1, generation: changed.generation,
          mode: changed.mode, executionAuthorization: existing.executionAuthorization.decisionId, supervision: "queued" };
        this.decisions.set(trustedEvent.eventId, { ref, choice, result });
        return result;
      } catch (error) { return { status: "blocked", ref, objectId: record.objectId, missing: [String(error)], warnings: [] }; }
    }
    if (supervised && (!definition?.checks?.length || !definition.description?.trim() || definition.checks.some(c => c.kind !== "contains" || !c.file?.trim() || !c.text?.trim())))
      return { status: "blocked", ref, objectId: record.objectId, missing: ["frozen Goal checks required"], warnings: [] };
    if (record.basis.kind === "plan" && !existing?.plan) return { status: "stale", ref, objectId: record.objectId, missing: ["Plan no longer exists"], warnings: [] };
    if (existing?.plan && (record.basis.kind !== "plan" || !trustedEvent.confirmPlanScope || existing.approvedDigest !== currentDigest || record.basis.digest !== currentDigest || existing.revision !== record.basis.revision)) return { status: "blocked", ref, objectId: record.objectId, missing: ["existing Plan requires matching source approval and explicit execution scope confirmation"], warnings: [] };
    // A new launch cannot silently replace a previously approved Goal.
    if (existing?.goal && !(composite && !supervised && existing.goal.supervisionPaused && compatibleGoal(existing) && existing.rootId === record.rootId &&
        existing.targetId === record.targetId && existing.executionAuthorization && this.deps.workflows.executionAuthorized(record.sessionId, record.objectId)))
      return { status: "blocked", ref, objectId: record.objectId, missing: ["existing Goal requires a verified supervision transition"], warnings: [supervisionBlocker] };
    if (supervised && ((composite && !dynamic) || !binding || !Number.isSafeInteger(definition.maxTurns) || !(definition.maxTurns! > 0) || !Number.isFinite(definition.maxMinutes ?? 4320) || (definition.maxMinutes ?? 4320) <= 0))
      return { status: "blocked", ref, objectId: record.objectId, missing: [composite && !dynamic ? "composite supervision unavailable" : binding ? "valid Goal budget required" : "current supervised-request provider/model binding"], warnings: [] };
    const decisionId = `launch-${trustedEvent.eventId}`;
    if (composite && !this.compositeDispatchAllowed(composite, record.proposal.adapterId!))
      return { status: "blocked", ref, objectId: record.objectId, missing: ["composite dispatch unavailable"], warnings: [] };
    const admissionContext = composite ? undefined : this.deps.getAdmissionContext?.();
    if (!admissionContext && !composite) return { status: "blocked", ref, objectId: record.objectId, missing: ["active workflow reconciler and durable admission manager are unavailable"], warnings: [] };
    const state: WorkflowState = existing ?? { session: record.sessionId, object: record.objectId, generation: 0, revision: 0, mode: "solo", paused: false, stopped: false, consumed: [] };
    state.revision = (state.revision ?? 0) + 1;
    state.mode = record.proposal.mode;
    if (roles) state.roleDigests = structuredClone(roles);
    const swarm = this.toSwarm(record)!;
    state.swarm = swarm;
    delete state.arrangement;
    delete state.mappedPlans;
    delete state.settlementGaps;
    if (record.proposal.plans) state.mappedPlans = structuredClone(record.proposal.plans);
    const later = record.proposal.adaptive && state.mode === "crew" ? record.proposal.tasks.filter(t => t.wave !== 1) : [];
    if (record.proposal.adaptive) {
      state.arrangement = { original: structuredClone(record.proposal), roles: structuredClone(roles ?? {}), history: [], graphDigest: "" };
      if (later.length) swarm.tasks = swarm.tasks.filter(t => !later.some(l => l.id === t.id));
    }
    if (later.length || record.proposal.tentative) state.workRecord = { ...state.workRecord,
      tentative: [...(record.proposal.tentative ?? []), ...later.map(t => JSON.stringify(t))] };
    if (state.plan && !existing?.plan) delete state.plan;
    if (!existing) {
      state.plan = undefined;
      state.approvedDigest = undefined;
      state.planCompletion = undefined;
      state.goal = undefined;
      state.wave = undefined;
    }
    if (supervised) {
      state.goal = { id: decisionId, binding, description: definition.description, checks: structuredClone(definition.checks),
        maxTurns: definition.maxTurns!, maxMinutes: definition.maxMinutes ?? 4320, startedAt: this.now(), turnsUsed: 0, elapsedMinutes: 0, noProgress: 0 };
      state.goal.authorization = goalDigest(state.goal);
      noteGoalContinuation(state, `start:${decisionId}`);
      delete state.userIntervened;
    }
    swarm.revision = state.revision;
    if (record.proposal.mode === "crew") state.wave = Object.fromEntries(record.proposal.tasks.filter(task => !later.includes(task)).map(task => [task.id, task.wave! ]));
    else delete state.wave;
    if (state.arrangement) state.arrangement.graphDigest = arrangementDigest(state);
    const proposedDigest = approvalDigest(state);
    if (state.plan) state.approvedDigest = proposedDigest;
    const workflowId = createHash("sha256").update(JSON.stringify([this.deps.runId?.(), record.sessionId, record.objectId])).digest("hex");
    const currentState = existing ? original! : undefined;
    const decision: Decision = {
      id: `launch-${trustedEvent.eventId}`, session: record.sessionId, object: record.objectId,
      generation: existing?.generation ?? 0, digest: currentDigest,
      action: "run", shownVersion: currentVersion,
      expiresAt: trustedEvent.createdAt + 5 * 60_000, source: "trusted-ui",
      scope: `launch:${record.rootId}:${record.targetId}:${proposedDigest}` + (composite ? `:${workflowDigest([record.digest, composite.stages, composite.initialTaskIds ?? null])}` : ""),
    };
    if (!state.goal) delete state.userIntervened;
    state.rootId = record.rootId;
    state.targetId = record.targetId;
    // null is an independent launch; absence denotes unverifiable legacy history.
    state.definitionSource = record.definitionSource ? { ...record.definitionSource, launchId: decision.id } : null;
    state.basisKind = record.basis.kind;
    if (record.proposal.kind === "direct" && record.proposal.mode !== "solo" &&
        (record.basis.kind === "file" || record.basis.kind === "openspec")) {
      const source = record.basis;
      state.workRecord = { ...state.workRecord, sources: [{ kind: source.kind,
        id: source.kind === "file" ? source.path : source.changeId, digest: source.digest,
        revision: source.kind === "file" ? `sha256:${source.digest}` : source.revision }] };
    }
    if (!receipt && basis.approved && record.basis.kind === "session") (state as BoundState).attestedBasis = structuredClone(record.basis);
    else delete (state as BoundState).attestedBasis;
    if (receipt) (state as BoundState).sourceReceipt = structuredClone(receipt);
    else delete (state as BoundState).sourceReceipt;
    state.proposalKind = record.proposal.kind;
    state.ownerEpoch = (existing?.ownerEpoch ?? 0) + 1;
    state.generation = (existing?.generation ?? 0) + 1;
    state.executionAuthorization = { decisionId: decision.id, digest: proposedDigest, version: planVersion(proposedDigest), session: record.sessionId, scope: decision.scope, authorizedAt: this.now() };
    state.consumed = [...(existing?.consumed ?? []), decision.id];
    if (composite) state.composite = structuredClone({ record, stages: composite.stages,
      initialTaskIds: composite.initialTaskIds, modeEpoch: mode.epoch, project });
    else delete state.composite;
    const nextState = JSON.stringify(state);
    let publish: (() => void) | undefined;
    if ((this.deps.getLedger?.() ?? this.deps.ledger) && this.deps.runId?.() && this.deps.ownerGeneration?.() !== undefined) {
      const runId = this.deps.runId()!;
      const generation = this.deps.ownerGeneration()!;
      const identity = existing ? (this.deps.getLedger?.() ?? this.deps.ledger)!.workflowIdentity(runId, record.sessionId, record.objectId) : undefined;
      const start: WorkflowStartCommit = {
        session: record.sessionId, objectId: record.objectId, workflowId: identity?.workflow_id ?? workflowId,
        ...(currentState ? { expectedState: JSON.stringify(currentState) } : {}), nextState,
        decision: { decisionId: decision.id, workflowId: identity?.workflow_id ?? workflowId, action: decision.action, scope: decision.scope ?? decision.object, digest: decision.digest, shownVersion: decision.shownVersion ?? "workflow:new", session: decision.session, source: decision.source ?? "trusted-ui", expiresAt: decision.expiresAt },
        ...(store ? { projectDefinitionId: record.targetId } : {}), executionId: record.rootId,
      };
      try {
        (this.deps.getLedger?.() ?? this.deps.ledger)!.commitWorkflowStart(runId, generation, start, () => {
          if (composite) {
            const batch = reserveComposite(composite, record, state, decisionId, runId, generation, this.deps, this.now,
              () => this.compositeDispatchAllowed(composite, record.proposal.adapterId!));
            publish = () => this.publishComposite(decisionId, generation, composite, batch);
            return batch.count;
          }
          const outcome = admissionContext!.reconciler.admitAuthorized({
            session: record.sessionId, objectId: record.objectId, rootId: record.rootId,
            ownerEpoch: state.ownerEpoch!, decisionId, nextState: JSON.parse(nextState),
            allowedTaskIds: swarm.tasks.map(task => task.id),
          });
          if (!outcome?.admitted || outcome.blocked.length || outcome.admitted !== (outcome.eligible ?? swarm.tasks.length)) {
            throw new Error(outcome?.blocked.join("; ") || "initial batch could not be fully reserved");
          }
          publish = outcome.publish;
          return outcome.admitted;
        });
      } catch (error) {
        return { status: "blocked", ref, objectId: record.objectId, missing: [error instanceof Error ? error.message : "launch reservation failed"], warnings: [] };
      }
    } else {
      return { status: "blocked", ref, objectId: record.objectId, missing: ["atomic workflow start intent unavailable; no start authority was written"], warnings: [] };
    }
    const pending: DecisionResult = { status: "blocked", ref, objectId: record.objectId, missing: ["launch intent committed; admission pending reconciliation"], warnings: [] };
    this.decisions.set(trustedEvent.eventId, { ref, choice, result: pending });
    const reconcilePending = (): DecisionResult => {
      pending.committedDecisionId = decisionId;
      pending.warnings = ["Launch committed; do not start again. Inspect this execution before continuing."];
      try {
        const live = this.deps.workflows.getState(record.sessionId, record.objectId);
        if (live.rootId === record.rootId && live.ownerEpoch === state.ownerEpoch && live.executionAuthorization?.decisionId === decisionId && live.swarm) {
          pending.admittedTaskIds = live.swarm.tasks.filter(task => task.attempts.length > 0).map(task => task.id);
        }
      } catch { /* No verified ledger view: leave admitted task IDs unknown. */ }
      return pending;
    };
    try {
      publish?.();
      const current = this.deps.workflows.getState(record.sessionId, record.objectId);
      if (current.ownerEpoch !== state.ownerEpoch || current.executionAuthorization?.decisionId !== decisionId) return reconcilePending();
      const result: DecisionResult = {
        status: "started", ...(composite?.interpreter ? { runId: record.rootId } : {}), objectId: record.objectId, revision: current.revision ?? 1, generation: current.generation,
        mode: current.mode, executionAuthorization: decisionId, supervision: !current.goal || current.goal.completed ? "none" : current.goal.supervisionPaused ? "paused" : current.goal.binding ? "queued" : "blocked",
      };
      this.decisions.set(trustedEvent.eventId, { ref, choice, result });
      return result;
    } catch (error) {
      pending.missing = [error instanceof Error ? error.message : "workflow task admission is uncertain; reconciliation required"];
      return reconcilePending();
    }
  }

  // A control snapshot is not a preparation: it cannot be passed to decide().
  controlRef(session: string, objectId: string): string | undefined {
    if (this.deps.currentSession?.() !== session) return undefined;
    const state = this.deps.workflows.getState(session, objectId);
    const preparedRef = this.actionRefs.get(`${session}:${objectId}`);
    if (!preparedRef && !(state.rootId && state.targetId && state.ownerEpoch)) return undefined;
    return workflowDigest(["control", session, objectId, this.deps.runId?.(), this.deps.ownerGeneration?.(),
      state.rootId, state.targetId, state.ownerEpoch, state.generation, preparedRef]);
  }

  control(ref: string, action: "pause_supervision" | "resume_supervision" | "pause_dispatch" | "resume_dispatch" | "cancel", trustedEvent: TrustedWorkflowEvent): { status: "applied" | "blocked" | "stale"; objectId?: string; reasons: string[] } {

    const { sessionId, objectId } = trustedEvent;
    const record = { sessionId, objectId };
    const invalid = this.verifyEnvelope({ ...record, ref }, trustedEvent, action);
    if (invalid.length) return { status: "blocked", objectId, reasons: invalid };
    const state = this.deps.workflows.getState(sessionId, objectId);
    if (!ref || ref !== this.controlRef(sessionId, objectId)) return { status: "stale", objectId, reasons: ["displayed workflow or execution owner changed"] };
    const previous = this.controlEvents.get(trustedEvent.eventId);
    if (previous) return previous;
    const next = structuredClone(state);
    if ((action === "resume_dispatch" || action === "resume_supervision") && (next.stopped || next.swarm?.state === "stopped")) {
      return { status: "blocked", objectId, reasons: ["terminal workflow cannot resume"] };
    }
    if ((action === "pause_dispatch" || action === "resume_dispatch" || action === "cancel") &&
        (next.stopped || next.swarm?.state === "stopped" || next.swarm?.state === "closed")) {
      return { status: "blocked", objectId, reasons: ["execution already ended"] };
    }
    if (!next.goal && ["pause_supervision", "resume_supervision"].includes(action)) return { status: "blocked", objectId: record.objectId, reasons: ["no Goal supervision is attached"] };
    if ((action === "pause_supervision" || action === "resume_supervision") && (next.stopped || next.swarm?.state === "stopped" || next.goal?.completed)) {
      return { status: "blocked", objectId, reasons: ["terminal workflow or completed Goal cannot change supervision"] };
    }
    if (action === "resume_dispatch" || action === "resume_supervision") {
      try { this.checkSourceForResume(state); }
      catch { return { status: "blocked", objectId, reasons: ["Source approval unavailable or changed; review again"] }; }
    }
    if (action === "resume_supervision") {
      const candidate = { ...next, userIntervened: false, goal: { ...next.goal!, supervisionPaused: false } };
      const decision = judgeSupervision(candidate, this.deps.currentModelBinding?.(), "enqueue", undefined, this.now());
      if (decision.status === "blocked" || next.goal?.activity) return { status: "blocked", objectId, reasons: decision.status === "blocked" ? decision.reasons : [supervisionUnverified] };
      next.goal = candidate.goal;
      delete next.userIntervened;
      noteGoalContinuation(next, `resume:${trustedEvent.eventId}`);
    }
    if (action === "pause_supervision") {
      next.goal!.supervisionPaused = true;
    } else if (action === "pause_dispatch" || action === "resume_dispatch" || action === "cancel") {
      if (action === "pause_dispatch") next.paused = true;
      if (action === "resume_dispatch") {
        next.paused = false;
      }
      if (action === "cancel") { next.stopped = true; next.executionAuthorization = undefined; if (next.swarm) next.swarm.state = "stopped"; }
    }
    try {
      this.deps.workflows.replace(next, state.generation);
    } catch (error) {
      const result = { status: "stale" as const, objectId: record.objectId, reasons: [error instanceof Error ? error.message : "workflow changed"] };
      this.controlEvents.set(trustedEvent.eventId, result);
      return result;
    }
    if (action === "cancel" && state.executionAuthorization) {
      const id = state.executionAuthorization.decisionId;
      this.compositeSignals.get(id)?.abort();
      this.compositeSignals.delete(id);
    }
    const result = { status: "applied" as const, objectId, reasons: [] as string[] };
    this.controlEvents.set(trustedEvent.eventId, result);
    try {
      const reason = this.deps.onStarted?.(sessionId, objectId);
      if (action === "resume_dispatch" && reason) result.reasons.push(`dispatch pause cleared; Dynamic not resumed: ${reason}`);
    } catch { result.reasons.push("control committed; reconciliation pending verification; do not replay"); }
    return result;
  }

  inspect(session: string, object: string): WorkflowInspectProjection {
    const currentSession = validId(session, "session id"), objectId = validId(object, "object id");
    const state = this.deps.workflows.getState(currentSession, objectId);
    const reason: string[] = [];
    const projectionTasks = state.swarm?.tasks.filter(countedTask) ?? [];
    if (state.swarm) reason.push(...executionFacts(state.swarm.tasks, state.swarm.state, en => en));
    const stopped = state.stopped || state.swarm?.state === "stopped";
    const completed = Boolean(state.goal?.completed);
    const pendingGoal = state.goal && !stopped && !completed;
    const isOrdinaryAuthorized = Boolean(state.executionAuthorization?.decisionId
      && state.executionAuthorization.session === currentSession
      && state.consumed.includes(state.executionAuthorization.decisionId)
      && this.deps.workflows.executionAuthorized(currentSession, objectId));
    const queue = (() => {
      try { return this.deps.workflows.goalDecision(currentSession); }
      catch { reason.push("Goal queue unverified"); return undefined; }
    })();
    const currentTime = this.now();
    const activeSince = state.goal && liveGoal(state.goal) ? state.goal.activeSince : undefined;
    const effectiveElapsed = state.goal && state.goal.elapsedMinutes + (activeSince === undefined ? 0 : Math.max(0, currentTime - activeSince) / 60000);
    const decision = judgeSupervision(state, undefined, "inspect", undefined, currentTime);
    const supervisionPaused = pendingGoal && (state.goal?.supervisionPaused || state.userIntervened || state.paused);
    if (pendingGoal && state.userIntervened) reason.push("user intervention; automatic follow-up paused");
    if (state.plan && !state.stopped) {
      try {
        const status = parsePlan(state.plan).status;
        if (status !== "done" && (status !== "approved" || state.approvedDigest !== approvalDigest(state))) reason.push("Plan approval required");
      } catch { reason.push("Plan document unverified; execution from ledger"); }
    }
    if (state.paused && !stopped) reason.push("dispatch paused");
    if (stopped) reason.push("stopped");
    if (completed) reason.push("Goal completed");
    if (pendingGoal && state.goal) {
      if (supervisionPaused) reason.push(isOrdinaryAuthorized ? "supervision paused; independent execution remains authorized" : "supervision paused");
      else if (decision.status === "blocked") reason.push(...decision.reasons);
      const budget = goalBudgetReason(state.goal, currentTime);
      if (budget && budget !== "supervision-unverified" && !reason.includes(budget)) reason.push(budget);
      if (Number.isFinite(state.goal.elapsedMinutes) && Number.isFinite(state.goal.maxMinutes) && state.goal.elapsedMinutes >= state.goal.maxMinutes) reason.push("time budget exhausted");
      if (Number.isSafeInteger(state.goal.turnsUsed) && Number.isSafeInteger(state.goal.maxTurns) && state.goal.turnsUsed >= state.goal.maxTurns) reason.push("turn budget exhausted");
      if (Number.isSafeInteger(state.goal.noProgress) && state.goal.noProgress >= 2) reason.push("no-progress limit reached");
      if (budget === "invalid-budget") reason.push("Goal clock or budget is invalid; verify before supervised resume");
      if (state.goal.completionRequested && !reason.includes("completion-pending")) reason.push("completion-pending");
      const queueReason = queue?.queue.find(item => item.object === objectId)?.reason;
      if (queueReason && !["paused", "supervision-unverified"].includes(queueReason) && !reason.includes(queueReason)) reason.push(queueReason);
    }
    if (projectionTasks.some(task => task.state === "unknown" || task.attempts.at(-1)?.status === "unknown")) reason.push("worker state unknown");
    if (projectionTasks.some(task => task.state === "reported")) reason.push("independent verification pending", "report received; acceptance pending");
    if (state.swarm && state.swarm.ownedChildren.length > 0) reason.push("owned child execution is not yet confirmed stopped");
    const accepted = state.swarm ? projectionTasks.filter(task => task.state === "accepted").length : null;
    const pendingVerification = state.swarm ? projectionTasks.filter(task => task.state === "reported").length : null;
    const running = state.swarm ? projectionTasks.filter(task => task.state === "reserved" || task.state === "running").length : null;
    const failed = state.swarm ? projectionTasks.filter(task => task.state === "failed").length : null;
    // Project only structured evidence. Never forward a worker report, prompt or check contents.
    const gaps = projectionTasks.filter(task => task.state === "failed" || (task.state === "reported" && task.attempts.at(-1)?.checkFailure));
    for (const task of gaps.slice(0, 5)) {
      const last = task.attempts.at(-1), grant = task.rework;
      const remaining = grant?.decisionId && Number.isSafeInteger(grant.budget) && Number.isSafeInteger(grant.used) && grant.used >= 0 && grant.used <= grant.budget
        ? grant.budget - grant.used : 0;
      const cause = last?.checkFailure ? "acceptance check failed" : "worker failed";
      reason.push(`${boundedInspectId(task.id) ?? "[task]"}: ${cause}; attempts=${task.attempts.length}; authorized rework remaining=${remaining}`);
    }
    if (gaps.some(task => task.decision === "unknown")) reason.push("Worker state requires reconciliation");
    const unique = state.swarm ? new Set(projectionTasks.map(task => task.id)).size : null;
    const blocked = state.swarm ? projectionTasks.filter(task => task.state === "unknown" || (task.state === "ready" && (task.decision === "unknown" || task.decision === "needs-decision" || Boolean(task.waitReason)))).length : null;
    const currentTask = projectionTasks.find(task => task.state === "running" || task.state === "reserved")
      ?? projectionTasks.find(task => task.state === "reported")
      ?? projectionTasks.find(task => task.state === "failed" || task.state === "unknown");
    const shortTaskName = currentTask ? boundedInspectLabel(currentTask.description) ?? boundedInspectId(currentTask.id) ?? "[task]" : undefined;
    const taskBlockReason = projectionTasks.some(task => task.state !== "failed" && task.state !== "unknown" && task.decision === "unknown")
      ? "Worker state requires reconciliation"
      : projectionTasks.some(task => task.state !== "failed" && (task.decision === "needs-decision" || (task.state === "ready" && task.waitReason)))
        ? "task awaits an explicit decision or reconciliation" : undefined;
    if (taskBlockReason && !reason.includes(taskBlockReason)) reason.push(taskBlockReason);
    const dispatchReason = stopped ? "cancelled; no new work" : state.paused ? "explicit dispatch pause"
      : state.goal && !isOrdinaryAuthorized ? "independent execution authorization required"
        : blocked !== null && blocked > 0 ? "one or more tasks are blocked or need reconciliation" : undefined;
    return {
      sessionId: currentSession, objectId,
      rootId: boundedInspectId(state.rootId), targetId: boundedInspectId(state.targetId), ownerEpoch: boundedInspectCounter(state.ownerEpoch),
      revision: boundedInspectCounter(state.revision),
      kind: state.proposalKind ?? (state.swarm ? "execution" : state.plan ? "plan" : "direct"),
      sourceType: state.basisKind ?? null, mode: state.mode,
      progress: { accepted, total: state.swarm ? projectionTasks.length : null, currentTask: shortTaskName ?? null },
      supervision: !state.goal || completed ? "none" : stopped ? "blocked" : supervisionPaused ? "paused" : decision.status === "blocked" ? "blocked" : state.goal.activeSince === undefined ? "queued" : "active",
      dispatch: stopped || state.swarm?.state === "closed" ? "stopped" : state.paused ? "paused" : completed && !state.swarm ? "not-started" : dispatchReason ? "blocked" : state.swarm ? "enabled" : "not-started",
      stop: stopped ? "stopped" : "none",
      reasons: [...new Set(reason)],
      nextAction: reason.includes("worker state unknown") || reason.includes("Worker state requires reconciliation")
        ? "reconcile the original Worker and writer state; do not replay"
        : state.swarm?.ownedChildren.length ? "reconcile owned child work before close or handoff"
        : stopped ? "workflow is terminal; create a new explicitly authorized revision"
        : completed && (!state.swarm || state.swarm.state === "closed") ? "Goal completed; review frozen check evidence"
        : state.swarm?.state === "closed" && !pendingGoal ? "execution closed; review delivery evidence separately"
        : state.paused ? "resume dispatch explicitly after checking remaining reasons"
        : pendingGoal && !isOrdinaryAuthorized && reason.includes("unauthorized") ? "review and approve the Goal and frozen checks"
        : pendingGoal && !isOrdinaryAuthorized && goalBudgetReason(state.goal!, currentTime) ? "verify the original Goal budget and activity before supervised resume"
        : pendingGoal && !isOrdinaryAuthorized ? decision.status === "eligible" ? "monitor Goal progress" : decision.reasons[0] ?? supervisionUnverified
        : state.arrangement && state.swarm?.state === "active" && projectionTasks.every(t => t.state === "accepted") ? "review feedback and submit the next arrangement or explicitly close with evidence"
        : gaps.length ? "check original task evidence first; verify directly, rework or replan unfinished tasks within authorization"
        : pendingVerification ? "verify reported work independently before unlocking dependents"
        : taskBlockReason ? "review the blocked task and provide only its required authorization or reconciliation"
        : reason.some(item => item.includes("budget")) ? "review the exhausted budget and obtain a new matching decision"
        : "continue only through the existing scheduler and authorization checks",
      goal: state.goal ? {
        id: boundedInspectId(state.goal.id) ?? boundedInspectId(state.rootId),
        turnsUsed: boundedInspectCounter(state.goal.turnsUsed),
        maxTurns: boundedInspectCounter(state.goal.maxTurns),
        elapsedMinutes: effectiveElapsed !== undefined && Number.isFinite(effectiveElapsed) && effectiveElapsed >= 0 ? effectiveElapsed : null,
        maxMinutes: Number.isFinite(state.goal.maxMinutes) && state.goal.maxMinutes > 0 ? state.goal.maxMinutes : null,
        activeSince: activeSince ?? null,
        noProgress: boundedInspectCounter(state.goal.noProgress),
      } : null,
      queueHead: queue?.object ? { objectId: boundedInspectId(queue.object) ?? objectId, rootId: boundedInspectId(this.deps.workflows.getState(currentSession, queue.object).rootId) } : null,
      tasks: state.swarm ? { running, failed, blocked, pendingVerification, unique } : null,
    };
  }

  listProject(project: string, cursor?: string, limit = 20): { items: unknown[]; nextCursor?: string } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new TypeError("project list limit must be between 1 and 100");
    this.assertTrustedProject(project);
    const store = this.projectStore(project);
    return store ? store.list(cursor, limit) : { items: [] };
  }

  prepareProjectRemoval(project: string, session: string, id: string, revision: number): () => void {
    this.assertTrustedProject(project);
    validId(id, "definition id");
    const ledger = this.deps.getLedger?.() ?? this.deps.ledger;
    const runId = this.deps.runId?.(), generation = this.deps.ownerGeneration?.();
    if (!ledger || !runId || generation === undefined || session !== this.deps.currentSession?.() || /^claim:/i.test(id)) throw new Error("project definition scope mismatch");
    const row = ledger.getProjectDefinition(project, id);
    if (!row || row.revision !== revision || JSON.parse(row.value)?.definitionId !== id) throw new Error("stale project definition revision");
    return () => {
      this.assertTrustedProject(project);
      if (session !== this.deps.currentSession?.() || runId !== this.deps.runId?.() || generation !== this.deps.ownerGeneration?.() ||
          ledger !== (this.deps.getLedger?.() ?? this.deps.ledger)) throw new Error("project definition owner changed");
      if (this.inspectorPreparations(session).some(record => record.targetId === id)) throw new Error("project definition referenced by a preparation");
      ledger.removeProjectDefinition(runId, generation, session, project, id, revision);
    };
  }

  saveProjectDefinition(project: string, definitionId: string, revision: number | undefined, basis: WorkflowBasis, proposal: WorkflowProposal): { id: string; revision: number; dispatched: false } {
    this.assertTrustedProject(project);
    const id = validId(definitionId, "definition id"), normalizedBasis = validateWorkflowBasis(basis);
    const normalizedProposal = validateWorkflowProposal(proposal, { isRoleAvailable: this.deps.isRoleAvailable, compositeRegistered: adapter => this.compositeAdapters.has(adapter) });
    const store = this.projectStore(project);
    if (!store) throw new Error("project definition store unavailable");
    const saved = store.put(id, revision, { protocolVersion: 1, project, definitionId: id, basis: normalizedBasis, proposal: normalizedProposal, digest: workflowDigest({ basis: normalizedBasis, proposal: normalizedProposal }), savedAt: this.now() });
    const ledger = this.deps.getLedger?.() ?? this.deps.ledger;
    const committed = store.get(id) as { revision?: number; fileId?: string } | undefined;
    if (committed?.revision !== saved.revision) throw new Error("project definition changed after save; reload the current revision");
    const file = portableProjectDefinition(id, saved.revision, { proposal: normalizedProposal, fileId: committed.fileId });
    const files = file && ledger?.saveWorkflowFiles?.(project, [file]);
    return { id, revision: saved.revision, dispatched: false, ...(files ? { files } : {}) };
  }

  claimProjectDefinition(project: string, definitionId: string, session: string, executionId: string): { claimed: boolean; reason?: string } {
    this.assertTrustedProject(project);
    validId(definitionId, "definition id"); validId(session, "session id"); validId(executionId, "execution id");
    if (this.deps.currentSession?.() !== session) return { claimed: false, reason: "project definition claim session is not the current trusted session" };
    const store = this.projectStore(project);
    if (!store) return { claimed: false, reason: "project definition store unavailable" };
    const result = store.claim(definitionId, session, executionId);
    return result.claimed ? { claimed: true } : { claimed: false, reason: result.reason ?? "definition claim is active or uncertain" };
  }
  releaseProjectDefinition(project: string, definitionId: string, session: string, executionId: string, terminal: "released" | "unknown"): boolean {
    const store = this.projectStore(project);
    if (!store || this.deps.currentSession?.() !== session) return false;
    const id = validId(definitionId, "definition id");
    if (store.settleClaim) return store.settleClaim(id, session, executionId, terminal);
    const current = store.get(`claim:${id}`) as { state?: unknown; session?: unknown; executionId?: unknown; revision?: unknown } | undefined;
    if (!current || current.session !== session || current.executionId !== executionId || current.state !== "active") return false;
    try { store.put(`claim:${id}`, typeof current.revision === "number" ? current.revision : undefined, { state: terminal, session, executionId, updatedAt: this.now() }); return true; }
    catch { return false; }
  }

  currentGoalBinding(session: string): ModelBinding | undefined {
    if (this.deps.currentSession?.() !== session) return undefined;
    const model = this.deps.currentModelBinding?.();
    return model?.provider && model.modelId ? { ...model } : undefined;
  }

  captureRequestBinding(session: string, requestId: string): ModelBinding | undefined {
    validId(session, "session id"); validId(requestId, "request id");
    if (this.deps.currentSession?.() !== session) return undefined;
    const current = this.deps.currentModelBinding?.();
    if (!current?.provider || !current.modelId) return undefined;
    this.requestBindings.set(`${session}:${requestId}`, structuredClone(current));
    this.deps.persistRequestBinding?.(session, requestId, structuredClone(current));
    return structuredClone(current);
  }

  verifyRequestBinding(session: string, requestId: string): { valid: boolean; reason?: string } {
    const expected = this.requestBindings.get(`${session}:${requestId}`) ?? this.deps.readRequestBinding?.(session, requestId);
    const current = this.deps.currentModelBinding?.();
    if (this.deps.currentSession?.() !== session || !expected || !current) return { valid: false, reason: "supervised request binding unavailable" };
    if (expected.provider !== current.provider || expected.modelId !== current.modelId || expected.source !== current.source) return { valid: false, reason: "supervised provider/model binding changed; request was not authorized" };
    return { valid: true };
  }

  requireRequestBinding(session: string, requestId: string): void {
    const result = this.verifyRequestBinding(session, requestId);
    if (!result.valid) throw new Error(result.reason ?? "supervised request binding refused");
  }
  removeRequestBinding(session: string, requestId: string): void { this.requestBindings.delete(`${session}:${requestId}`); }
  /** Read-only menu projection; never validate sources or consume a decision here. */
  inspectorPreparations(session: string): PreparedWorkflow[] {
    const project = this.deps.projectForSession(session);
    if (!project) return [];
    const owner = this.ownerBinding(project);
    return [...this.actionRefs.values()].flatMap(ref => {
      const record = this.prepared.get(ref);
      return record?.sessionId === session && this.owners.get(ref) === owner ? [structuredClone(record)] : [];
    });
  }
  preparedFor(session: string, objectId: string): PreparedWorkflow | undefined {
    const ref = this.actionRefs.get(`${session}:${objectId}`);
    const record = ref ? this.prepared.get(ref) : undefined;
    return record ? structuredClone(record) : undefined;
  }
  getPrepared(ref: string): PreparedWorkflow | undefined {
    const record = this.prepared.get(validId(ref, "preparation reference"));
    return record ? structuredClone(record) : undefined;
  }

  private assertTrustedProject(project: string): void {
    const session = this.deps.currentSession?.();
    const boundProject = session ? this.deps.projectForSession(session) : undefined;
    const context = session ? this.deps.createContext(session) : undefined;
    if (!session || boundProject !== project || !context || !this.deps.isTrustedContext(context, project)) {
      throw new Error("trusted project scope mismatch or current Pi project binding is unavailable for workflow access");
    }
  }

  private projectStore(project: string): WorkflowStore | undefined {
    const provided = this.deps.projectStore?.(project);
    if (provided) return provided;
    const ledger = this.deps.getLedger?.() ?? this.deps.ledger;
    const runId = this.deps.runId?.();
    const generation = this.deps.ownerGeneration;
    if (!ledger || !runId || !generation) return undefined;
    const run = ledger.runInfo(runId);
    if (!run || run.project !== project) return undefined;
    return projectWorkflowStore(ledger, runId, generation, project);
  }

  private verifyEnvelope(record: Pick<PreparedWorkflow, "sessionId" | "objectId" | "ref">, event: TrustedWorkflowEvent, action: TrustedWorkflowEvent["action"]): string[] {
    const missing: string[] = [];
    if (!event || typeof event !== "object" || !event.eventId) missing.push("trusted interactive or RPC user event is required; model/extension source is not authority");
    if (!event) return missing;
    if (event.source !== "interactive" && event.source !== "rpc") missing.push("only an interactive or RPC user event may carry a workflow decision; extension/model source is not authority");
    if (event.sessionId !== record.sessionId || event.objectId !== record.objectId || event.preparedRef !== record.ref || event.action !== action) missing.push("event does not match the current session, prepared object, version, or action");
    if (!Number.isSafeInteger(event.createdAt) || event.createdAt > this.now() || this.now() - event.createdAt >= 5 * 60_000) missing.push("trusted event is expired or has an invalid timestamp");
    const ctx = this.deps.createContext(record.sessionId), project = this.deps.projectForSession(record.sessionId);
    if (!ctx || !project || !this.deps.isTrustedContext(ctx, project)) missing.push("current trusted Pi context unavailable");
    if (this.deps.currentSession && this.deps.currentSession() !== record.sessionId) missing.push("session changed");
    return missing;
  }

  private verifyEvent(record: PreparedWorkflow, event: TrustedWorkflowEvent, action: TrustedWorkflowEvent["action"]): string[] {
    const missing = this.verifyEnvelope(record, event, action);
    if (record.digest !== workflowDigest({ sessionId: record.sessionId, rootId: record.rootId, objectId: record.objectId, targetId: record.targetId, basis: record.basis, proposal: record.proposal, ...(record.definitionSource && { definitionSource: record.definitionSource }) })) missing.push("prepared workflow digest changed");
    if (record.basis.kind === "session" && record.basis.sessionId !== record.sessionId) missing.push("session basis is not bound to this session");
    if (record.basis.kind === "plan" && record.basis.objectId !== record.objectId) missing.push("Plan basis refers to another object");
    return missing;
  }

  private commitInMemoryOrLedger(existing: WorkflowState | undefined, _original: WorkflowState | undefined, next: WorkflowState, decision: Decision): WorkflowState {
    if (!existing) {
      const shell: WorkflowState = { session: next.session, object: next.object, generation: 0, revision: 0, mode: "solo", paused: false, stopped: false, consumed: [] };
      this.deps.workflows.bind(shell);
    }
    const current = this.deps.workflows.getState(next.session, next.object);
    const trusted = { ...decision, generation: current.generation, digest: this.deps.workflows.decisionDigest(next.session, next.object), shownVersion: this.deps.workflows.version(next.session, next.object) };
    this.deps.workflows.decide(trusted);
    const afterDecision = this.deps.workflows.getState(next.session, next.object);
    next.generation = afterDecision.generation;
    next.consumed = [...afterDecision.consumed];
    next.executionAuthorization = {
      decisionId: trusted.id, digest: workflowDigest({ ...next, executionAuthorization: undefined }),
      version: `workflow-v1:${workflowDigest({ ...next, executionAuthorization: undefined })}`,
      session: next.session, scope: trusted.scope, authorizedAt: this.now(),
    };
    return this.deps.workflows.replace(next, afterDecision.generation) as WorkflowState;
  }

  private toSwarm(record: PreparedWorkflow): WorkflowState["swarm"] {
    const proposal = record.proposal;
    return {
      version: 1, runId: record.rootId, owner: record.sessionId, objective: proposal.objective, revision: 1,
      seats: proposal.mode === "solo" ? 1 : proposal.seats, state: "active",
      tasks: proposal.tasks.map(task => ({ ...structuredClone(task), state: "ready", attempts: [] })), ownedChildren: [],
    };
  }
}

export function basisSummary(basis: WorkflowBasis): string { return basisLabel(basis); }
