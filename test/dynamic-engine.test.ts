import { expect, it } from "vitest";
import { advanceEngine, type EngineControl, type EngineState, type Intent, type Settlement } from "../src/forge/workflows/dynamic/engine.js";
import { parseProgram, type ValueType } from "../src/forge/workflows/dynamic/program.js";

const ask = (id: string) => ({ id, op: "ask", ref: "confirm" });
const check = { id: "gate", op: "check", ref: "suite" };
const stage = (id: string, source: string) => ({ id, op: "stage", group: "job", mode: "solo", args: { input: source } });
const rows = { id: "rows", op: "map", over: "scan", max: 3, parallel: 2,
  body: [stage("inspect", "item"), stage("review", "inspect")] };
const pipeline = [ { id: "scan", op: "ask", ref: "list" }, rows ];
function driver(body: unknown[]) {
  const answer: ValueType = { list: "int", max: 4 };
  const preview = parseProgram(JSON.stringify({ v: 1, limits: { steps: 64, attempts: 32, seconds: 20, parallel: 2 }, body, final: ["suite"] }),
    JSON.stringify({ inputs: {}, modules: {}, roles: ["reader"], questions: {
      confirm: { prompt: "continue?", answer: "bool" }, list: { prompt: "items?", answer } },
      checks: { suite: { entry: "scripts/test.mjs", args: [], cwd: ".", timeout: 10, artifacts: ["report"] } },
      artifacts: { report: "out/report" }, groups: { job: { mode: "solo", inputs: { input: "int" }, result: "work",
        tasks: { work: { role: "reader", attempts: 1, description: "read", dependencies: [], acceptance: ["receipt"], resources: [], output: "int" } } } } }));
  let state: EngineState = { runId: "run", revision: 1, ownerEpoch: 1, instances: {} };
  return (event?: Settlement, control?: EngineControl, ownerEpoch = state.ownerEpoch) => {
    const transition = advanceEngine(preview, { ...state, ownerEpoch }, event, control);
    state = JSON.parse(JSON.stringify(transition.state));
    return transition;
  };
}
function answer(intent: Intent, value: unknown): Settlement {
  return { ...intent, kind: "answer", trusted: true, raw: JSON.stringify(value), evidence: "decision" };
}
function finish(intent: Intent, raw: string): Settlement {
  return { ...intent, kind: "stage", stopped: true, accepted: true, raw, evidence: "receipt" };
}
function exit(intent: Intent, exitCode: number): Settlement {
  return { ...intent, kind: "check", stopped: true, exitCode, evidence: "termination" };
}
it("reissues only the pending question, rejects stale answers and runs only the selected arm", () => {
  const tick = driver([ask("first"), { id: "branch", op: "if", test: "first", then: [ask("yes")], else: [ask("no")] }]);
  const old = tick().ready[0];
  const current = tick(undefined, {}, 2).ready[0];
  expect(tick(answer(old, true)).ready).toEqual([]);
  expect(tick({ ...answer(old, true), ownerEpoch: 2 }).ready).toEqual([]);
  const chosen = tick(answer(current, false));
  expect(chosen.ready.map(i => i.step.id)).toEqual(["no"]);
  expect(Object.values(chosen.state.instances).map(i => i.path)).not.toContain("body/branch/then/yes");
});
it("gap6 ignores a conflicting duplicate answer after selecting a branch", () => {
  const tick = driver([ask("first"), { id: "branch", op: "if", test: "first", then: [ask("yes")], else: [ask("no")] }]);
  const first = tick().ready[0];
  const chosen = tick(answer(first, true));
  expect(chosen.ready.map(i => i.step.id)).toEqual(["yes"]);
  const duplicate = tick(answer(first, false));
  expect(duplicate.ready).toEqual([]);
  expect(duplicate.state.instances[first.key].value).toBe(true);
  expect(Object.values(duplicate.state.instances).map(i => i.path)).not.toContain("body/branch/else/no");
});
it.each([0, 1])("distinguishes last-round success and exhaustion (exit %i)", code => {
  const tick = driver([{ id: "loop", op: "repeat", max: 2, body: [check], until: "gate.ok" }]);
  const second = tick(exit(tick().ready[0], 1)).ready[0];
  expect(second.path).toBe("body/loop/1/gate");
  const result = tick(exit(second, code));
  expect(result.complete).toBe(false);
  if (code) {
    expect(result.ready).toEqual([]);
    expect(Object.values(result.state.instances).find(i => i.path === "body/loop")?.reason).toContain("after 2 rounds");
  } else expect(tick(exit(result.ready[0], 0)).complete).toBe(true);
});
it("blocks unhandled nonzero checks", () => {
  const tick = driver([check, ask("later")]);
  const gate = tick().ready[0];
  expect(tick(exit(gate, 1)).state.instances[gate.key].state).toBe("blocked");
  expect(tick().ready).toEqual([]);
});
it.each([["wrong item", [1, false]], ["too long", [1, 2, 3, 4]]] as const)("rejects whole batch: %s", (_, value) => {
  const tick = driver(pipeline);
  const result = tick(answer(tick().ready[0], value));
  expect(result.ready).toEqual([]);
  expect(Object.values(result.state.instances).some(i => i.path.includes("rows/"))).toBe(false);
  expect(Object.values(result.state.instances).some(i => i.state === "blocked")).toBe(true);
});
it("empty join still needs a passing final", () => {
  const tick = driver(pipeline);
  const result = tick(answer(tick().ready[0], []));
  expect(result.ready.map(i => i.path)).toEqual(["final/0"]);
  expect(tick(exit(result.ready[0], 0)).result).toEqual([]);
});
it("pipelines duplicate items once and joins out-of-order receipts in input order", () => {
  const tick = driver(pipeline);
  const batch = tick(answer(tick().ready[0], [7, 7, 8]));
  expect(batch.ready).toHaveLength(2);
  const [a, b] = batch.ready;
  expect(a.key).not.toBe(b.key);
  const receipt = finish(b, "42");
  const reviewB = tick(receipt).ready[0];
  expect(reviewB.args.input).toBe(42);
  expect(tick(receipt).ready).toEqual([]);
  const c = tick(finish(reviewB, "20")).ready[0];
  expect(c.args.input).toBe(8);
  const reviewA = tick(finish(a, "1")).ready[0];
  const reviewC = tick(finish(c, "2")).ready[0];
  expect(tick(finish(reviewC, "30")).ready).toEqual([]);
  const final = tick(finish(reviewA, "10")).ready[0];
  expect(tick(exit(final, 0)).result).toEqual([10, 20, 30]);
  expect(tick(exit(final, 0)).ready).toEqual([]);
});
it("never publishes malformed worker output", () => {
  const tick = driver(pipeline);
  const task = tick(answer(tick().ready[0], [1])).ready[0];
  const result = tick(finish(task, '"1"'));
  expect(result.ready).toEqual([]);
  expect(result.state.instances[task.key].value).toBeUndefined();
  expect(result.state.instances[task.key].state).toBe("blocked");
});
it.each([true, false])("requires both named branches, cancellation=%s", cancel => {
  const tick = driver([{ id: "both", op: "parallel", branches: { left: [ask("a")], right: [ask("b")] } }]);
  const [a, b] = tick().ready;
  expect(tick(answer(b, false)).ready).toEqual([]);
  const result = tick(answer(a, true), { cancelledPaths: cancel ? ["body/both/left"] : [] });
  if (cancel) {
    expect(result.ready).toEqual([]);
    expect(tick(answer(a, true)).complete).toBe(false);
  } else expect(tick(exit(result.ready[0], 0)).result).toEqual({ left: true, right: false });
});
