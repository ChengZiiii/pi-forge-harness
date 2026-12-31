import { createHash } from "node:crypto";
import { canonicalClaimPath, type ForgeLedger } from "../../ledger.js";
import { decode, freeze, need, text, object, shape, validateValue } from "./data.js";
import { checkChannels } from "./channels.js";
import type { EngineState } from "./engine.js";
import { parseProgram, type Preview, type Program, type ValueType } from "./program.js";

import { portableDynamic } from "../project-workflow-files.js";
export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
import { freezeCheck } from "./check.js";
export type TemplateInfo = { purpose?: string; descriptions?: Record<string,string>; defaults?: Record<string,unknown> };
function checkStamp(project: string, preview: Preview, ref: string) {
  const fixed = freezeCheck(project, preview.bindings, ref);
  return digest([fixed.def, fixed.entry.digest, fixed.files.map(f => f.digest)]);
}
// Only reusable declarations, never answers, module paths, command arguments or runtime decisions.
export type Template = { declarations?: Pick<Preview["bindings"], "groups" | "roles">; defaults?: TemplateInfo["defaults"]; checks?: Record<string,string>; sourceDraft?: import("./typed-adapter.js").SourceDraft; v: 1; name: string; parent?: string; program: Program; parameters: Record<string, ValueType> };
export function bindTemplate(project: string, saved: Template, bindings: string, values: Record<string,unknown> = {}) {
  const b = decode<Preview["bindings"]>(bindings, "bindings");
  object(b, "bindings");
  shape(values, "values", [], Object.keys(saved.parameters));
  if (saved.declarations) {
    for (const key of ["groups", "roles"] as const) {
      if (!Object.hasOwn(b, key)) Object.assign(b, { [key]: saved.declarations[key] });
    }
  }
  if (!Object.hasOwn(b, "inputs")) b.inputs = {};
  shape(b.inputs, "bindings.inputs", [], Object.keys(saved.parameters));
  const missing: string[] = [];
  for (const [k,type] of Object.entries(saved.parameters)) {
    const input = b.inputs[k];
    if (input !== undefined) {
      shape(input, `inputs.${k}`, ["type", "value"]);
      need(digest(type) === digest(input.type), `inputs.${k}`, `type drift: expected ${JSON.stringify(type)}`);
    }
    const has = Object.hasOwn(values, k);
    if (!has && !input && !Object.hasOwn(saved.defaults ?? {}, k)) { missing.push(`inputs.${k}: expected ${JSON.stringify(type)}`); continue; }
    const value = has ? values[k] : input ? input.value : saved.defaults![k];
    try { validateValue(value, type, b, `inputs.${k}`); }
    catch (e) { throw Error(`${e}; inputs.${k}: expected ${JSON.stringify(type)}`); }
    b.inputs[k] = { type, value };
  }
  for (const key of ["roles", "modules", "groups", "questions", "artifacts", "checks"] as const) if (!b[key]) missing.push(key);
  need(!missing.length, "bindings", `missing ${missing.join(", ")}`);
  const preview = parseProgram(JSON.stringify(saved.program), JSON.stringify(b));
  for (const [ref, stamp] of Object.entries(saved.checks ?? {}))
    need(checkStamp(project, preview, ref) === stamp, `checks.${ref}`, "check drift; review and derive a new revision");
  return preview;
}
function parameters(preview: Preview) {
  return Object.fromEntries(Object.entries(preview.bindings.inputs).map(([key, input]) => [key, input.type]));
}
function template(row: { value: string; revision: string }) {
  const value = JSON.parse(row.value) as Template;
  need(value.v === 1 && digest(value) === row.revision, "template", "corrupt revision");
  return freeze({ ...value, revision: row.revision });
}
import type { Definition, DynamicRoot } from "./checkpoint-types.js";
export type { Definition, DynamicRoot, Succession } from "./checkpoint-types.js";
export function instanceKey(root: string, revision: string, node: string, path: readonly (string | number)[]) {
  return JSON.stringify([root, revision, node, path]);
}

/** Session runId is the ledger controller, not the individual Dynamic root. */
export class DynamicStore<T> {
  readonly project: string;
  constructor(private readonly ledger: ForgeLedger, private readonly runId: string, private readonly generation: number,
    private readonly session: string, project: string) {
    const run = ledger.runInfo(runId);
    this.project = canonicalClaimPath(project);
    need(run && run.parent_session === session && canonicalClaimPath(run.project) === this.project, "dynamic", "scope mismatch");
  }
  templates() { return this.ledger.dynamicTemplates(this.runId).map(template); }
  view(revision: string) {
    const row = this.ledger.dynamicTemplates(this.runId, revision)[0];
    need(row, "template", "unknown revision");
    return template(row);
  }
  save(name: string, preview: Preview, parent?: string, sourceDraft?: import("./typed-adapter.js").SourceDraft, info: TemplateInfo = {}) {
    text(name, "template.name");
    if (parent !== undefined) this.view(parent);
    const clean = parseProgram(JSON.stringify(preview.program), JSON.stringify(preview.bindings));
    shape(info, "template", [], ["purpose", "descriptions", "defaults"]);
    if (info.purpose !== undefined) text(info.purpose, "purpose");
    for (const field of ["descriptions", "defaults"] as const) if (info[field] !== undefined) {
      shape(info[field], field, [], Object.keys(clean.bindings.inputs));
      for (const [k,v] of Object.entries(info[field]!)) {
        if (field === "descriptions") text(v, `${field}.${k}`);
        else validateValue(v, clean.bindings.inputs[k].type, clean.bindings, `${field}.${k}`);
      }
    }
    const stamps: Record<string,string> = {};
    for (const ref of Object.keys(clean.bindings.checks)) {
      try { stamps[ref] = checkStamp(this.project, clean, ref); }
      catch { /* Unresolved drafts remain saveable; preparation still freezes every check. */ }
    }
    const candidate: Template = { v: 1, name, parent, program: clean.program, parameters: parameters(clean), ...(sourceDraft && { sourceDraft }), ...(info.defaults && { defaults: info.defaults }), ...(Object.keys(stamps).length && { checks: stamps }),
      declarations: { groups: clean.bindings.groups, roles: clean.bindings.roles } };
    const revision = digest(candidate);
    const files = this.ledger.saveDynamicTemplate(this.runId, this.generation, revision, JSON.stringify(candidate),
      portableDynamic(`template:${revision}`, revision, clean.program, clean.bindings, name), { purpose: info.purpose, descriptions: info.descriptions });
    return freeze({ ...this.view(revision), ledger: "saved" as const, files });
  }
  derive(revision: string, preview: Preview, sourceDraft?: import("./typed-adapter.js").SourceDraft) {
    const before = this.view(revision);
    const { ledger, files, ...candidate } = this.save(before.name, preview, revision, sourceDraft);
    const changed = (["limits", "body", "final", "channels"] as const).filter(key => digest(before.program[key] ?? null) !== digest(candidate.program[key] ?? null));
    return { before, candidate, changed, ledger, files, parametersChanged: digest(before.parameters) !== digest(candidate.parameters) };
  }
  rebind(revision: string, bindings: string) {
    const saved = this.view(revision);
    return bindTemplate(this.project, saved, bindings);
  }
  list() {
    return this.ledger.dynamicRoots(this.runId).map(root => {
      try { return { root, snapshot: this.read(root) }; }
      catch { return { root, error: "corrupt dynamic checkpoint" }; }
    });
  }
  read(root: string) {
    const row = this.ledger.dynamicCheckpoint(this.runId, root);
    need(row, "dynamic", "unknown root");
    const { snapshot, hash } = JSON.parse(row.checkpoint) as { snapshot: DynamicRoot<T>; hash: string };
    need(snapshot.v === 1 && snapshot.root === root && snapshot.session === this.session && snapshot.project === this.project &&
      snapshot.runId === this.runId && snapshot.seq === row.seq && row.event && snapshot.eventDigest === digest(row.event) &&
      digest(snapshot) === hash, "dynamic", "corrupt checkpoint");
    if (snapshot.definition.preview.program.channels) checkChannels(snapshot.definition.preview, (snapshot.state as { engine: EngineState }).engine);
    return freeze(snapshot);
  }
  event(root: string, operation: string) {
    this.read(root);
    const row = this.ledger.dynamicEvent(this.runId, root, operation);
    if (!row) return undefined;
    const event = JSON.parse(row.event);
    need(event.v === 1 && event.operation === operation && row.seq > 0, "dynamic", "corrupt event");
    return event;
  }
  history(root: string) {
    const snapshot = this.read(root);
    const events = this.ledger.dynamicHistory(this.runId, root);
    need(events.length === snapshot.seq, "dynamic", "incomplete history");
    return { snapshot, events: events.map(({ seq, operation, event }, index) => {
      const data = JSON.parse(event);
      need(data.v === 1 && data.operation === operation && seq === index + 1, "dynamic", "corrupt event");
      return { seq, ...data };
    }) };
  }
  // Only call inside the unified owner's launch transaction. Never issue authority here.
  successor(predecessor: string) {
    const roots = this.ledger.dynamicSuccessors(this.runId, predecessor);
    need(roots.length <= 1, "ambiguous successor");
    return roots.length ? this.read(roots[0]) : undefined;
  }
  create(root: string, definition: Definition, state: T) {
    for (const key of ["source", "version", "decisionId", "revision"] as const) text(definition[key], key);
    if (definition.succession) {
      const { predecessor, seq, review } = definition.succession;
      const prior = this.read(predecessor);
      need(root !== predecessor && seq === prior.seq && /^[a-f0-9]{64}$/.test(review) &&
        definition.source === prior.definition.source && !this.successor(predecessor), "stale successor");
    }
    const { program, bindings } = definition.preview;
    const preview = parseProgram(JSON.stringify(program), JSON.stringify(bindings));
    const event = JSON.stringify({ v: 1, operation: "create", kind: "create", definition: digest(definition), initial: digest(state) });
    return this.ledger.commitDynamic(this.runId, this.generation, root, 0, "create", event, () =>
      this.encode(root, 1, { ...definition, preview }, state, event));
  }
  commit(root: string, expected: number, operation: string, change: unknown, reduce: (state: T, current: DynamicRoot<T>) => void) {
    need(expected > 0 && operation !== "create", "dynamic.cursor");
    const event = JSON.stringify({ v: 1, operation, change });
    return this.ledger.commitDynamic(this.runId, this.generation, root, expected, operation, event, () => {
      const current = this.read(root);
      const state = structuredClone(current.state);
      const result = reduce(state, current);
      need(result === undefined, "dynamic", "expected synchronous reducer");
      return this.encode(root, expected + 1, current.definition, state, event);
    });
  }
  private encode(root: string, seq: number, definition: Definition, state: T, event: string) {
    const snapshot: DynamicRoot<T> = { v: 1, project: this.project, session: this.session, runId: this.runId,
      root, definition, seq, generation: this.generation, eventDigest: digest(event), state };
    return JSON.stringify({ snapshot, hash: digest(snapshot) });
  }
}
