import { expect, it, vi } from "vitest";
import { advanceEngine } from "../src/forge/workflows/dynamic/engine.js";
import { reviseDynamic, type DynamicHost } from "../src/forge/workflows/dynamic/entry.js";
import { parseProgram } from "../src/forge/workflows/dynamic/program.js";
import { revisionEntry, type RevisionFacts } from "../src/forge/workflows/dynamic/revision.js";

const body = Array.from({ length: 5 }, (_, i) => ({ op: "stage", id: `w${i + 1}`, group: `group${i}`, mode: "solo", args: {} }));
const program = JSON.stringify({ v: 1, limits: { steps: 7, attempts: 7, parallel: 1, seconds: 60 }, body, final: ["suite"] });
const bindings = (last: string) => JSON.stringify({ roles: ["reader"], inputs: {}, modules: {}, artifacts: {}, questions: {},
  groups: Object.fromEntries(body.map(({ group }, i) => [group, { mode: "solo", inputs: {}, result: "job", tasks: { job: {
    role: "reader", description: "inspect", acceptance: ["receipt"], attempts: 1, dependencies: [], resources: [], output: i === 4 ? last : "bool" } } }])),
  checks: { suite: { entry: "suite", args: [], cwd: ".", timeout: 10, artifacts: [] } } });
const draft = JSON.stringify({ program, bindings: bindings("string") });
function fixture() {
  const original = parseProgram(program, bindings("bool"));
  let old = advanceEngine(original, { runId: "old", revision: 1, ownerEpoch: 1, instances: {} });
  for (let i = 0; i < 5; i++) old = advanceEngine(original, old.state, { ...old.ready[0], kind: "stage", stopped: true,
    accepted: true, raw: i === 4 ? '"bad"' : 'true', evidence: `receipt${i}` });
  const facts: RevisionFacts = { predecessor: "old", seq: 6, original, engine: old.state, priorSteps: 0, fills: 0,
    budget: { v: 1, limitMs: 60000, elapsedMs: 10, last: 10, activeSince: null, maxAttempts: 7, charged: body.map(i => i.id) },
    failedPath: "body/w5", permission: "role", artifacts: "files", checks: "suite", authorized: () => true,
    verify: (path, evidence) => evidence === `receipt${Number(path.at(-1)) - 1}` };
  const host: DynamicHost = { isWorker: () => false, candidate: () => program,
    revise: (_, __, raw, b, review) => revisionEntry(() => facts, raw, b, review, prepare => {
      const next = prepare();
      return advanceEngine(next.diff.candidate, { runId: "new", revision: 2, ownerEpoch: 2, instances: {} }, undefined, { reuse: next.reuse });
    }) };
  const preview = reviseDynamic(host, "main", "old", draft) as { review: string };
  return { facts, host, apply: () => reviseDynamic(host, "main", "old", draft, preview.review) as ReturnType<typeof advanceEngine> };
}
it("revalidates W1–W4 and only emits W5, retaining mandatory final", () => {
  const next = fixture().apply();
  expect(Object.values(next.state.instances).filter(i => i.reused)).toHaveLength(4);
  expect(next.ready.map(i => i.path)).toEqual(["body/w5"]);
  const final = advanceEngine(parseProgram(program, bindings("string")), next.state, { ...next.ready[0], kind: "stage", stopped: true, accepted: true, evidence: "fixed", raw: '"ok"' });
  expect(final.ready.map(i => i.path)).toEqual(["final/0"]);
});
it("revalidates authority once per revision boundary", () => {
  const { facts, apply } = fixture();
  const authorized = vi.fn(() => true);
  facts.authorized = authorized;
  apply();
  expect(authorized).toHaveBeenCalledTimes(1);
});

it.each(["permission", "artifacts", "checks"] as const)("rejects stale %s on commit", field => {
  const { facts, apply } = fixture();
  facts[field] = "drift";
  expect(apply).toThrow();
});
it("blocks unverified evidence, revoked authority and child access", () => {
  const { facts, host, apply } = fixture();
  facts.verify = () => false;
  expect(apply).toThrow();
  facts.verify = () => true;
  facts.authorized = () => false;
  expect(apply).toThrow();
  host.isWorker = () => true;
  expect(apply).toThrow();
});
