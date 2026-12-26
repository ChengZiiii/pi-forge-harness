import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { parseProgram, parseResult, type Bindings, type Group, type ValueType } from "../src/forge/workflows/dynamic/program.js";

// design §2 and §6, kept inline so the test survives archival.
const example = `{
  "v":1,"limits":{"steps":64,"parallel":2,"attempts":32,"seconds":1800},
  "body":[
    {"id":"s","op":"stage","mode":"solo","group":"scan","args":{}},
    {"id":"rows","op":"map","over":"s.items","max":4,"parallel":2,"body":[
      {"id":"i","op":"stage","mode":"swarm","group":"inspect","args":{"module":"item"}},
      {"id":"r","op":"stage","mode":"crew","group":"review","args":{"finding":"i"}},
      {"id":"result","op":"if","test":"r.ok","then":[
        {"id":"pass","op":"check","ref":"moduleGate"}
      ],"else":[
        {"id":"fix","op":"repeat","max":2,"body":[
          {"id":"patch","op":"stage","mode":"solo","group":"repair","args":{"module":"item"}},
          {"id":"gate","op":"check","ref":"moduleGate"}
        ],"until":"gate.ok"}
      ]}
    ]}
  ],"final":["suite"]
}
`;
const hole = `{"v":1,"limits":{"steps":32,"parallel":1,"attempts":16,"seconds":600,"fills":2},"body":[
  {"id":"survey","op":"stage","mode":"solo","group":"surveyGroup","args":{}},
  {"op":"hole","id":"next","inputs":{"report":"survey"},"returns":"bool","groups":["reviewGroup"],"checks":[],"maxSteps":12,"maxFills":2}
],"final":["suite"]}
`;

function group(mode: Group["mode"], inputs: Group["inputs"], output: ValueType): Group {
  return { mode, inputs, result: "job", tasks: { job: { role: "reader", description: "inspect", acceptance: ["receipt"],
    attempts: 1, dependencies: [], resources: [], output, ...(mode === "crew" ? { wave: 1 } : {}),
    ...(inputs.module ? { moduleArg: "module" } : {}) } } };
}
const finding: ValueType = { record: { summary: "string" } };
const gate = { entry: "scripts/check.mjs", args: ["module"], cwd: ".", timeout: 10, artifacts: ["report"] };
const bindings: Bindings = {
  roles: ["reader"], modules: { api: ["src/api"], ui: ["src/ui"] }, inputs: {},
  questions: { proceed: { prompt: "continue?", answer: "bool" } },
  artifacts: { report: "out/report", audit: "out/audit" },
  checks: { moduleGate: gate, suite: { ...gate, args: ["suite"], artifacts: ["audit"] } },
  groups: {
    scan: group("solo", {}, { record: { items: { list: "module", max: 4 } } }),
    inspect: group("swarm", { module: "module" }, finding), review: group("crew", { finding }, { record: { ok: "bool" } }),
    repair: group("solo", { module: "module" }, finding), surveyGroup: group("solo", {}, "string"), reviewGroup: group("solo", { report: "string" }, "bool"),
  },
};
const table = JSON.stringify(bindings);
const preview = (raw: string) => parseProgram(raw, table);
it("previews the published Dynamic guide and README examples with frozen bindings", () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const blocks = (text: string) => Array.from(text.matchAll(/^```json\n([\s\S]*?)^```$/gm), m => m[1]);
  const manifest = JSON.parse(read("package.json"));
  expect(manifest.files).toContain("skills/");
  expect(manifest.pi.skills).toContain("./skills");
  const guide = read("skills/dynamic-workflow/SKILL.md");
  expect(guide).toMatch(/^---\nname: dynamic-workflow\ndescription: .+\n---\n/);
  const examples = blocks(guide);
  expect(examples).toHaveLength(3);
  expect(preview(examples[0]).bounds).toEqual({ steps: 15, attempts: 14, fills: 0 });
  const reserved = preview(examples[1]);
  expect(reserved.program).toEqual(preview(hole).program);
  // Check the documented answer shape and its stage in the equivalent lexical scope.
  const answer = JSON.parse(examples[2]);
  expect(answer).toEqual({ body: [{ id: "r", op: "stage", mode: "solo", group: "reviewGroup", args: { report: "report" } }], return: "r" });
  const expanded = { ...reserved.program, body: [{ ...reserved.program.body[0], id: "report" }, ...answer.body] };
  expect(preview(JSON.stringify(expanded)).nodes[answer.return].type).toBe("bool");
  const section = read("README.md").split("### Dynamic workflow v1 (development)")[1].split("\n### ")[0];
  const minimal = blocks(section);
  expect(minimal).toHaveLength(1);
  expect(preview(minimal[0]).bounds).toEqual({ steps: 2, attempts: 2, fills: 0 });
});

const original = JSON.parse(example);
const check = { id: "ok", op: "check", ref: "suite" };
const ask = { id: "a", op: "ask", ref: "proceed" };
const program = (body: unknown[], limits = original.limits) => JSON.stringify({ ...original, body, limits });

it("previews both designs without executing tasks or check entries", () => {
  const p = preview(example);
  expect(p.bounds).toEqual({ steps: 35, attempts: 26, fills: 0 });
  expect(p.nodes.fix).toMatchObject({ steps: 5, attempts: 4 });
  expect(Object.isFrozen(p.bindings.groups.scan.tasks.job)).toBe(true);
  expect(preview(hole).bounds).toEqual({ steps: 15, attempts: 16, fills: 2 });
  expect(preview(program([{ op: "parallel", id: "both", branches: { a: [ask], b: [check] } }])).nodes.both.type)
    .toEqual({ record: { a: "bool", b: { record: { ok: "bool" } } } });
});
it.each([
  [example.replace('"v":1', String.raw`"v":1,"\u0076":1`), "$.v"],
  [example.replace('"v":1', '"v":2'), "$.v"],
  [example.replace('"v":1', '"v":1,"__proto__":{}'), "$.__proto__"],
  [example.replace("1800", "1e500"), "$.limits.seconds"],
  [program([ask, ask]), "body[1].id"], [program([{ ...ask, op: "script" }]), "body[0].op"],
  [program([{ ...check, command: "run" }]), "body[0].command"], [program([{ ...ask, role: "other" }]), "body[0].role"],
  [example.replace('"item"', '"s"'), "args.module"], [example.replace('"item"', '"r.ok"'), "args.module"],
  [example.replace('"r.ok"', '"i"'), ".test"], [example.replace('"gate.ok"', '"r.ok"'), ".until"],
  [program([{ op: "parallel", id: "both", branches: { a: [ask], b: [{ op: "if", id: "b", test: "a", then: [check], else: [ask] }] } }]), "branches.b[0].test"],
  [program([check]).replace('["suite"]', '[]'), "$.final"], [hole.replace('"next"', '"next","author":"reader"'), ".author"],
])("rejects invalid program %# before publishing", (raw, path) => {
  const publish = vi.fn();
  expect(() => publish(preview(raw))).toThrow(path);
  expect(publish).not.toHaveBeenCalled();
});
it("rejects bad graphs, waves, role and resource mappings", () => {
  const b = structuredClone(bindings);
  const invalid = (path: string) => expect(() => parseProgram(example, JSON.stringify(b))).toThrow(path);
  const job = b.groups.inspect.tasks.job;
  job.dependencies.push("job"); invalid("cycle"); job.dependencies.pop();
  job.role = "other"; invalid("job.role"); job.role = "reader";
  b.groups.review.tasks.job.wave = 2; invalid("job.wave"); b.groups.review.tasks.job.wave = 1;
  b.modules.api = ["../outside"]; invalid("modules.api"); b.modules.api = ["src/api"];
  job.attempts = 2 ** 52;
  expect(() => parseProgram(example.replace('"attempts":32', `"attempts":${Number.MAX_SAFE_INTEGER}`), JSON.stringify(b))).toThrow("attempts overflow");
});
it("accepts exact limits and rejects one over including final", () => {
  const exact = example.replace('"steps":64', '"steps":35').replace('"attempts":32', '"attempts":26');
  expect(preview(exact).bounds.steps).toBe(35);
  expect(() => preview(exact.replace("35", "34"))).toThrow("$.final");
  expect(() => preview(exact.replace("26", "25"))).toThrow("$.final");
  const padded = example.padEnd(65536);
  expect(preview(padded).program.v).toBe(1);
  expect(() => preview(padded + " ")).toThrow("64 KiB");
  let nested: unknown = check;
  for (let i = 1; i <= 8; i++) {
    nested = { id: `p${i}`, op: "parallel", branches: { left: [nested] } };
    if (i === 7) expect(preview(program([nested])).bounds.steps).toBe(9);
  }
  expect(() => preview(program([nested]))).toThrow("depth");
  const loop = { op: "repeat", id: "again", body: [ask], max: 8, until: "a" };
  expect(preview(program([loop])).bounds.steps).toBe(10);
  expect(() => preview(program([{ ...loop, max: 9 }]))).toThrow(".max");
});
it("validates entire result before publication; script text remains data", () => {
  const p = preview(example), publish = vi.fn();
  const batch = (items: unknown[]) => publish(parseResult(JSON.stringify({ items }), p.nodes.s.type, p.bindings));
  for (const items of [["api", "unknown"], ["ui", 1], Array(5).fill("api")]) expect(() => batch(items)).toThrow("items");
  expect(publish).not.toHaveBeenCalled();
  batch(["api", "ui", "api", "ui"]);
  expect(publish).toHaveBeenCalledOnce();
  expect(parseResult('"script()"', "string", p.bindings)).toBe("script()");
});
