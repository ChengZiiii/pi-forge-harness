import { createHash, randomUUID } from "node:crypto";
import { normalizeSwarmPath, swarmClaimsConflict, type SwarmTask } from "./swarm-scheduler.js";

export type WorkflowBasis =
  | { kind: "plan"; objectId: string; revision: number; digest: string }
  | { kind: "openspec"; project: string; changeId: string; revision: string; digest: string; approvalRef?: string }
  | { kind: "file"; project: string; path: string; digest: string; approvalRef?: string }
  | { kind: "session"; sessionId: string; messageId: string; summaryDigest: string };

export type PlanMapping = Extract<WorkflowBasis, { kind: "plan" }> & {
  links: Array<{ task: string; entry: number }>;
};
export type WorkflowProposal = {
  plans?: PlanMapping[];
  adaptive?: boolean;
  tentative?: string[];
  kind: "direct" | "composite";
  mode: "solo" | "crew" | "swarm";
  objective: string;
  tasks: Array<{
    id: string;
    description: string;
    dependencies: string[];
    claims: Array<{ path: string; mode: "read" | "write" | "exclusive" }>;
    acceptance: string[];
    agent: string;
    isolation?: "worktree";
    checks?: Array<{ kind: "contains"; file: string; text: string }>;
    wave?: number;
  }>;
  seats: number;
  maxTurns?: number;
  maxMinutes?: number;
  supervision: "none" | "goal";
  /** Composite execution is unavailable unless an explicitly registered adapter accepts it. */
  adapterId?: string;
};

export type DefinitionSource = { project: string; definitionId: string; fileId: string; revision: number; digest: string; bindingDigest: string };
export type PreparedWorkflow = {
  definitionSource?: DefinitionSource;
  ref: string;
  sessionId: string;
  rootId: string;
  objectId: string;
  targetId: string;
  basis: WorkflowBasis;
  proposal: WorkflowProposal;
  digest: string;
  createdAt: number;
  version: 1;
};

export type PreparationResult =
  | { status: "prepared"; prepared: PreparedWorkflow; warnings: string[] }
  | { status: "blocked"; missing: string[]; warnings: string[] };

export type TrustedWorkflowEvent = {
  eventId: string;
  sessionId: string;
  source: "interactive" | "rpc";
  objectId: string;
  preparedRef: string;
  confirmPlanScope?: boolean;
  action: "start" | "defer" | "attach_goal" | "resume_goal" | "pause_supervision" | "resume_supervision" | "pause_dispatch" | "resume_dispatch" | "cancel" | "inspect";
  createdAt: number;
};

export type WorkflowControlAction = Exclude<TrustedWorkflowEvent["action"], "start" | "defer" | "inspect">;

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const DIGEST_RE = /^[a-f0-9]{64}$/i;

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function workflowDigest(value: unknown): string {
  return createHash("sha256").update(stable(value)).digest("hex");
}

export function validateWorkflowBasis(input: unknown): WorkflowBasis {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("workflow basis must be an object");
  const value = input as Record<string, unknown>;
  if (value.kind === "plan") {
    if (typeof value.objectId !== "string" || !ID_RE.test(value.objectId) || !Number.isSafeInteger(value.revision) || (value.revision as number) < 0 || typeof value.digest !== "string" || !DIGEST_RE.test(value.digest)) throw new TypeError("invalid Plan basis binding");
    return { kind: "plan", objectId: value.objectId, revision: value.revision as number, digest: value.digest.toLowerCase() };
  }
  if (value.kind === "openspec") {
    if (typeof value.project !== "string" || !value.project.trim() || typeof value.changeId !== "string" || !ID_RE.test(value.changeId) || typeof value.revision !== "string" || !value.revision.trim() || typeof value.digest !== "string" || !DIGEST_RE.test(value.digest)) throw new TypeError("invalid OpenSpec basis binding");
    if (value.approvalRef !== undefined && (typeof value.approvalRef !== "string" || !value.approvalRef.trim())) throw new TypeError("invalid OpenSpec approval reference");
    return { kind: "openspec", project: value.project, changeId: value.changeId, revision: value.revision, digest: value.digest.toLowerCase(), ...(typeof value.approvalRef === "string" ? { approvalRef: value.approvalRef } : {}) };
  }
  if (value.kind === "file") {
    if (typeof value.project !== "string" || !value.project.trim() || typeof value.path !== "string" || !value.path.trim() || typeof value.digest !== "string" || !DIGEST_RE.test(value.digest) || (value.approvalRef !== undefined && (typeof value.approvalRef !== "string" || !value.approvalRef.trim()))) throw new TypeError("invalid file basis binding");
    return { kind: "file", project: value.project, path: value.path, digest: value.digest.toLowerCase(), ...(typeof value.approvalRef === "string" ? { approvalRef: value.approvalRef } : {}) };
  }
  if (value.kind === "session") {
    if (typeof value.sessionId !== "string" || !value.sessionId.trim() || typeof value.messageId !== "string" || !value.messageId.trim() || typeof value.summaryDigest !== "string" || !DIGEST_RE.test(value.summaryDigest)) throw new TypeError("invalid session basis binding");
    return { kind: "session", sessionId: value.sessionId, messageId: value.messageId, summaryDigest: value.summaryDigest.toLowerCase() };
  }
  throw new TypeError("unknown workflow basis kind");
}

export function validateWorkflowTaskGraph(mode: "solo" | "crew" | "swarm", tasks: readonly { id: string; dependencies: readonly string[]; wave?: number }[]): void {
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (byId.size !== tasks.length) throw new TypeError("duplicate workflow task id");
  for (const task of tasks) {
    if (new Set(task.dependencies).size !== task.dependencies.length || task.dependencies.some(id => !byId.has(id) || id === task.id)) throw new TypeError(`Invalid dependency for task ${task.id}: ${task.dependencies.join(", ")}`);
    if (mode === "crew" && task.dependencies.some(id => (byId.get(id)?.wave ?? 0) > (task.wave ?? 0))) throw new TypeError(`Invalid dependency for Crew wave order: ${task.id}`);
  }
  if (mode === "crew") {
    const waves = [...new Set(tasks.map(task => task.wave).filter((wave): wave is number => Number.isSafeInteger(wave)))].sort((a, b) => a - b);
    if (!waves.length || waves[0] !== 1 || waves.some((wave, index) => index > 0 && wave !== waves[index - 1]! + 1)) throw new TypeError("Crew waves must start at 1 and be contiguous");
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string) => {
    if (visiting.has(id)) throw new TypeError(`Cyclic dependencies (cyclic task graph): ${[...visiting, id].join(" -> ")}`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id)!.dependencies) visit(dependency);
    visiting.delete(id); visited.add(id);
  };
  for (const task of tasks) visit(task.id);
}

export function validateWorkflowProposal(input: unknown, options: { isRoleAvailable?: (role: string) => boolean; compositeRegistered?: (adapterId: string) => boolean } = {}): WorkflowProposal {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("workflow proposal must be an object");
  const value = input as Record<string, unknown>;
  if (value.kind !== "direct" && value.kind !== "composite") throw new TypeError("proposal kind must be direct or composite");
  if (value.mode !== "solo" && value.mode !== "crew" && value.mode !== "swarm") throw new TypeError("unsupported workflow execution mode");
  if (typeof value.objective !== "string" || !value.objective.trim() || !Array.isArray(value.tasks) || (value.tasks.length < 1 && !(value.kind === "composite" && typeof value.adapterId === "string" && value.adapterId.startsWith("dynamic.") && options.compositeRegistered?.(value.adapterId))) || value.tasks.length > 128) throw new TypeError("proposal requires an objective and 1-128 tasks");
  const seats = value.seats === undefined ? 4 : value.seats;
  if (!Number.isSafeInteger(seats) || (seats as number) < 1 || (seats as number) > 256) throw new TypeError("proposal seats must be an integer from 1 to 256");
  if (value.supervision !== "none" && value.supervision !== "goal") throw new TypeError("proposal supervision must be explicit");
  if (value.maxTurns !== undefined && (!Number.isSafeInteger(value.maxTurns) || (value.maxTurns as number) < 1 || (value.maxTurns as number) > 10_000)) throw new TypeError("invalid supervision turn budget");
  if (value.maxMinutes !== undefined && (!Number.isFinite(value.maxMinutes) || (value.maxMinutes as number) <= 0 || (value.maxMinutes as number) > 525_600)) throw new TypeError("invalid supervision time budget");
  const adapterId = value.adapterId;
  if (value.kind === "composite" && (typeof adapterId !== "string" || !ID_RE.test(adapterId) || options.compositeRegistered?.(adapterId) !== true)) throw new Error("unregistered composite workflow adapter; preparation is allowed but execution is blocked");
  const ids = new Set<string>();
  const tasks = (value.tasks as unknown[]).map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new TypeError(`invalid task at index ${index}`);
    const task = entry as Record<string, unknown>;
    if (typeof task.id !== "string" || !ID_RE.test(task.id) || ids.has(task.id) || typeof task.description !== "string" || !task.description.trim() || !Array.isArray(task.dependencies) || task.dependencies.some(id => typeof id !== "string") || !Array.isArray(task.acceptance) || task.acceptance.length < 1 || task.acceptance.some(item => typeof item !== "string" || !item.trim())) throw new TypeError(`invalid task ${index + 1}`);
    if (value.mode === "crew" && (!Number.isSafeInteger(task.wave) || (task.wave as number) < 1)) throw new TypeError(`Crew task ${task.id} requires a positive wave`);
    if (task.wave !== undefined && (!Number.isSafeInteger(task.wave) || (task.wave as number) < 1)) throw new TypeError(`invalid wave for ${task.id}`);
    if (typeof task.agent !== "string" || !task.agent.trim() || (options.isRoleAvailable && !options.isRoleAvailable(task.agent))) throw new Error(`unavailable role for task ${task.id}`);
    if (task.isolation !== undefined && task.isolation !== "worktree") throw new TypeError(`unsupported isolation for ${task.id}`);
    const claims = task.claims === undefined ? [] : task.claims;
    if (!Array.isArray(claims)) throw new TypeError(`invalid claims for ${task.id}`);
    const normalizedClaims = claims.map((claim: any) => {
      if (!claim || typeof claim !== "object" || !["read", "write", "exclusive"].includes(claim.mode)) throw new TypeError(`invalid claim for ${task.id}`);
      return { path: normalizeSwarmPath(claim.path), mode: claim.mode as "read" | "write" | "exclusive" };
    });
    const checks = task.checks;
    if (checks !== undefined && (!Array.isArray(checks) || checks.length !== task.acceptance.length || checks.some((check: any) => !check || check.kind !== "contains" || typeof check.file !== "string" || typeof check.text !== "string" || !check.text.trim()))) throw new TypeError(`checks must match every acceptance criterion for ${task.id}`);
    ids.add(task.id);
    return {
      id: task.id, description: task.description, dependencies: [...task.dependencies] as string[], claims: normalizedClaims,
      acceptance: [...task.acceptance] as string[], agent: task.agent,
      ...(task.isolation ? { isolation: "worktree" as const } : {}),
      ...(checks ? { checks: structuredClone(checks) as SwarmTask["checks"] } : {}),
      ...(task.wave !== undefined ? { wave: task.wave as number } : {}),
    };
  });
  validateWorkflowTaskGraph(value.mode, tasks);
  if (value.adaptive !== undefined && typeof value.adaptive !== "boolean") throw Error("Invalid adaptive scope");
  if (value.tentative !== undefined && (!Array.isArray(value.tentative) || value.tentative.some(v => typeof v !== "string" || !v.trim()))) throw Error("Invalid tentative work");
  const dynamic = value.kind === "composite" && typeof adapterId === "string" && adapterId.startsWith("dynamic.");
  if ((value.adaptive || (value.plans !== undefined && !dynamic) || value.tentative !== undefined) && (value.kind !== "direct" || value.mode === "solo")) throw Error("Managed direct execution required");
  const plans: PlanMapping[] = [];
  if (value.plans !== undefined) {
    if (!Array.isArray(value.plans) || !value.plans.length) throw Error("Plan mappings required");
    const destinations = dynamic ? new Set<string>(JSON.parse(value.objective).body
      .filter((step: { op: string }) => step.op === "stage").map((step: { id: string }) => step.id)) : ids;
    for (const raw of value.plans) {
      const basis = validateWorkflowBasis(raw);
      if (basis.kind !== "plan" || plans.some(p => p.objectId === basis.objectId) || !Array.isArray(raw.links) || !raw.links.length) throw Error("Invalid or duplicate Plan mapping");
      const links: PlanMapping["links"] = [];
      for (const { task, entry } of raw.links) {
        if (!destinations.has(task) || !Number.isSafeInteger(entry) || entry < 1 || links.some(l => l.task === task && l.entry === entry)) throw Error(`Invalid or duplicate task mapping: ${basis.objectId}`);
        links.push({ task, entry });
      }
      plans.push({ ...basis, links });
    }
  }
  for (const task of tasks) if (task.checks && task.checks.length !== task.acceptance.length) {
    throw new TypeError(`frozen checks must cover every acceptance criterion for ${task.id}`);
  }
  return {
    kind: value.kind, mode: value.mode, objective: value.objective, tasks,
    ...(plans.length && { plans }), ...(value.adaptive && { adaptive: true }),
    ...(Array.isArray(value.tentative) && { tentative: [...value.tentative] }),
    seats: seats as number, supervision: value.supervision,
    ...(typeof value.maxTurns === "number" ? { maxTurns: value.maxTurns } : {}),
    ...(typeof value.maxMinutes === "number" ? { maxMinutes: value.maxMinutes } : {}),
    ...(typeof adapterId === "string" ? { adapterId } : {}),
  };
}

export function workflowProposalWarnings(proposal: WorkflowProposal): string[] {
  const warnings: string[] = [];
  const groups = proposal.mode === "crew"
    ? [...new Set(proposal.tasks.map(task => task.wave).filter((wave): wave is number => Number.isSafeInteger(wave)))].map(wave => ({ label: `Crew wave ${wave}`, tasks: proposal.tasks.filter(task => task.wave === wave) }))
    : proposal.mode === "swarm" ? [{ label: "Swarm", tasks: proposal.tasks }] : [];
  for (const group of groups) {
    for (let left = 0; left < group.tasks.length; left++) for (let right = left + 1; right < group.tasks.length; right++) {
      if (group.tasks[left]!.claims.some(a => group.tasks[right]!.claims.some(b => swarmClaimsConflict(a, b)))) {
        warnings.push(`${group.label} tasks ${group.tasks[left]!.id} and ${group.tasks[right]!.id} have overlapping write claims; runtime admission will serialize or block the conflicting task`);
      }
    }
  }
  return warnings;
}

export function createPreparedWorkflow(input: Omit<PreparedWorkflow, "ref" | "digest" | "createdAt" | "version">, now = Date.now()): PreparedWorkflow {
  return { ...structuredClone(input), ref: randomUUID(), digest: workflowDigest({ ...input }), createdAt: now, version: 1 };
}

export function basisLabel(basis: WorkflowBasis): string {
  switch (basis.kind) {
    case "plan": return `Plan ${basis.objectId} r${basis.revision}`;
    case "openspec": return `OpenSpec ${basis.changeId} @ ${basis.revision}`;
    case "file": return `File ${basis.path}`;
    case "session": return `Session message ${basis.messageId}`;
  }
}
