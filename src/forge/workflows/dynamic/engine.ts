import { freeze, need, parseResult, type Fields, type Step, type ValueType } from "./data.js";
import { isLocal } from "./local.js";
import { claimNext, completeClaim, drained, newChannel, offer, type ChannelState } from "./channel-core.js";
import { restoreFill, type Overlay, type Site } from "./hole.js";
import type { Preview } from "./program.js";

type Scope = Fields<unknown>;
type Leaf = Extract<Step, { op: "stage" | "ask" | "check" | "hole" }> | import("./data.js").LocalStep;
export type Intent = {
  lease?: { channel: string; lane: number; max: number; itemId: string; claimEpoch: number };
  site?: Site; key: string; path: string; step: Leaf; args: Scope; requestId: string; ownerEpoch: number;
};
type Instance = {
  path: string; state: "open" | "pending" | "accepted" | "blocked" | "cancelled";
  reused?: boolean; intent?: Intent; value?: unknown; evidence?: string; reason?: string; exitCode?: number;
};
export type EngineState = {
  channels?: Fields<ChannelState>;
  runId: string; revision: number; ownerEpoch: number; instances: Fields<Instance>;
};
/** Internal facts from the verified owner/decision adapters, never model tool arguments. */
export type Settlement = { key: string; requestId: string; ownerEpoch: number } & (
  | { kind: "answer"; trusted: true; raw: string; evidence: string }
  | { kind: "stage"; stopped: true; accepted: true; raw: string; evidence: string }
  | { kind: "check"; stopped: true; exitCode: number; evidence: string }
  | { kind: "local"; raw: string; evidence: string }
  | { kind: "failed"; reason: string }
);
export type EngineControl = {
  seats?: number;
  fills?: { project: string; session: string; overlay: Overlay };
  reuse?: (path: string, step: Extract<Leaf, { op: "stage" }>, args: Scope) => { raw: string; evidence: string } | undefined;
  paused?: boolean; cancelledPaths?: readonly string[] };
const pending = Symbol("pending");
function read(scope: Scope, ref: string): unknown {
  return ref.split(".").reduce<unknown>((value, key) => (value as Scope)[key], scope);
}
function resolve(scope: Scope, refs: Fields<string>) {
  return Object.fromEntries(Object.entries(refs).map(([k, ref]) => [k, read(scope, ref)]));
}

/** Pure transition. Persist state + intents atomically before handing new intents to their owners.
 * The caller supplies a validated checkpoint for exactly this frozen preview and root. */
export function advanceEngine(preview: Preview, previous: EngineState, event?: Settlement, control: EngineControl = {}) {
  const { bindings, program } = preview;
  const { runId, revision, ownerEpoch } = previous;
  const instances: Fields<Instance> = { ...previous.instances };
  const ready: Intent[] = [];
  const channels: Fields<ChannelState> = structuredClone(previous.channels ?? {});
  for (const key of Object.keys(program.channels ?? {})) channels[key] ??= newChannel();
  let changed = false;
  const keyOf = (path: string) => JSON.stringify([runId, revision, path]);
  const cancelled = (path: string) => control.cancelledPaths?.some(p => p === path || path.startsWith(`${p}/`));
  for (const [key, instance] of Object.entries(instances)) {
    if (cancelled(instance.path) && instance.state !== "accepted") {
      instances[key] = { ...instance, state: "cancelled", reason: "required branch cancelled" };
    }
  }
  let active = Object.values(instances).filter(i => i.state === "pending" &&
    (i.intent?.step.op === "stage" || i.intent?.step.op === "check")).length;

  let queued = false;
  type Frame = { local: Preview; depth: number; ancestors: Site["ancestors"]; item?: ValueType };
  const root: Frame = { local: preview, depth: 1, ancestors: [] };
  function typeOf(frame: Frame, ref: string) {
    const [key, ...fields] = ref.split(".");
    let t: ValueType = key === "item" ? frame.item! : frame.local.nodes[key]?.type ?? frame.local.bindings.inputs[key].type;
    for (const field of fields) {
      need(typeof t === "object" && "record" in t, ref);
      t = t.record[field];
    }
    return t;
  }
  function block(body: Step[], outer: Scope, parent: string, frame: Frame, until?: string) {
    const scope = { ...outer };
    let value: unknown;
    for (const [index, step] of body.entries()) {
      const path = `${parent}/${step.id}`;
      const next = body[index + 1];
      const after = body[index + 2];
      const projected = step.op === "check" && next?.op === "local.checkResult" && next.ref === step.id &&
        (until === `${next.id}.ok` || (next.equalsExit !== undefined && until === `${next.id}.matched`) ||
        (after?.op === "if" && (after.test === `${next.id}.ok` || (next.equalsExit !== undefined && after.test === `${next.id}.matched`))));
      const handled = projected || until === `${step.id}.ok` || (next?.op === "if" && next.test === `${step.id}.ok`);
      value = visit(step, path, scope, frame.local.nodes[step.id].type, frame, handled);
      if (value === pending) return;
      scope[step.id] = value;
    }
    return { value, scope };
  }

  function visit(step: Step, path: string, scope: Scope, type: ValueType, frame: Frame, handled = false, lease?: Intent["lease"]): unknown {
    const key = keyOf(path);
    const old = instances[key];
    if (old?.state === "accepted") return old.value;
    if (old?.state === "blocked" || old?.state === "cancelled") return pending;
    if (cancelled(path)) {
      instances[key] = { path, state: "cancelled", reason: "required branch cancelled" };
      return pending;
    }
    if (!old && control.paused) return pending;
    const instance = instances[key] = { ...old, path, state: old?.state ?? "open" } as Instance;
    function accept(raw: string, evidence?: string) {
      const value = parseResult(raw, type, bindings, path);
      instance.state = "accepted";
      instance.value = value;
      if (evidence) instance.evidence = evidence;
      return value;
    }
    try {
      const child = { ...frame, depth: frame.depth + 1 };
      let site: Site | undefined;
      switch (step.op) {
        case "emit": {
          if (control.paused) return pending;
          const q = channels[step.channel], source = read(scope, step.value);
          const values = step.each ? source : [source];
          need(Array.isArray(values), path);
          for (const [index, value] of values.entries()) {
            const before = q.queue.length;
            if (!offer(q, program.channels![step.channel], `${path}/${index}`, value)) {
              instance.reason = `backpressure:${step.channel}`;
              return pending;
            }
            changed ||= before !== q.queue.length;
          }
          delete instance.reason;
          q.closed.push(step.id);
          changed = true;
          return accept(String(values.length));
        }
        case "consume": {
          const q = channels[step.channel];
          if (!drained(q, preview.producers![step.channel])) {
            instance.reason = q.queue.length ? "capacity" : q.claims.length ? "in flight" : "waiting for producer";
            return pending;
          }
          delete instance.reason;
          return accept(String(q.completed.length));
        }
        case "if": {
          const branch = read(scope, step.test) ? "then" : "else";
          const result = block(step[branch], scope, `${path}/${branch}`, child);
          return result ? accept(JSON.stringify(result.value)) : pending;
        }
        case "repeat":
          for (let i = 0; i < step.max; i++) {
            const result = block(step.body, scope, `${path}/${i}`, child, step.until);
            if (!result) return pending;
            if (read(result.scope, step.until) === true) return accept(JSON.stringify(result.value));
          }
          throw new Error(`${path}: ${step.until} false after ${step.max} rounds`);
        case "map": {
          const list = read(scope, step.over);
          need(Array.isArray(list) && list.length <= step.max, path, "map limit exceeded");
          // The entire source passed parseResult (or parseBindings) before this expansion.
          const source = typeOf(frame, step.over);
          need(typeof source === "object" && "list" in source, path);
          const values: unknown[] = [];
          let inFlight = 0;
          for (const [i, item] of list.entries()) {
            if (inFlight >= step.parallel) return pending;
            const result = block(step.body, { ...scope, item }, `${path}/${i}`, { ...child, item: source.list });
            if (result) values[i] = result.value;
            else inFlight++;
          }
          return inFlight ? pending : accept(JSON.stringify(values));
        }
        case "hole": {
          if (!control.fills) break;
          const { project, session, overlay } = control.fills;
          const parent = frame.ancestors.at(-1);
          const staticSiteId = parent ? `${parent.id}/${step.id}` : step.id;
          const inputs = Object.fromEntries(Object.entries(step.inputs).map(([k, ref]) =>
            [k, { type: typeOf(frame, ref), value: read(scope, ref) }]));
          site = { project, session, runId, ownerEpoch, revision: String(revision), staticSiteId,
            instancePath: path, inputs, hole: step, depth: frame.depth, ancestors: frame.ancestors };
          const local = restoreFill(preview, overlay, site);
          if (!local) break;
          instance.state = "open";
          delete instance.intent;
          const ancestors = [...frame.ancestors, { id: staticSiteId, maxFills: step.maxFills }];
          const result = block(local.program.body, resolve(scope, step.inputs), `${path}/fill`,
            { local, depth: child.depth, ancestors });
          return result ? accept(JSON.stringify(result.value)) : pending;
        }
        case "parallel": {
          const values: Scope = {};
          let waiting = false;
          for (const [name, branch] of Object.entries(step.branches)) {
            const result = block(branch, scope, `${path}/${name}`, child);
            if (result) values[name] = result.value;
            else waiting = true;
          }
          return waiting ? pending : accept(JSON.stringify(values));
        }
      }
      const work = step.op === "stage" || step.op === "check";
      const intent = instance.intent;
      if (!intent || (!work && intent.ownerEpoch !== ownerEpoch)) {
        if (control.paused) return pending;
        if (!lease && step.op === "stage" && control.reuse) {
          const receipt = control.reuse(path, step, resolve(scope, step.args));
          if (receipt) {
            need(receipt.evidence, path, "missing predecessor evidence");
            const value = accept(receipt.raw, receipt.evidence);
            instance.intent = { key, path, step, args: resolve(scope, step.args), ownerEpoch, requestId: `${key}:${ownerEpoch}` };
            instance.reused = true;
            return value;
          }
        }
        if (work && active >= program.limits.parallel) {
          queued = true;
          return pending;
        }
        const args = step.op === "stage" ? resolve(scope, step.args) : step.op === "hole" ? resolve(scope, step.inputs) :
          isLocal(step) && step.op === "local.checkResult" ? { exit: instances[keyOf(`${path.slice(0, path.lastIndexOf("/"))}/${step.ref}`)]?.exitCode } :
          isLocal(step) && "over" in step ? { rows: read(scope, step.over) } : {};
        instance.intent = { ...(site && { site }), ...(lease && { lease }), key, path, step, args, ownerEpoch, requestId: `${key}:${ownerEpoch}` };
        instance.state = "pending";
        ready.push(instance.intent);
        if (work) active++;
        return pending;
      }
      if (!event || event.key !== key || event.requestId !== intent.requestId || event.ownerEpoch !== ownerEpoch) return pending;
      if (event.kind === "failed") {
        if (work) active--;
        throw new Error(`${path}: ${event.reason}`);
      }
      if (!event.evidence) return pending;
      if (event.kind === "local" && isLocal(step)) return accept(event.raw, event.evidence);
      if (event.kind === "answer" && step.op === "ask" && event.trusted === true) return accept(event.raw, event.evidence);
      if (event.kind === "stage" && step.op === "stage" && event.stopped === true && event.accepted === true) {
        active--;
        return accept(event.raw, event.evidence);
      }
      if (event.kind === "check" && step.op === "check" && event.stopped === true) {
        active--;
        need(Number.isSafeInteger(event.exitCode) && event.exitCode >= 0, path, "abnormal check exit");
        need(event.exitCode === 0 || handled, path, `unhandled check exit ${event.exitCode}`);
        instance.exitCode = event.exitCode;
        return accept(JSON.stringify({ ok: event.exitCode === 0 }), event.evidence);
      }
      return pending;
    } catch (error) {
      instance.state = "blocked";
      instance.reason = error instanceof Error ? error.message : `${path}: invalid result`;
      return pending;
    }
  }

  const inputs = Object.fromEntries(Object.entries(bindings.inputs).map(([k, v]) => [k, v.value]));
  let body = block(program.body, inputs, "body", root);
  // A later sibling may have released capacity after we visited an earlier one.
  if (queued && active < program.limits.parallel) body = block(program.body, inputs, "body", root);
  // A consume declaration installs a static listener. Its position in a block
  // is the join, not a barrier preventing upstream emits from draining.
  if (program.channels) {
    const seats = Math.min(program.limits.parallel, control.seats ?? program.limits.parallel);
    for (let round = 0; round <= program.limits.steps; round++) {
      changed = false;
      for (const { step, path } of Object.values(preview.pools!)) {
        const q = channels[step.channel];
        if (cancelled(path)) continue;
        const work = (claim: ChannelState["claims"][number]) => {
          const group = bindings.groups[claim.group], itemPath = `${path}/${claim.seq}`;
          const value = visit({ id: step.id, op: "stage", mode: group.mode, group: claim.group, args: { item: "item" } },
            itemPath, { item: claim.value }, group.tasks[group.result].output, root, false,
            { channel: step.channel, lane: claim.lane, max: step.max, itemId: claim.itemId, claimEpoch: claim.claimEpoch });
          if (value === pending || control.paused) return;
          if (step.into && !offer(channels[step.into], program.channels![step.into], itemPath, value)) return;
          changed = completeClaim(q, claim.itemId, claim.claimEpoch) || changed;
        };
        for (const claim of [...q.claims]) work(claim);
        while (!control.paused && active < seats && !Object.values(instances).some(i => i.state === "blocked" || i.state === "cancelled")) {
          const claim = claimNext(q, step, ownerEpoch, seats);
          if (!claim) break;
          changed = true;
          work(claim);
        }
        if (step.into && drained(q, preview.producers![step.channel]) && !channels[step.into].closed.includes(step.id)) {
          channels[step.into].closed.push(step.id);
          changed = true;
        }
      }
      if (!changed) break;
      body = block(program.body, inputs, "body", root);
    }
  }
  let complete = Boolean(body);
  if (body) for (const [i, ref] of program.final.entries()) {
    if (visit({ id: `final:${i}`, op: "check", ref }, `final/${i}`, {}, { record: { ok: "bool" } }, root) === pending) {
      complete = false;
      break;
    }
  }
  return freeze({ state: { ...previous, instances, ...(program.channels && { channels }) }, ready, complete, result: complete ? body?.value : undefined });
}
