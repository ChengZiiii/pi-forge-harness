import { isDeepStrictEqual } from "node:util";
import { workflowDigest } from "../launch-control.js";
import { freeze, need } from "./data.js";
import { parseProgram, type Bounds, type Preview } from "./program.js";

// Trusted scheduler projections, not fields accepted from a revision author.
export type EvidenceKey = {
  instance: string; task: string; input: string; permission: string; artifacts: string;
  checks: string; dependencies: string[];
};
export type PastResult = EvidenceKey & { status: "accepted" | "failed" | "unknown" | "active" | "cancelled"; receipt: string };
export type RevisionContext = {
  predecessor: string; original: Preview; results: PastResult[];
  spent: Bounds & { milliseconds: number };
  project: (candidate: Preview) => EvidenceKey[];
  revalidate: (past: PastResult) => boolean;
  // Recompute worst-case cost on the remaining graph, not a subtraction of receipt count.
  residual: (candidate: Preview, reused: ReadonlyMap<string, string>) => Bounds;
  // Verify expanded task mapping, original decision, role bindings and immutable constraints.
  withinBasis: (candidate: Preview) => boolean;
};
export function previewRevision(ctx: RevisionContext, raw: string, bindings: string) {
  const candidate = parseProgram(raw, bindings);
  const { original, spent } = ctx;
  const limits = original.program.limits;
  const before = workflowDigest(original), after = workflowDigest(candidate);
  need(before !== after, "revision", "unchanged");
  const changed = (Object.keys(original.bindings) as (keyof Preview["bindings"])[])
    .filter(k => !isDeepStrictEqual(original.bindings[k], candidate.bindings[k]));
  const differences = [...changed, ...(["limits", "body", "final"] as const).filter(k => !isDeepStrictEqual(original.program[k], candidate.program[k]))];
  const changedKeys = (a: Record<string, unknown>, b: Record<string, unknown>) =>
    [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(k => !isDeepStrictEqual(a[k], b[k]));
  const nodes = (p: Preview) => Object.fromEntries(p.program.body.map((step, index) => [step.id, [index, step]]));
  const affected = { inputs: changedKeys(original.bindings.inputs, candidate.bindings.inputs),
    nodes: changedKeys(nodes(original), nodes(candidate)), groups: changedKeys(original.bindings.groups, candidate.bindings.groups),
    checks: changedKeys(original.bindings.checks, candidate.bindings.checks),
    ...(differences.includes("final") && { final: { before: original.program.final, after: candidate.program.final } }) };
  const review = { before, after, differences, affected, predecessor: ctx.predecessor };
  const unsupported = [...original.program.body, ...candidate.program.body].find(node => node.op !== "stage");
  if (differences.includes("limits") || differences.includes("final") || changed.some(k => k !== "groups") || !ctx.withinBasis(candidate)) {
    const reason = unsupported ? `unsupported ${unsupported.op} at ${unsupported.id}: handoff requires a linear stage sequence` :
      `changed ${differences.join(", ")}: only the failed stage result output type may change, with valid authority and receipts`;
    const mapping = changed.includes("modules") ? { modules: { before: original.bindings.modules, after: candidate.bindings.modules } } : {};
    return freeze({ ...review, ...mapping, status: "review" as const, reason });
  }
  need(!ctx.results.some(r => ["active", "unknown", "cancelled"].includes(r.status)), "revision", "reconcile predecessor first");
  const old = new Map(ctx.results.map(r => [r.instance, r]));
  need(old.size === ctx.results.length, "revision.results");
  const reused = new Map<string, string>(), invalidated: string[] = [];
  const seen = new Set<string>();
  // Topological order: a changed predecessor invalidates all consumers, even if its old output happens to match.
  for (const key of ctx.project(candidate)) {
    need(!seen.has(key.instance) && key.dependencies.every(k => seen.has(k)), "revision.graph");
    seen.add(key.instance);
    const prior = old.get(key.instance);
    if (prior) {
      const { receipt, status, ...identity } = prior;
      if (status === "accepted" && receipt && isDeepStrictEqual(identity, key) && key.dependencies.every(k => reused.has(k)) && ctx.revalidate(prior)) {
        reused.set(key.instance, receipt);
        continue;
      }
    }
    invalidated.push(key.instance);
  }
  for (const key of old.keys()) if (!seen.has(key)) invalidated.push(key);
  const remaining = { steps: limits.steps - spent.steps, attempts: limits.attempts - spent.attempts,
    fills: (limits.fills ?? 0) - spent.fills, milliseconds: limits.seconds * 1000 - spent.milliseconds };
  const cost = ctx.residual(candidate, new Map(reused));
  need(Object.values(spent).every(n => Number.isSafeInteger(n) && n >= 0) && Object.values(remaining).every(n => Number.isSafeInteger(n) && n >= 0)
    && Object.values(cost).every(n => Number.isSafeInteger(n) && n >= 0)
    && remaining.milliseconds > 0 && remaining.steps >= Math.max(candidate.program.final.length, cost.steps)
    && remaining.attempts >= Math.max(candidate.program.final.length, cost.attempts)
    && remaining.fills >= cost.fills, "revision.budget");
  return freeze({ ...review, status: "handoff" as const, candidate, remaining, invalidated, reuse: Object.fromEntries(reused) });
}

// Called in the successor transaction with a fresh scheduler projection. Do not
// seed accepted checkpoints: only actual reached stages may consume old receipts.
export function successorReuse(ctx: RevisionContext, reviewed: ReturnType<typeof previewRevision>,
  raw: string, bindings: string, load: (past: PastResult) => string) {
  const fresh = previewRevision(ctx, raw, bindings);
  need(fresh.status === "handoff" && isDeepStrictEqual(fresh, reviewed), "revision.stale");
  return (path: string) => {
    if (!Object.hasOwn(fresh.reuse, path)) return;
    const past = ctx.results.find(r => r.instance === path);
    need(past && past.status === "accepted" && past.receipt === fresh.reuse[path] && ctx.revalidate(past), "revision.receipt");
    return { raw: load(past), evidence: past.receipt };
  };
}

import type { EngineState, EngineControl } from "./engine.js";
import type { Budget } from "./budget.js";

// Only an output-format correction at a failed stage is mechanically provable.
// For a non-linear graph the owner must obtain a new review instead of estimating
// remaining work by subtracting receipts from mutually exclusive branches.
export type RevisionFacts = {
  predecessor: string; seq: number; original: Preview; engine: EngineState;
  budget: Budget; priorSteps: number; fills: number; failedPath: string;
  permission: string; artifacts: string; checks: string;
  authorized: () => boolean;
  verify: (path: string, evidence: string) => boolean;
};
export function planSuccession(f: RevisionFacts, raw: string, bindings: string, review?: string) {
  const { original, engine, budget, predecessor } = f;
  need(engine.runId === predecessor && f.permission && f.artifacts && f.checks && !budget.blocked &&
    budget.activeSince === null && budget.maxAttempts === original.program.limits.attempts &&
    budget.limitMs === original.program.limits.seconds * 1000, "revision.owner");
  const instances = Object.values(engine.instances);
  const failed = instances.find(i => i.path === f.failedPath && i.state === "blocked");
  const step = failed?.intent?.step;
  const linear = original.program.body.every(n => n.op === "stage");
  // A blocked loop can retain open parent frames. It is review-only, never a handoff.
  need(step?.op === "stage" && (!linear || instances.every(i => i === failed || i.state === "accepted")),
    "revision.unsettled", "verify the failed stage output and reconcile outstanding effects before handoff");
  const group = original.bindings.groups[step.group];
  const project = (p: Preview) => p.program.body.map((node, index): EvidenceKey => {
    need(node.op === "stage", "revision.graph");
    return { instance: `body/${node.id}`, task: workflowDigest([node, p.bindings.groups[node.group]]),
      input: workflowDigest([node.args, p.bindings.inputs, p.bindings.modules]), permission: f.permission,
      artifacts: f.artifacts, checks: f.checks,
      dependencies: index ? [`body/${p.program.body[index - 1].id}`] : [] };
  });
  const results = linear ? project(original).flatMap((key): PastResult[] => {
    const i = instances.find(i => i.path === key.instance);
    return i ? [{ ...key, status: i === failed ? "failed" : "accepted", receipt: i.evidence ?? "" }] : [];
  }) : [];
  need(Number.isSafeInteger(f.priorSteps) && f.priorSteps >= 0 && Number.isSafeInteger(f.seq) && f.seq > 0, "revision.cursor");
  const spent = { steps: f.priorSteps + instances.filter(i => !i.reused).length,
    attempts: budget.charged.length, fills: f.fills, milliseconds: budget.elapsedMs };
  let authority: boolean | undefined;
  const authorized = () => {
    try { return authority ??= f.authorized(); }
    catch (error) {
      if (review === undefined || (error instanceof Error && error.message.startsWith("revision.stale: artifact "))) throw error;
      const detail = error instanceof Error && /^(?:\$bindings\.checks\.|artifact )/.test(error.message)
        ? error.message : "could not revalidate predecessor evidence";
      throw new Error(`revision.stale: ${detail}; review again before continuing`);
    }
  };
  const ctx: RevisionContext = { predecessor, original, project, results, spent,
    withinBasis(candidate) {
      if (!linear || !authorized() || results.some(r => r.status === "accepted" && (!r.receipt || !f.verify(r.instance, r.receipt))) || !isDeepStrictEqual(original.program, candidate.program)) return false;
      const groups = structuredClone(original.bindings.groups);
      const output = candidate.bindings.groups[step.group]?.tasks[group.result]?.output;
      if (!output) return false;
      groups[step.group].tasks[group.result].output = output;
      return isDeepStrictEqual(groups, candidate.bindings.groups);
    },
    revalidate: past => authorized() && f.verify(past.instance, past.receipt),
    residual(candidate, reused) {
      const cost = { ...candidate.bounds };
      for (const node of candidate.program.body) if (reused.has(`body/${node.id}`)) {
        cost.steps -= candidate.nodes[node.id].steps;
        cost.attempts -= candidate.nodes[node.id].attempts;
      }
      return cost;
    },
  };
  const diff = previewRevision(ctx, raw, bindings);
  if (diff.status === "handoff") need(results.every(r => r.status !== "accepted" || Object.hasOwn(diff.reuse, r.instance)), "revision.verify prior effects");
  const token = workflowDigest([f.seq, f.permission, f.artifacts, f.checks, diff]);
  if (review === undefined) return { status: diff.status, review: token, diff,
    nextAction: diff.status === "handoff" ? "Not continued yet. Use dynamic_respond continue with this review and identical draft." :
      `Review only; no continuation or reuse. ${diff.reason}` } as const;
  need(token === review, "revision.stale", "draft, predecessor generation or evidence changed; review again before continuing");
  if (diff.status !== "handoff") throw new Error(`revision.review: review only, not handoff; ${diff.reason}`);
  const lookup = successorReuse(ctx, diff, raw, bindings, past => {
    const i = instances.find(item => item.path === past.instance)!;
    return JSON.stringify(i.value);
  });
  const reuse: NonNullable<EngineControl["reuse"]> = (path, node, args) => {
    const receipt = lookup(path);
    if (receipt) {
      const old = instances.find(i => i.path === path)?.intent;
      need(old && isDeepStrictEqual(old.step, node) && isDeepStrictEqual(old.args, args), "revision.input");
    }
    return receipt;
  };
  return { status: "commit", succession: { predecessor, seq: f.seq, review }, diff, reuse,
    priorSteps: spent.steps, budget: structuredClone(budget) } as const;
}

// Called by the trusted runtime. The commit callback must enter the same owner
// CAS as predecessor freeze and successor creation before calling prepare().
export function revisionEntry<T>(facts: () => RevisionFacts, program: string, bindings: string,
  review: string | undefined, commit: (prepare: () => Extract<ReturnType<typeof planSuccession>, { status: "commit" }>) => T) {
  if (review === undefined) return planSuccession(facts(), program, bindings);
  return commit(() => {
    const next = planSuccession(facts(), program, bindings, review);
    need(next.status === "commit", "revision.review");
    return next;
  });
}
