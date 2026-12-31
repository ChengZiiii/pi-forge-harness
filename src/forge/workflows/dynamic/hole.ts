import { isDeepStrictEqual } from "node:util";
import { workflowDigest } from "../launch-control.js";
import { decode, freeze, need, shape, type Bindings, type Owner, type Step } from "./data.js";
import { parseProgram, type Preview } from "./program.js";

type Hole = Extract<Step, { op: "hole" }>;
type Fragment = { body: Step[]; return: string };
export type Site = Owner & {
  runId: string; revision: string; staticSiteId: string; instancePath: string;
  // Resolved by interpreter from lexical scope, never supplied by the reply.
  inputs: Bindings["inputs"]; hole: Hole; depth: number; ancestors: { id: string; maxFills: number }[];
};
export type FillRequest = Omit<Site, "inputs" | "hole" | "depth" | "ancestors"> & {
  inputDigest: string; requestId: string; expires: number; reservation?: string;
};
type Install = { request: FillRequest; raw: string; digest: string };
export type Overlay = { pending: FillRequest[]; installed: Install[]; charges: { requestId: string; sites: string[] }[] };
export const emptyOverlay = (): Overlay => ({ pending: [], installed: [], charges: [] });
function identity(s: Site, requestId: string, expires: number): FillRequest {
  const { project, session, ownerEpoch, runId, revision, staticSiteId, instancePath } = s;
  return { project, session, ownerEpoch, runId, revision, staticSiteId, instancePath, requestId, expires, inputDigest: workflowDigest(s.inputs) };
}
function sites(s: Site) {
  return [...s.ancestors, { id: s.staticSiteId, maxFills: s.hole.maxFills }];
}
function remaining(o: Overlay, s: Site) {
  return Math.min(...sites(s).map(a => a.maxFills - o.charges.filter(c => c.sites.includes(a.id)).length));
}
// One overlay per run/revision. Execute on the shared transaction draft; charge must
// reserve the root attempt, fill, time and seat before the outbound intent commits.
export function requestFill(o: Overlay, s: Site, requestId: string, expires: number, charge: () => void) {
  if (o.installed.some(i => i.request.staticSiteId === s.staticSiteId) || o.pending.some(p => p.staticSiteId === s.staticSiteId)) return;
  need(remaining(o, s) > 0 && !o.charges.some(c => c.requestId === requestId), "fill", "exhausted or duplicate");
  const request = identity(s, requestId, expires);
  charge();
  o.charges.push({ requestId, sites: sites(s).map(a => a.id) });
  o.pending.push(freeze(request));
  return request;
}
// Rotate only the local reply reference, never create another outbound attempt.
// Caller reconciles delivery and checks both clocks in the root transaction.
export function rotateFill(o: Overlay, s: Site, prior: FillRequest, expires: number) {
  const index = o.pending.indexOf(prior);
  const reservation = prior.reservation ?? prior.requestId;
  const expected = identity({ ...s, ownerEpoch: prior.ownerEpoch }, prior.requestId, prior.expires);
  if (prior.reservation !== undefined) expected.reservation = reservation;
  need(index >= 0 && prior.ownerEpoch <= s.ownerEpoch && isDeepStrictEqual(prior, expected) &&
    !o.installed.some(i => i.request.staticSiteId === s.staticSiteId) &&
    isDeepStrictEqual(o.charges.find(c => c.requestId === reservation)?.sites, sites(s).map(a => a.id)), "$fill.recovery");
  const requestId = workflowDigest(["renew", prior, s.ownerEpoch, expires]);
  const next = { ...identity(s, requestId, expires), reservation };
  o.pending[index] = freeze(next);
  return next;
}
// Only after transport reconciliation or a definitive invalid reply. Never refund.
export function retireFill(o: Overlay, requestId: string) {
  o.pending = o.pending.filter(p => p.requestId !== requestId);
}
function parseFragment(preview: Preview, o: Overlay, s: Site, raw: string) {
  const f = decode<Fragment>(raw, "$fill");
  shape(f, "$fill", ["body", "return"]);
  const { hole, inputs } = s;
  shape(inputs, "$inputs", Object.keys(hole.inputs));
  const { bindings, program } = preview;
  const groups = Object.fromEntries(hole.groups.map(k => [k, bindings.groups[k]]));
  // Reuse the full type and cost checker with a closed lexical environment.
  const { channels: _channels, ...fragmentProgram } = program;
  const local = parseProgram(JSON.stringify({ ...fragmentProgram, body: f.body }), JSON.stringify({ ...bindings, groups, questions: {}, inputs }));
  const last = f.body.at(-1)!;
  need(last.id === f.return && isDeepStrictEqual(local.nodes[last.id].type, hole.returns), "$fill.return");
  need(local.bounds.steps - program.final.length <= hole.maxSteps && local.bounds.fills <= remaining(o, s), "$fill.budget");
  function visit(body: Step[], depth: number) {
    need(depth <= 8, "$fill.depth");
    for (const step of body) {
      if (step.op === "check") need(hole.checks.includes(step.ref), "$fill.check");
      if (step.op === "hole") need(step === last && step.checks.every(c => hole.checks.includes(c)), "$fill.tail");
      if (step.op === "if") { visit(step.then, depth + 1); visit(step.else, depth + 1); }
      if (step.op === "parallel") Object.values(step.branches).forEach(b => visit(b, depth + 1));
      if ("body" in step) visit(step.body, depth + 1);
    }
  }
  visit(f.body, s.depth + 1);
  return { fragment: freeze(f), local };
}
export function readFill(o: Overlay, s: Site) {
  const entry = o.installed.find(i => i.request.staticSiteId === s.staticSiteId);
  if (!entry) return;
  need(entry.request.runId === s.runId && entry.request.revision === s.revision && entry.request.session === s.session && entry.request.project === s.project && entry.digest === workflowDigest([entry.request, entry.raw]), "$overlay");
  return freeze(decode<Fragment>(entry.raw, "$overlay"));
}
// `current` rechecks main-session authority, actual delivery, cancellation and whole-tree
// remaining budget (including final checks). Caller commits cursor in this same transaction.
export function installFill(preview: Preview, o: Overlay, s: Site, request: FillRequest, raw: string, now: number, current: (fragment: Fragment) => boolean) {
  const expected = identity(s, request.requestId, request.expires);
  if (request.reservation !== undefined) expected.reservation = request.reservation;
  need(isDeepStrictEqual(request, expected), "$fill.identity");
  const prior = o.installed.find(i => i.request.staticSiteId === s.staticSiteId);
  if (prior) {
    need(isDeepStrictEqual(request, prior.request) && prior.raw === raw, "$fill.conflict");
    readFill(o, s);
    return false;
  }
  need(now < request.expires && o.pending.some(p => isDeepStrictEqual(p, request)), "$fill.stale");
  need(o.installed.reduce((n, i) => n + Buffer.byteLength(i.raw), Buffer.byteLength(raw)) <= 65536, "$fill.bytes");
  const { fragment } = parseFragment(preview, o, s, raw);
  need(current(fragment), "$fill.revoked");
  o.installed.push(freeze({ request: structuredClone(request), raw, digest: workflowDigest([request, raw]) }));
  retireFill(o, request.requestId);
  return true;
}

// Rebuild a closed lexical preview per iteration. Later descendant charges have
// consumed the original reservation, so validate against the installation prefix.
export function restoreFill(preview: Preview, o: Overlay, s: Site) {
  if (!readFill(o, s)) return;
  const entry = o.installed.find(i => i.request.staticSiteId === s.staticSiteId)!;
  const index = o.charges.findIndex(c => c.requestId === (entry.request.reservation ?? entry.request.requestId));
  need(index >= 0 && isDeepStrictEqual(o.charges[index].sites, sites(s).map(a => a.id)), "$overlay.charge");
  return parseFragment(preview, { ...o, charges: o.charges.slice(0, index + 1) }, s, entry.raw).local;
}
