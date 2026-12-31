import { expect, it } from "vitest";
import { advanceEngine, type EngineState, type Intent } from "../src/forge/workflows/dynamic/engine.js";
import { emptyOverlay, requestFill, installFill } from "../src/forge/workflows/dynamic/hole.js";
import { parseProgram } from "../src/forge/workflows/dynamic/program.js";
import { previewRevision, successorReuse, type RevisionContext } from "../src/forge/workflows/dynamic/revision.js";

const bindings = JSON.stringify({ roles: ["reader"], inputs: {}, modules: {}, artifacts: {},
  questions: { confirm: { prompt: "continue?", answer: "bool" } },
  groups: { readers: { mode: "solo", inputs: {}, result: "job", tasks: { job: { role: "reader", description: "inspect",
    acceptance: ["receipt"], attempts: 1, dependencies: [], resources: [], output: "bool" } } } },
  checks: { suite: { entry: "suite", args: [], cwd: ".", timeout: 10, artifacts: [] } } });
const program = (body: object[]) => JSON.stringify({ v: 1, limits: { steps: 32, parallel: 1, attempts: 32, seconds: 600, fills: 3 }, body, final: ["suite"] });
const stage = { id: "read", op: "stage", mode: "solo", group: "readers", args: {} };
const hole = { op: "hole", id: "first", inputs: {}, returns: "bool", groups: ["readers"], checks: [], maxSteps: 5, maxFills: 2 };
const state = (): EngineState => ({ runId: "next", revision: 2, ownerEpoch: 1, instances: {} });

it("restores nested fills alongside an independent ask and keeps final mandatory", () => {
  const preview = parseProgram(program([{ op: "parallel", id: "both", branches: {
    left: [hole], right: [{ op: "ask", ref: "confirm", id: "question" }] } }]), bindings);
  const fills = { project: "p", session: "s", overlay: emptyOverlay() };
  const start = advanceEngine(preview, state(), undefined, { fills });
  const [first, ask] = start.ready;
  function install(i: Intent, step: { id: string }) {
    const site = i.site!;
    const request = requestFill(fills.overlay, site, i.requestId, 10, () => {})!;
    installFill(preview, fills.overlay, site, request, JSON.stringify({ body: [step], return: step.id }), 1, () => true);
  }
  install(first, { ...hole, id: "tail", maxSteps: 1, maxFills: 1 } as typeof hole);
  const nested = advanceEngine(preview, structuredClone(start.state), { ...ask, kind: "answer", trusted: true, evidence: "decision", raw: "false" }, { fills });
  expect(nested.ready.map(i => i.site?.staticSiteId)).toEqual(["first/tail"]);
  install(nested.ready[0], stage);
  const work = advanceEngine(preview, nested.state, undefined, { fills: structuredClone(fills) });
  expect(work.ready.map(i => i.step.id)).toEqual(["read"]);
  const final = advanceEngine(preview, work.state, { ...work.ready[0], kind: "stage", stopped: true, accepted: true, evidence: "receipt", raw: "true" }, { fills });
  expect(final.complete).toBe(false);
  expect(final.ready.map(i => i.path)).toEqual(["final/0"]);
  expect(advanceEngine(preview, final.state, { ...final.ready[0], kind: "check", exitCode: 0, stopped: true, evidence: "pass" }, { fills }).result).toEqual({ left: true, right: false });
});

it("accepts an independent fill in a program with a separate Channel", () => {
  const b = JSON.parse(bindings);
  b.inputs = { src: { type: "bool", value: true } };
  b.groups.consumer = { ...b.groups.readers, inputs: { item: "bool" } };
  const body = [hole, { id: "send", op: "emit", channel: "work", value: "src" },
    { id: "consume", op: "consume", channel: "work", parallel: 1, max: 1, group: "consumer" }];
  const preview = parseProgram(JSON.stringify({ v: 1, limits: { steps: 32, parallel: 1, attempts: 32, seconds: 600, fills: 3 }, channels: { work: { type: "bool", capacity: 1, maxItems: 1 } }, body, final: ["suite"] }), JSON.stringify(b));
  const fills = { project: "p", session: "s", overlay: emptyOverlay() };
  const started = advanceEngine(preview, state(), undefined, { fills });
  const first = started.ready.find(i => i.site)!;
  const req = requestFill(fills.overlay, first.site!, first.requestId, 10, () => {})!;
  expect(() => installFill(preview, fills.overlay, first.site!, req, JSON.stringify({ body: [stage], return: "read" }), 1, () => true)).not.toThrow();
});

it("seeds only revalidated successor stages and refuses stale evidence", () => {
  const key = { instance: "body/read", task: "job", input: "in", permission: "read", artifacts: "a", checks: "c", dependencies: [] };
  const raw = program([stage, { ...stage, id: "retry" }]);
  const ctx: RevisionContext = { predecessor: "old", original: parseProgram(program([stage]), bindings),
    spent: { steps: 1, attempts: 1, milliseconds: 10, fills: 0 }, results: [{ ...key, status: "accepted", receipt: "proof" }],
    project: () => [key, { ...key, instance: "body/retry", dependencies: [key.instance] }], withinBasis: () => true,
    revalidate: () => true, residual: () => ({ steps: 2, attempts: 2, fills: 0 }) };
  const diff = previewRevision(ctx, raw, bindings);
  const reuse = successorReuse(ctx, diff, raw, bindings, () => "false");
  const preview = parseProgram(raw, bindings);
  const next = advanceEngine(preview, state(), undefined, { reuse });
  expect(next.ready.map(i => i.path)).toEqual(["body/retry"]);
  expect(Object.values(next.state.instances)[0]).toMatchObject({ value: false, evidence: "proof" });
  ctx.revalidate = () => false;
  expect(() => successorReuse(ctx, diff, raw, bindings, () => "true")).toThrow();
  expect(advanceEngine(preview, state(), undefined, { reuse }).ready).toEqual([]);
});
