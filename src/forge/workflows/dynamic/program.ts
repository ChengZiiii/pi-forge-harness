import { isDeepStrictEqual } from "node:util";
import { localType } from "./local.js";
import { channelTopology } from "./channel-core.js";
import { parseBindings } from "./bindings.js";
import { count, decode, entries, freeze, get, id, names, need, shape, text, validateType,
  type Fields, type Group, type Program, type Step, type ValueType } from "./data.js";
export type { Bindings, Fields, Group, Program, Step, Task, ValueType } from "./data.js";
export { parseResult } from "./data.js";
export { parseBindings } from "./bindings.js";

export type Bounds = { steps: number; attempts: number; fills: number };
export type NodePreview = Bounds & { type: ValueType; path: string };
type Scope = Fields<ValueType>;
const zero = (): Bounds => ({ steps: 0, attempts: 0, fills: 0 });
function add(a: Bounds, b: Bounds, n = 1) {
  a.steps += b.steps * n;
  a.attempts += b.attempts * n;
  a.fills += b.fills * n;
}
function ref(scope: Scope, name: string, p: string) {
  text(name, p);
  const [first, ...rest] = name.split(".");
  let t = get(scope, first, p);
  for (const k of rest) {
    need(typeof t === "object" && "record" in t, p, "not a record");
    t = get(t.record, k, p);
  }
  return t;
}
function cost(group: Group) {
  return Object.values(group.tasks).reduce((sum, t) => sum + t.attempts, 0);
}

/** Pure preview. Supply original JSON, not reserialized model objects. */
export function parseProgram(raw: string, trustedBindings: string) {
  return parse(raw, trustedBindings, false);
}
export function parseLocalFragment(raw: string, trustedBindings: string) {
  return parse(raw, trustedBindings, true);
}
function parse(raw: string, trustedBindings: string, trial: boolean) {
  const bindings = parseBindings(trustedBindings);
  const program = decode<Program>(raw, "program $");
  const final = "program $.final";
  const gap = !trial && !Object.keys(bindings.checks).length ? "no fixed checks declared; report missing evidence if none apply; " : "";
  const expected = trial ? "use [] for read-only dynamic_eval; no dispatch or preparation" :
    gap + "use a nonempty array of check keys from bindings.checks; each needs an existing fixed project entry (not a report)";
  need(program && typeof program === "object" && !Array.isArray(program), "program $", "expected object encoded once in draft.program");
  need(Object.hasOwn(program, "final"), final, `missing field; ${expected}`);
  need(Array.isArray(program.final), final, `not an array; ${expected}`);
  need(trial ? !program.final.length : program.final.length, final, `${trial ? "nonempty trial final" : "empty final"}; ${expected}`);
  program.final.forEach((key, i) => {
    const path = `${final}[${i}]`;
    need(typeof key === "string" && Object.hasOwn(bindings.checks, key), path,
      `unknown reference; ${expected}`);
  });
  shape(program, "$", ["v", "limits", "body", "final"], trial ? [] : ["channels"]);
  need(program.v === 1, "$.v");
  const { limits } = program;
  shape(limits, "$.limits", ["steps", "parallel", "attempts", "seconds"], ["fills"]);
  count(limits.steps, "$.limits.steps", 256);
  count(limits.parallel, "$.limits.parallel");
  count(limits.attempts, "$.limits.attempts");
  count(limits.seconds, "$.limits.seconds");
  if (limits.fills !== undefined) count(limits.fills, "$.limits.fills", 256);
  const topology = channelTopology(program.channels, limits, bindings);
  const pools: Fields<{ step: import("./data.js").Consume; path: string }> = {};
  const nodes: Fields<NodePreview> = {};
  const used = new Set<string>();
  const inputs = Object.fromEntries(Object.entries(bindings.inputs).map(([k, v]) => [k, v.type]));

  function block(body: Step[], outer: Scope, path: string, depth: number, parallelMap: boolean, parent = "body", unconditional = true) {
    need(depth <= 8 && Array.isArray(body) && body.length, path, "expected nonempty block within depth 8");
    const scope = { ...outer };
    const total = zero();
    let type!: ValueType;
    body.forEach((step, i) => {
      const p = `${path}[${i}]`;
      const fields = (...keys: string[]) => shape(step, p, ["id", "op", ...keys]);
      const child = (steps: Step[], key: string, env = scope, mapped = parallelMap) => block(steps, env, `${p}.${key}`, depth + 1, mapped,
        `${parent}/${step.id}/${key.replace(/^branches\./, "")}`, unconditional && step.op === "parallel");
      need(step && typeof step === "object", p);
      id(step.id, `${p}.id`);
      need(step.id !== "item" && !used.has(step.id) && !Object.hasOwn(scope, step.id), `${p}.id`, "duplicate or reserved id");
      used.add(step.id);
      const bound = { ...zero(), steps: 1 };
      need(typeof step.op === "string", `${p}.op`);
      if (trial) need(step.op.startsWith("local.") || step.op.startsWith("git.") ||
        ["if", "repeat", "map", "parallel"].includes(step.op), `${p}.op`, "not a read-only fragment");
      switch (step.op) {
        case "emit": case "consume": {
          // Static endpoints run once. Producers can supply variable-length
          // accepted lists with each:true; no hidden multiplication by loops.
          need(unconditional, p, "channel endpoints must be unconditional");
          if (step.op === "consume") pools[step.id] = { step, path: `${parent}/${step.id}` };
          const checked = topology.check(step, p, (name, path) => ref(scope, name, path));
          bound.steps = checked.steps;
          bound.attempts = checked.attempts;
          type = checked.type;
          break;
        }
        case "stage": {
          fields("mode", "group", "args");
          const g = get(bindings.groups, step.group, `${p}.group`);
          need(step.mode === g.mode, `${p}.mode`);
          shape(step.args, `${p}.args`, Object.keys(g.inputs));
          for (const [k, t] of Object.entries(g.inputs)) {
            const q = `${p}.args.${k}`;
            need(isDeepStrictEqual(ref(scope, step.args[k], q), t), q, "wrong argument type");
          }
          bound.attempts = cost(g);
          type = g.tasks[g.result].output;
          break;
        }
        case "ask":
          fields("ref");
          type = get(bindings.questions, step.ref, `${p}.ref`).answer;
          break;
        case "check":
          fields("ref");
          get(bindings.checks, step.ref, `${p}.ref`);
          bound.attempts = 1;
          type = { record: { ok: "bool" } };
          break;
        case "if": {
          fields("test", "then", "else");
          need(ref(scope, step.test, `${p}.test`) === "bool", `${p}.test`);
          const a = child(step.then, "then"), b = child(step.else, "else");
          need(isDeepStrictEqual(a.type, b.type), `${p}.else`, "branch type mismatch");
          type = a.type;
          bound.steps += Math.max(a.steps, b.steps);
          bound.attempts = Math.max(a.attempts, b.attempts);
          bound.fills = Math.max(a.fills, b.fills);
          break;
        }
        case "repeat": {
          fields("body", "until", "max");
          count(step.max, `${p}.max`, 8);
          const result = child(step.body, "body");
          text(step.until, `${p}.until`);
          need(step.body.some(s => s.id === step.until.split(".")[0]) && ref(result.scope, step.until, `${p}.until`) === "bool", `${p}.until`);
          add(bound, result, step.max);
          type = result.type;
          break;
        }
        case "map": {
          fields("body", "over", "max", "parallel");
          count(step.max, `${p}.max`, 32);
          count(step.parallel, `${p}.parallel`, limits.parallel);
          const list = ref(scope, step.over, `${p}.over`);
          need(typeof list === "object" && "list" in list, `${p}.over`);
          const result = child(step.body, "body", { ...scope, item: list.list }, parallelMap || step.parallel > 1);
          add(bound, result, step.max);
          type = { list: result.type, max: step.max };
          break;
        }
        case "parallel": {
          fields("branches");
          const record: Scope = {};
          for (const [key, branch] of entries(step.branches, `${p}.branches`)) {
            const result = child(branch, `branches.${key}`);
            add(bound, result);
            record[key] = result.type;
          }
          need(Object.keys(record).length, `${p}.branches`);
          type = { record };
          break;
        }
        case "hole": {
          fields("inputs", "returns", "groups", "checks", "maxSteps", "maxFills");
          need(!parallelMap, p, "hole inside parallel map");
          for (const [k, v] of entries(step.inputs, `${p}.inputs`)) ref(scope, v, `${p}.inputs.${k}`);
          validateType(step.returns, `${p}.returns`);
          names(step.groups, `${p}.groups`);
          names(step.checks, `${p}.checks`);
          count(step.maxSteps, `${p}.maxSteps`, 256);
          count(step.maxFills, `${p}.maxFills`, 256);
          const costs = step.groups.map((k, j) => cost(get(bindings.groups, k, `${p}.groups[${j}]`)));
          step.checks.forEach((k, j) => get(bindings.checks, k, `${p}.checks[${j}]`));
          bound.steps += step.maxSteps;
          bound.attempts = step.maxFills + step.maxSteps * Math.max(0, ...costs, Number(step.checks.length > 0));
          bound.fills = step.maxFills;
          type = step.returns;
          break;
        }
        default:
          need(Number.isSafeInteger(limits.seconds * 1000), "$.limits.seconds");
          type = localType(step, p, bindings, body[i - 1], (name, path) => ref(scope, name, path), trial);
          bound.attempts = 1;
      }
      add(total, bound);
      need(Number.isSafeInteger(total.attempts) && total.attempts <= limits.attempts, p, "attempts overflow");
      need(total.steps <= limits.steps, p, "steps overflow");
      need(total.fills <= (limits.fills ?? 0), p, "fills overflow");
      scope[step.id] = type;
      nodes[step.id] = { ...bound, type, path: p };
    });
    return { ...total, type, scope };
  }
  const result = block(program.body, inputs, "$.body", 1, false);
  const bounds = zero();
  add(bounds, result);
  add(bounds, { steps: 1, attempts: 1, fills: 0 }, program.final.length);
  need(bounds.steps <= limits.steps && bounds.attempts <= limits.attempts, final,
    `budget exceeded: body + final needs steps ${bounds.steps}/${limits.steps}, attempts ${bounds.attempts}/${limits.attempts}; reserve one step and attempt per key within budget; ${expected}`);
  const producers = topology.finish();
  // Reject control-flow cycles too: a join cannot wait for a producer
  // reachable only after that join (possibly via another channel).
  const dependencies = new Map<string, string[]>();
  function ordering(steps: Step[], prior: string[]): string[] {
    const joins = [...prior];
    for (const step of steps) {
      if (step.op === "parallel") {
        const nested = Object.values(step.branches).flatMap(branch => ordering(branch, joins));
        joins.push(...new Set(nested.filter(id => !joins.includes(id))));
      } else if (step.op === "consume") {
        dependencies.set(step.id, [...joins, ...producers[step.channel]]);
        joins.push(step.id);
      } else if (step.op === "emit") dependencies.set(step.id, [...joins]);
    }
    return joins;
  }
  if (program.channels) {
    ordering(program.body, []);
    const visiting = new Set<string>();
    function visit(id: string) {
      need(!visiting.has(id), nodes[id].path, "channel join cycle");
      visiting.add(id);
      for (const next of dependencies.get(id) ?? []) visit(next);
      visiting.delete(id);
      dependencies.delete(id);
    }
    for (const id of dependencies.keys()) visit(id);
  }
  return freeze({ program, bindings, nodes, bounds, ...(program.channels && { producers, pools }) });
}
export type Preview = ReturnType<typeof parseProgram>;
