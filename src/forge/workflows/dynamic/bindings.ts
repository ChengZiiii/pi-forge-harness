import { count, decode, entries, freeze, get, id, names, need, shape, text, validateType, validateValue, type Bindings, type Group } from "./data.js";

export function relative(s: string, p: string) {
  text(s, p);
  need(!/[\\:\x00-\x1f*?"<>|]/.test(s) && s.split("/").every(part => part && !/[. ]$/.test(part)), p, "expected project-relative path");
}
function group(g: Group, b: Bindings, p: string) {
  shape(g, p, ["mode", "inputs", "tasks", "result"]);
  need(["solo", "crew", "swarm"].includes(g.mode), `${p}.mode`);
  for (const [key, t] of entries(g.inputs, `${p}.inputs`)) {
    need(!/^(role|agent|model|provider|path|permission|command|op|mode|group|script|permissions|resources)$/i.test(key), `${p}.inputs.${key}`);
    validateType(t, `${p}.inputs.${key}`);
  }
  const tasks = entries(g.tasks, `${p}.tasks`);
  get(g.tasks, g.result, `${p}.result`);
  need(g.mode !== "solo" || tasks.length === 1, `${p}.tasks`);
  const waves = new Set<number>();
  for (const [key, task] of tasks) {
    const q = `${p}.tasks.${key}`;
    shape(task, q, ["role", "description", "acceptance", "attempts", "dependencies", "resources", "output",
      ...(g.mode === "crew" ? ["wave"] : [])], ["moduleArg"]);
    need(b.roles.includes(task.role), `${q}.role`);
    text(task.description, `${q}.description`);
    names(task.acceptance, `${q}.acceptance`, text);
    need(task.acceptance.length, `${q}.acceptance`);
    count(task.attempts, `${q}.attempts`);
    names(task.dependencies, `${q}.dependencies`);
    names(task.resources, `${q}.resources`, relative);
    if (task.moduleArg !== undefined) need(get(g.inputs, task.moduleArg, `${q}.moduleArg`) === "module" && Object.keys(b.modules).length, `${q}.moduleArg`);
    validateType(task.output, `${q}.output`);
    if (task.wave !== undefined) {
      count(task.wave, `${q}.wave`, tasks.length);
      waves.add(task.wave);
    }
  }
  need([...waves].every(w => w <= waves.size), `${p}.tasks`, "non-contiguous waves");
  const done = new Set<string>(), active = new Set<string>();
  function visit(key: string) {
    if (done.has(key)) return;
    active.add(key);
    const task = g.tasks[key];
    task.dependencies.forEach((dep, i) => {
      const q = `${p}.tasks.${key}.dependencies[${i}]`;
      const parent = get(g.tasks, dep, q);
      need(!active.has(dep), q, "cycle");
      need(g.mode !== "crew" || parent.wave! < task.wave!, q, "dependency must precede wave");
      visit(dep);
    });
    active.delete(key);
    done.add(key);
  }
  for (const [key] of tasks) visit(key);
}

// Only the trusted source adapter supplies this table, never a program candidate.
export function parseBindings(raw: string) {
  const b = decode<Bindings>(raw, "$bindings");
  need(b && typeof b === "object" && !Array.isArray(b), "$bindings", "expected object encoded once in draft.bindings");
  need(Object.hasOwn(b, "checks"), "$bindings.checks", "missing field; declare existing fixed project checks by key, or {} for read-only trial");
  shape(b, "$bindings", ["roles", "modules", "inputs", "groups", "questions", "artifacts", "checks"]);
  names(b.roles, "$bindings.roles", text);
  for (const [key, paths] of entries(b.modules, "$bindings.modules")) {
    names(paths, `$bindings.modules.${key}`, relative);
    need(paths.length, `$bindings.modules.${key}`);
  }
  for (const [key, input] of entries(b.inputs, "$bindings.inputs")) {
    const p = `$bindings.inputs.${key}`;
    shape(input, p, ["type", "value"]);
    validateType(input.type, `${p}.type`);
    try { validateValue(input.value, input.type, b, `${p}.value`); }
    catch (error) { throw Error(`${error}; ${p}.value expected ${JSON.stringify(input.type)}`); }
  }
  for (const [key, question] of entries(b.questions, "$bindings.questions")) {
    const p = `$bindings.questions.${key}`;
    shape(question, p, ["prompt", "answer"]);
    text(question.prompt, `${p}.prompt`);
    validateType(question.answer, `${p}.answer`);
  }
  for (const [key, path] of entries(b.artifacts, "$bindings.artifacts")) relative(path, `$bindings.artifacts.${key}`);
  for (const [key, check] of entries(b.checks, "$bindings.checks")) {
    const p = `$bindings.checks.${key}`;
    need(check && typeof check.entry === "string" && check.entry.trim(), `${p}.entry`, "missing fixed entry; specify an existing project-relative checker, not a shell command");
    shape(check, p, ["entry", "args", "cwd", "timeout", "artifacts"], ["scripts"]);
    if ("scripts" in check) {
      need(Array.isArray(check.scripts), `${p}.scripts`);
      names(check.scripts, `${p}.scripts`, relative);
    }
    relative(check.entry, `${p}.entry`);
    if (check.cwd !== ".") relative(check.cwd, `${p}.cwd`);
    names(check.args, `${p}.args`, text);
    count(check.timeout, `${p}.timeout`);
    names(check.artifacts, `${p}.artifacts`, id);
    check.artifacts.forEach((a, i) => get(b.artifacts, a, `${p}.artifacts[${i}]`));
  }
  for (const [key, g] of entries(b.groups, "$bindings.groups")) group(g, b, `$bindings.groups.${key}`);
  return freeze(b);
}
