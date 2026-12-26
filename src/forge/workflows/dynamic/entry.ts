import { createHash, randomUUID } from "node:crypto";
import { decode, need, shape, text } from "./data.js";
import { parseProgram, type Preview } from "./program.js";
import type { WorkflowBasis, WorkflowProposal } from "../launch-control.js";
import type { CompositeAdapter } from "../composite-admission.js";
import type { SourceDraft } from "./typed-adapter.js";
import type { WorkflowLaunchServiceContract } from "../workflow-launch-types.js";
import type { WorkflowState } from "../workflow-types.js";

export const digestText = (raw: string) => createHash("sha256").update(raw).digest("hex");
export type CandidateRef = { agentId: string; version: number; digest: string };
export type DynamicInput = { objectId: string; targetId: string; objective: string;
  source: { kind: "session" | "file" | "openspec" | "plan"; path?: string; changeId?: string };
  program?: string; revision?: string; candidate?: CandidateRef; bindings: string };
export type DynamicScope = { session: string; objectId: string; targetId: string; basis: WorkflowBasis;
  preview: Preview; programDigest: string; bindingsDigest: string; objective: string; sourceDraft?: SourceDraft };
export type DynamicProgress = { expanded: number; accepted: number; reused?: number; artifacts: number; stage?: string;
  waiting?: "answer" | "fill" | "verification" | "approval" | "capacity" | "resource" };
export type DynamicHost = {
  isWorker(): boolean;
  revise?(session: string, predecessor: string, program: string, bindings: string, review?: string, sourceDraft?: SourceDraft): unknown;
  reference?(session: string, agentId: string): CandidateRef;
  rebind?(session: string, revision: string, bindings: string): Preview;
  candidate(session: string, ref: CandidateRef): string;
  adapter?(scope: DynamicScope, proposal: WorkflowProposal): CompositeAdapter;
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
  shape(input, "draft", ["objectId", "targetId", "objective", "source", "bindings"], ["program", "candidate", "revision"]);
  for (const key of ["objectId", "targetId", "objective", "bindings"] as const) text(input[key], `draft.${key}`);
  const source = input.source;
  shape(source, "source", ["kind"], source?.kind === "file" ? ["path"] : source?.kind === "openspec" ? ["changeId"] : []);
  need(["file", "openspec", "plan", "session"].includes(source.kind), "source.kind");
  if (source.kind === "file") text(source.path, "source.path");
  if (source.kind === "openspec") text(source.changeId, "source.changeId");
  need(["program", "candidate", "revision"].filter(k => Object.hasOwn(input, k)).length === 1, "draft.program");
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
  text(program, "draft.program");
  return { input, preview: parseProgram(program, input.bindings), programDigest: digestText(program), bindingsDigest: digestText(input.bindings) };
}

/** Only the trusted interpreter can provide ready stages. Never fall back to direct execution. */
export function prepareDynamic(service: WorkflowLaunchServiceContract, scope: DynamicScope, host?: DynamicHost) {
  const { session, objectId, targetId, basis, preview, programDigest, bindingsDigest, objective } = scope;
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
  const proposal: WorkflowProposal = { kind: "composite", adapterId, mode: "swarm", supervision: "none", tasks,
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
      return { ...view, runId, dynamic, ...details, nextAction };
    } catch {
      return { ...view, runId, dynamic: null, status: "blocked", reason: "verify original checkpoint",
        questions: [], nextAction: `/dynamic history ${runId}` };
    }
  }).sort((a, b) => Number(Boolean(b.goal)) - Number(Boolean(a.goal)));
}
