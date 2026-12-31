import { createHash, randomUUID } from "node:crypto";
import { decode, need, shape, text, type Step } from "./data.js";
import { parseProgram, type Preview } from "./program.js";
import type { WorkflowBasis, WorkflowProposal } from "../launch-control.js";
import type { CompositeAdapter } from "../composite-admission.js";
import type { SourceDraft } from "./typed-adapter.js";
import type { WorkflowLaunchServiceContract } from "../workflow-launch-types.js";
import type { WorkflowState } from "../workflow-types.js";

export const digestText = (raw: string) => createHash("sha256").update(raw).digest("hex");
export type CandidateRef = { agentId: string; version: number; digest: string };
export type DynamicInput = { plans?: WorkflowProposal["plans"]; objectId: string; targetId: string; objective: string;
  source: { kind: "session" | "file" | "openspec" | "plan"; path?: string; changeId?: string };
  program?: string; revision?: string; candidate?: CandidateRef; bindings: string };
export type DynamicScope = { plans?: WorkflowProposal["plans"]; session: string; objectId: string; targetId: string; basis: WorkflowBasis;
  preview: Preview; programDigest: string; bindingsDigest: string; objective: string; sourceDraft?: SourceDraft };
export type DynamicProgress = { reason?: string; expanded: number; accepted: number; reused?: number; artifacts: number; stage?: string;
  waiting?: "answer" | "fill" | "verification" | "approval" | "capacity" | "resource" };
export type DynamicHost = {
  isWorker(): boolean;
  revise?(session: string, predecessor: string, program: string, bindings: string, review?: string, sourceDraft?: SourceDraft): unknown;
  reference?(session: string, agentId: string): CandidateRef;
  rebind?(session: string, revision: string, bindings: string): Preview;
  candidate(session: string, ref: CandidateRef): string;
  adapter?(scope: DynamicScope, proposal: WorkflowProposal): CompositeAdapter;
  trackAdapter?(remove: () => void): void;
  progress?(session: string, runId: string): DynamicProgress | undefined;
  resize?(session: string, root: string, pool: string, parallel: number): unknown;
  fill?(session: string, root: string, request: string, raw: string): void;
  answer?(session: string, root: string, request: string, raw: string): void;
  details?(session: string, root: string): { status: string; questions: { id: string; prompt: string; answer?: unknown }[]; fills?: unknown[]; remaining?: unknown; revision?: string };
  history?(session: string, runId: string): unknown;
  /** Stable event id only while the main agent's action is required. */
  goalEvent?(session: string, root: string): string | undefined;
};

// A revision inherits the source and objective from the trusted predecessor, never the draft.
export function reviseDynamic(host: DynamicHost | undefined, session: string, predecessor: string, raw: string, review?: string, sourceDraft?: SourceDraft) {
  need(host?.revise && !host.isWorker() && session, "main session revision unavailable");
  text(predecessor, "predecessor");
  if (review !== undefined) need(/^[a-f0-9]{64}$/.test(review), "revision.review");
  const input = decode<{ program?: string; candidate?: CandidateRef; bindings: string }>(raw, "revision");
  shape(input, "revision", ["bindings"], ["program", "candidate"]);
  const parsed = readCandidate(JSON.stringify({ ...input, source: { kind: "session" }, objective: "revision", objectId: predecessor, targetId: predecessor }), session, host);
  return host.revise(session, predecessor, JSON.stringify(parsed.preview.program), input.bindings, review, sourceDraft);
}

export function readCandidate(raw: string, session: string, host?: DynamicHost) {
  need(!host?.isWorker(), "main session");
  const input = decode<DynamicInput>(raw, "draft");
  shape(input, "draft", ["objectId", "targetId", "objective", "source", "bindings"], ["program", "candidate", "revision", "plans"]);
  need(typeof input.bindings === "string" && input.bindings.trim(), "draft.bindings", "expected JSON string; serialize bindings separately before serializing draft");
  for (const key of ["objectId", "targetId", "objective"] as const) text(input[key], `draft.${key}`);
  const source = input.source;
  need(["file", "openspec", "plan", "session"].includes(source?.kind), "draft.source.kind",
    'missing or unsupported source; use {"kind":"session"} for chat, plan, file + path or openspec + changeId');
  shape(source, "draft.source", ["kind"], source.kind === "file" ? ["path"] : source.kind === "openspec" ? ["changeId"] : []);
  if (source.kind === "file") text(source.path, "draft.source.path");
  if (source.kind === "openspec") text(source.changeId, "draft.source.changeId");
  need(["program", "candidate", "revision"].filter(k => Object.hasOwn(input, k)).length === 1, "draft.program", "provide exactly one of program (JSON string), revision or candidate");
  if (Object.hasOwn(input, "revision")) {
    text(input.revision, "draft.revision");
    need(host?.rebind, "draft.revision");
    const preview = host.rebind(session, input.revision, input.bindings);
    return { input, preview, programDigest: digestText(JSON.stringify(preview.program)), bindingsDigest: digestText(input.bindings) };
  }
  let program = input.program;
  if (Object.hasOwn(input, "candidate")) {
    const ref = input.candidate!;
    shape(ref, "candidate", ["agentId", "version", "digest"]);
    text(ref.agentId, "candidate.agentId");
    need(Number.isSafeInteger(ref.version) && ref.version > 0 && host, "candidate.version");
    program = host.candidate(session, ref);
    need(digestText(program) === ref.digest, "candidate.digest");
  }
  need(typeof program === "string" && program.trim(), "draft.program", "expected JSON string; serialize program separately before serializing draft");
  return { input, preview: parseProgram(program, input.bindings), programDigest: digestText(program), bindingsDigest: digestText(input.bindings) };
}

// Keep historical program decoding separate from new execution eligibility.
function preparationWarnings({ program, bindings }: Preview) {
  const warnings = new Set<string>();
  const modules = new Set(Object.values(bindings.modules).flat());
  type Scope = { fixed: Set<string>; possible: Set<string> };
  const copy = (s: Scope): Scope => ({ fixed: new Set(s.fixed), possible: new Set(s.possible) });
  function group(scope: Scope, name: string, conditional = false) {
    for (const [id, task] of Object.entries(bindings.groups[name].tasks)) {
      need(task.acceptance.every(value => value === "receipt"), `$bindings.groups.${name}.tasks.${id}.acceptance`,
        'free text cannot be evaluated; ["receipt"] verifies typed completion only. Preserve requirements in description and independent evidence in checks; do not weaken acceptance.');
      for (const path of task.resources) (conditional ? scope.possible : scope.fixed).add(path);
      if (task.moduleArg) for (const path of modules) scope.possible.add(path);
    }
  }
  function check(scope: Scope, ref: string, site: string) {
    for (const key of bindings.checks[ref].artifacts) {
      const path = bindings.artifacts[key];
      if (scope.fixed.has(path)) continue;
      need(scope.possible.has(path), `$bindings.checks.${ref}.artifacts`,
        `no exact producer for ${key} (${path}) before ${site}; produce the exact file first, not an existing input or parent directory`);
      warnings.add(`Artifact ${key} (${path}): production unknown until runtime selection and producer receipt before ${site}`);
    }
  }
  // A sequential check cannot borrow a later receipt. Within concurrent
  // branches only rule out impossible producers, not scheduler-dependent ones.
  function visit(steps: Step[], scope: Scope, collectOnly = false) {
    for (const step of steps) switch (step.op) {
      case "stage": group(scope, step.group, collectOnly); break;
      case "consume":
        if (step.group) group(scope, step.group, true);
        if (step.routes) for (const name of [...Object.values(step.routes.cases), step.routes.default]) group(scope, name, true);
        break;
      case "hole":
        for (const name of step.groups) group(scope, name, true);
        if (!collectOnly) for (const ref of step.checks) check(scope, ref, step.id);
        break;
      case "check": if (!collectOnly) check(scope, step.ref, step.id); break;
      case "repeat": visit(step.body, scope, collectOnly); break;
      case "parallel": case "map": case "if": {
        const branches = step.op === "parallel" ? Object.values(step.branches) : step.op === "map" ? [step.body] : [step.then, step.else];
        const prior = copy(scope);
        const outputs = branches.map(branch => {
          const local: Scope = { fixed: new Set(), possible: new Set() };
          visit(branch, local, true);
          for (const path of local.possible) scope.possible.add(path);
          return local.possible;
        });
        if (!collectOnly) for (const [index, branch] of branches.entries()) {
          const local = copy(step.op === "map" && step.parallel > 1 && step.max > 1 ? scope : prior);
          if (step.op === "parallel") {
            for (const [other, paths] of outputs.entries()) {
              if (other !== index) for (const path of paths) local.possible.add(path);
            }
          }
          visit(branch, local);
        }
        break;
      }
    }
  }
  const scope: Scope = { fixed: new Set(), possible: new Set() };
  visit(program.body, scope);
  for (const ref of program.final) check(scope, ref, "program.final");
  return [...warnings];
}

/** Only the trusted interpreter can provide ready stages. Never fall back to direct execution. */
export function prepareDynamic(service: WorkflowLaunchServiceContract, scope: DynamicScope, host?: DynamicHost) {
  const { session, objectId, targetId, basis, preview, programDigest, bindingsDigest, objective } = scope;
  const warnings = preparationWarnings(preview);
  const { limits } = preview.program;
  const tasks: WorkflowProposal["tasks"] = [];
  for (const [group, definition] of Object.entries(preview.bindings.groups)) {
    const key = (name: string) => `g.${group}.${name}`;
    for (const [name, task] of Object.entries(definition.tasks)) tasks.push({
      id: key(name), agent: task.role, description: task.description, acceptance: task.acceptance,
      dependencies: task.dependencies.map(key), claims: task.resources.map(path => ({ path, mode: "exclusive" })),
      ...(task.wave ? { wave: task.wave } : {}),
    });
  }
  const adapterId = `dynamic.${digestText(JSON.stringify([session, objectId, targetId, basis, programDigest, bindingsDigest, objective]))}.${randomUUID()}`;
  const proposal: WorkflowProposal = { kind: "composite", adapterId, ...(scope.plans !== undefined && { plans: scope.plans }), mode: "swarm", supervision: "none", tasks,
    objective: JSON.stringify({ objective, programDigest, bindingsDigest, bounds: preview.bounds, limits,
      channels: preview.program.channels, body: preview.program.body, final: preview.program.final, checks: preview.bindings.checks, artifacts: preview.bindings.artifacts }),
    seats: limits.parallel, maxTurns: limits.attempts, maxMinutes: limits.seconds / 60 };
  const adapter = host?.adapter?.(scope, structuredClone(proposal));
  if (adapter && !adapter.initialTaskIds) throw new Error("Explicit Dynamic ready stages required");
  if (adapter?.interpreter) proposal.objective = JSON.stringify({ ...JSON.parse(proposal.objective),
    bindings: preview.bindings, frozen: adapter.interpreter.manifest });
  const remove = service.registerCompositeAdapter(adapterId, adapter);
  try {
    const result = service.prepare({ session, objectId, targetId, basis, proposal });
    if (result.status !== "prepared" || !adapter) remove();
    else host?.trackAdapter?.(remove);
    result.warnings.push(...warnings);
    if (!adapter) result.warnings.push("Dynamic execution adapter unavailable; preview only");
    return { ...result, preview, programDigest, bindingsDigest };
  } catch (error) { remove(); throw error; }
}

export function dynamicRoots(states: readonly WorkflowState[], session: string) {
  const roots = new Map<string, WorkflowState>();
  for (const state of states) {
    const record = state.composite?.record;
    if (!record || state.session !== session || record.sessionId !== session || state.object !== record.objectId ||
        state.rootId !== record.rootId || !record.proposal.adapterId?.startsWith("dynamic.")) continue;
    const prior = roots.get(record.rootId);
    if (!prior || prior.generation < state.generation) roots.set(record.rootId, state);
  }
  return roots;
}
export function inspectDynamic(service: WorkflowLaunchServiceContract, session: string, states: readonly WorkflowState[], host?: DynamicHost) {
  return [...dynamicRoots(states, session)].map(([runId, state]) => {
    const view = service.inspect(session, state.object);
    need(view.sessionId === session && view.rootId === runId, "inspect.rootId");
    try {
      const dynamic = host?.progress?.(session, runId) ?? null;
      const details = host?.details?.(session, runId);
      const nextAction = state.paused || state.stopped ? view.nextAction :
        dynamic?.waiting === "answer" ? `/dynamic answer ${runId} <requestId> <JSON>` :
        dynamic?.waiting === "fill" ? `/dynamic fill ${runId} <requestId> <JSON>` :
        dynamic?.waiting === "verification" ? `/dynamic history ${runId}` : view.nextAction;
      const plans = state.composite?.record.proposal.plans;
      const sourceChanges: Array<{ reason: string; nodes: string[]; inputs: string[]; checks: string[] }> = [];
      if (state.composite && service.checkSourceForResume && (plans || "sourceReceipt" in state)) {
        try { service.checkSourceForResume(state); }
        catch (error) {
          const objective = JSON.parse(state.composite.record.proposal.objective);
          sourceChanges.push({ reason: error instanceof Error ? error.message : "Source unavailable",
            nodes: objective.body.map((node: Step) => node.id), inputs: Object.keys(objective.bindings?.inputs ?? {}),
            checks: Object.keys(objective.checks ?? {}) });
        }
      }
      return { ...view, runId, dynamic, ...details, ...(plans && { plans }), ...(sourceChanges.length && { sourceChanges }), nextAction };
    } catch {
      return { ...view, runId, dynamic: null, status: "blocked", reason: "verify original checkpoint",
        questions: [], nextAction: `/dynamic history ${runId}` };
    }
  }).sort((a, b) => Number(Boolean(b.goal)) - Number(Boolean(a.goal)));
}
