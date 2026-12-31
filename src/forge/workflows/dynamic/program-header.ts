import { count, entries, id, need, object, shape, type Program, type Step } from "./data.ts";

// Portable definitions retain step structure, but not the bindings needed for execution.
const stepFields: Record<Step["op"], string> = {
  stage: "mode group args", check: "ref", ask: "ref", if: "test then else", repeat: "body until max",
  map: "body over max parallel", parallel: "branches", hole: "inputs returns groups checks maxSteps maxFills",
  emit: "channel value", consume: "channel parallel max", "local.read": "module path bytes lines",
  "local.glob": "module pattern max", "local.grep": "module pattern max", "git.status": "module max",
  "git.diff": "module max", "git.log": "module max", "git.changedFiles": "module max", "local.checkResult": "ref",
  "local.select": "over field compare value", "local.stats": "over field aggregate", "local.sort": "over field order", "local.unique": "over field",
};

export function validatePortableProgram(program: Program, checks: string[]) {
  validateProgramHeader(program, checks);
  const used = new Set<string>();
  function block(body: Step[], path: string, depth: number) {
    need(depth <= 8 && Array.isArray(body) && body.length, path, "expected nonempty block within depth 8");
    body.forEach((step, i) => {
      const p = `${path}[${i}]`;
      object(step, p);
      id(step.id, `${p}.id`);
      need(step.id !== "item" && !used.has(step.id), `${p}.id`, "duplicate or reserved id");
      used.add(step.id);
      need(typeof step.op === "string" && Object.hasOwn(stepFields, step.op), `${p}.op`, "unknown step");
      for (const field of stepFields[step.op].split(" ")) need(Object.hasOwn(step, field), `${p}.${field}`, "missing field");
      if (step.op === "check") need(checks.includes(step.ref), `${p}.ref`, "unknown check");
      if (step.op === "if") { block(step.then, `${p}.then`, depth + 1); block(step.else, `${p}.else`, depth + 1); }
      if (step.op === "map" || step.op === "repeat") block(step.body, `${p}.body`, depth + 1);
      if (step.op === "parallel") {
        const branches = entries(step.branches, `${p}.branches`);
        need(branches.length, `${p}.branches`, "expected branches");
        for (const [key, branch] of branches) block(branch, `${p}.branches.${key}`, depth + 1);
      }
    });
  }
  block(program.body, "$.body", 1);
}

/** Validate the program fields and references retained in portable documents. */
export function validateProgramHeader(program: Program, checks: readonly string[], trial = false) {
  const final = "program $.final";
  const gap = !trial && !checks.length ? "no fixed checks declared; report missing evidence if none apply; " : "";
  const expected = trial ? "use [] for read-only dynamic_eval; no dispatch or preparation" :
    gap + "use a nonempty array of check keys from bindings.checks; each needs an existing fixed project entry (not a report)";
  need(program && typeof program === "object" && !Array.isArray(program), "program $", "expected object encoded once in draft.program");
  need(Object.hasOwn(program, "final"), final, `missing field; ${expected}`);
  need(Array.isArray(program.final), final, `not an array; ${expected}`);
  need(trial ? !program.final.length : program.final.length, final, `${trial ? "nonempty trial final" : "empty final"}; ${expected}`);
  program.final.forEach((key, i) => need(typeof key === "string" && checks.includes(key), `${final}[${i}]`, `unknown reference; ${expected}`));
  shape(program, "$", ["v", "limits", "body", "final"], trial ? [] : ["channels"]);
  need(program.v === 1, "$.v");
  const { limits } = program;
  shape(limits, "$.limits", ["steps", "parallel", "attempts", "seconds"], ["fills"]);
  count(limits.steps, "$.limits.steps", 256);
  count(limits.parallel, "$.limits.parallel");
  count(limits.attempts, "$.limits.attempts");
  count(limits.seconds, "$.limits.seconds");
  if (limits.fills !== undefined) count(limits.fills, "$.limits.fills", 256);
  need(Array.isArray(program.body) && program.body.length, "$.body", "expected nonempty block within depth 8");
}
