import { expect, it } from "vitest";
import { parseProgram } from "../src/forge/workflows/dynamic/program.js";
import { advanceEngine, type EngineState } from "../src/forge/workflows/dynamic/engine.js";
import { checkChannels } from "../src/forge/workflows/dynamic/channels.js";
import { childLedger } from "../src/forge/workflows/dynamic/dispatch.js";
import { verifyClaimRecovery, type Journal } from "../src/forge/workflows/dynamic/recovery.js";
import { digest } from "../src/forge/workflows/dynamic/store.js";
import { fixture } from "./dynamic-store-fixture.js";
import { channelTopology, claimNext, completeClaim, drained, newChannel, offer, resizePool,
  routeGroup, type Consume } from "../src/forge/workflows/dynamic/channels.js";
import type { Bindings, ValueType } from "../src/forge/workflows/dynamic/data.js";

const type: ValueType = { record: { kind: "string" } };
const channel = { type, capacity: 1, maxItems: 4 };
const pool: Consume = { id: "review", op: "consume", channel: "work", parallel: 2, max: 4,
  routes: { field: "kind", cases: { fast: "fast" }, default: "slow" } };
const group = { mode: "solo" as const, inputs: { item: type }, result: "result", tasks: {
  result: { role: "reviewer", description: "review", acceptance: ["ok"], attempts: 1, dependencies: [], resources: [], output: "bool" as ValueType },
} };
const bindings: Bindings = { roles: ["reviewer"], modules: {}, inputs: {}, groups: { fast: group, slow: group }, questions: {}, artifacts: {}, checks: {} };
const limits = { steps: 16, attempts: 16, parallel: 2, seconds: 60 };
const source = { ...bindings, checks: { suite: { entry: "verify.mjs", args: [], artifacts: [], timeout: 10, cwd: "." } },
  inputs: { src: { type: { list: type, max: 4 }, value: [{ kind: "fast" }, { kind: "fast" }, { kind: "slow" }] } } };
const program = { v: 1, limits, channels: { work: channel }, body: [
  { id: "send", op: "emit", value: "src", channel: "work", each: true }, pool], final: ["suite"] };

it("drains serial batches with one actual seat; duplicate delivery cannot replay a claim", () => {
  const preview = parseProgram(JSON.stringify(program), JSON.stringify(source));
  const start: EngineState = { runId: "root", revision: 1, ownerEpoch: 1, instances: {} };
  let next = advanceEngine(preview, start, undefined, { seats: 1 });
  expect(next.state.channels?.work.waiting).toHaveLength(1);
  for (const group of ["fast", "fast", "slow"]) {
    checkChannels(preview, next.state);
    expect(next.ready).toHaveLength(1);
    const [i] = next.ready;
    expect(i.step).toMatchObject({ op: "stage", group });
    expect(i.lease?.lane).toBe(0);
    const event = { ...i, kind: "stage", stopped: true, accepted: true, raw: "true", evidence: "proof" } as const;
    next = advanceEngine(preview, JSON.parse(JSON.stringify(next.state)), event, { seats: 1 });
    expect(advanceEngine(preview, next.state, event, { seats: 1 }).ready).toHaveLength(0);
  }
  expect(next.ready[0].step.op).toBe("check");
  expect(next.state.channels?.work.completed).toHaveLength(3);
});

it("rejects whole candidates on type, role, capacity and non-exhaustive routes", () => {
  const invalid = (p: unknown, b: unknown = source) => expect(() => parseProgram(JSON.stringify(p), JSON.stringify(b))).toThrow();
  invalid({ ...program, channels: { work: { ...channel, capacity: 5 } } });
  invalid({ ...program, channels: { work: { ...channel, type: "bool" } } });
  invalid({ ...program, body: [program.body[0], { ...pool, routes: { field: "kind", cases: {} } }] });
  invalid(program, { ...source, roles: [] });
});

it("checks frozen groups, typed routes, downstream type and cycles", () => {
  const topology = channelTopology({ work: channel }, limits, bindings);
  topology.check({ id: "emit", op: "emit", channel: "work", value: "src" }, "emit", () => type);
  expect(topology.check(pool, "pool", () => type).attempts).toBe(4);
  expect(topology.finish()).toEqual({ work: ["emit"] });
  expect(() => channelTopology({ work: channel }, limits, bindings).check({ ...pool,
    routes: { ...pool.routes!, default: "unknown" } }, "pool", () => type)).toThrow();
  expect(() => channelTopology({ work: channel }, limits, bindings).check({ ...pool,
    into: "work" }, "pool", () => type)).toThrow();
  expect(routeGroup(pool, { kind: "toString" })).toBe("slow");
});

it("applies FIFO backpressure, fair lanes, idempotence and terminal closure", () => {
  const q = newChannel();
  expect(offer(q, channel, "a", { kind: "fast" })).toBe(true);
  expect(offer(q, channel, "b", { kind: "other" })).toBe(false);
  expect(offer(q, channel, "c", { kind: "fast" })).toBe(false);
  expect(claimNext(q, pool, 1, 2)).toMatchObject({ itemId: "a", lane: 0, group: "fast" });
  expect(offer(q, channel, "c", { kind: "fast" })).toBe(false);
  expect(offer(q, channel, "b", { kind: "other" })).toBe(true);
  expect(claimNext(q, pool, 1, 2)).toMatchObject({ itemId: "b", lane: 1, group: "slow" });
  expect(completeClaim(q, "a", 1)).toBe(true);
  expect(completeClaim(q, "a", 1)).toBe(false);
  expect(offer(q, channel, "a", { kind: "fast" })).toBe(true);
  expect(offer(q, channel, "c", { kind: "fast" })).toBe(true);
  expect(claimNext(q, pool, 1, 2)).toMatchObject({ itemId: "c", lane: 0 });
  q.closed.push("producer");
  expect(drained(q, ["producer"])).toBe(false);
  completeClaim(q, "b", 1); completeClaim(q, "c", 1);
  expect(drained(q, ["producer"])).toBe(true);
});

it("shrinks without killing in-flight claims, restores but never expands", () => {
  const q = newChannel();
  offer(q, channel, "a", { kind: "fast" });
  claimNext(q, pool, 2, 2);
  resizePool(q, pool, 1, 2, 2);
  offer(q, channel, "b", { kind: "fast" });
  expect(claimNext(q, pool, 2, 2)).toBeUndefined();
  completeClaim(q, "a", 2);
  expect(claimNext(q, pool, 2, 2)?.itemId).toBe("b");
  expect(completeClaim(q, "b", 1)).toBe(false);
  resizePool(q, pool, 2, 2, 2);
  expect(() => resizePool(q, pool, 3, 2, 2)).toThrow();
});

it("portable7 gap6 persists an in-flight claim and journal across recovery", () => {
  const preview = parseProgram(JSON.stringify(program), JSON.stringify(source));
  const started = advanceEngine(preview, { runId: "root", revision: 1, ownerEpoch: 1, instances: {} }, undefined, { seats: 1 });
  const intent = started.ready[0];
  const paused = advanceEngine(preview, structuredClone(started.state), undefined, { paused: true, seats: 1 });
  const child = childLedger("child", digest(intent.requestId), group, {}, intent.args, 1);
  child.tasks[0].attempts.push({ number: 1, callId: "call", status: "running" });
  const journal: Journal = { instances: [], attempts: [{ id: "call", instance: intent.key, dispatch: "call", sent: true, resumed: false }] };
  const f = fixture();
  f.create();
  const initial = f.store.read("a").state;
  const recovery = { ...initial, ...journal, engine: paused.state, children: { [intent.key]: child } };
  expect(f.store.commit("a", 1, "portable7-claim", { key: intent.key }, state => { Object.assign(state, recovery); })).toBe(true);
  const reopened = f.restart();
  const persisted = reopened.read("a").state as typeof recovery;
  expect(persisted.engine.channels!.work.claims).toEqual(paused.state.channels!.work.claims);
  expect(persisted.attempts).toEqual(journal.attempts);
  expect(() => verifyClaimRecovery(persisted)).toThrow(/verify channel submission and stop/);
});

it("gap6 retains an in-flight claim across pause and blocks unverified interrupted dispatch on recovery", () => {
  const preview = parseProgram(JSON.stringify(program), JSON.stringify(source));
  const started = advanceEngine(preview, { runId: "root", revision: 1, ownerEpoch: 1, instances: {} }, undefined, { seats: 1 });
  const intent = started.ready[0];
  const paused = advanceEngine(preview, structuredClone(started.state), undefined, { paused: true, seats: 1 });
  expect(paused.ready).toEqual([]);
  expect(paused.state.channels!.work.claims).toEqual(started.state.channels!.work.claims);
  const child = childLedger("child", digest(intent.requestId), group, {}, intent.args, 1);
  child.tasks[0].attempts.push({ number: 1, callId: "call", status: "running" });
  const journal: Journal = { instances: [], attempts: [{ id: "call", instance: intent.key, dispatch: "call", sent: true, resumed: false }] };
  const recovery = { ...journal, engine: paused.state, children: { [intent.key]: child } };
  expect(() => verifyClaimRecovery(structuredClone(recovery))).toThrow(/verify channel submission and stop/);
  expect(() => verifyClaimRecovery(structuredClone(recovery))).toThrow(/verify channel submission and stop/);
  const event = { ...intent, kind: "stage", stopped: true, accepted: true, raw: "true", evidence: "proof" } as const;
  const settledWhilePaused = advanceEngine(preview, paused.state, event, { paused: true, seats: 1 });
  expect(settledWhilePaused.ready).toEqual([]);
  expect(settledWhilePaused.state.channels!.work.claims).toHaveLength(1);
  const resumed = advanceEngine(preview, settledWhilePaused.state, undefined, { seats: 1 });
  expect(resumed.state.channels!.work.completed).toHaveLength(1);
  expect(resumed.ready).toHaveLength(1);
  const late = advanceEngine(preview, resumed.state, event, { seats: 1 });
  expect(late.ready).toEqual([]);
  expect(late.state.channels!.work.completed).toHaveLength(1);
});

it("does not spin after shrinking while an eligible lane remains occupied", () => {
  const q = newChannel();
  offer(q, channel, "a", { kind: "fast" });
  claimNext(q, pool, 2, 2);
  offer(q, channel, "b", { kind: "fast" });
  claimNext(q, pool, 2, 2);
  completeClaim(q, "b", 2);
  resizePool(q, pool, 1, 2, 2);
  offer(q, channel, "c", { kind: "fast" });
  expect(claimNext(q, pool, 2, 2)).toBeUndefined();
});
