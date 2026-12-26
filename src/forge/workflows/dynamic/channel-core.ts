import { isDeepStrictEqual } from "node:util";
import { count, entries, get, need, object, shape, validateType,
  type Channel, type Emit, type Consume, type Bindings, type Fields, type Program, type ValueType } from "./data.js";

// One pool per channel; its lanes compete for the same FIFO. Group membership and
// role/model bindings live only in the trusted source, never in the payload.
export function channelTopology(channels: Fields<Channel> = {}, limits: Program["limits"], bindings: Bindings) {
  const pools = new Map<string, Consume>();
  const producers = new Map<string, string[]>();
  const sizes = new Map<string, number>();
  for (const [key, c] of entries(channels, "$.channels")) {
    const p = `$.channels.${key}`;
    shape(c, p, ["type", "capacity", "maxItems"]);
    validateType(c.type, `${p}.type`);
    count(c.maxItems, `${p}.maxItems`, Math.min(limits.steps, limits.attempts));
    count(c.capacity, `${p}.capacity`, c.maxItems);
    producers.set(key, []);
  }
  function produce(key: string, source: string, n: number) {
    producers.get(key)!.push(source);
    sizes.set(key, (sizes.get(key) ?? 0) + n);
  }
  function check(step: Emit | Consume, p: string, ref: (key: string, path: string) => ValueType) {
    const c = get(channels, step.channel, `${p}.channel`);
    if (step.op === "emit") {
      shape(step, p, ["id", "op", "channel", "value"], ["each"]);
      need(step.each === undefined || typeof step.each === "boolean", `${p}.each`);
      let value = ref(step.value, `${p}.value`), n = 1;
      if (step.each) {
        need(typeof value === "object" && "list" in value, `${p}.value`, "expected list");
        n = value.max;
        value = value.list;
      }
      need(isDeepStrictEqual(value, c.type), `${p}.value`, "wrong channel type");
      produce(step.channel, step.id, n);
      return { type: "int" as ValueType, attempts: 0, steps: n };
    }
    shape(step, p, ["id", "op", "channel", "parallel", "max"], ["routes", "group", "into"]);
    need(!pools.has(step.channel), `${p}.channel`, "duplicate pool");
    pools.set(step.channel, step);
    count(step.max, `${p}.max`, c.maxItems);
    count(step.parallel, `${p}.parallel`, limits.parallel);
    need((step.group === undefined) !== (step.routes === undefined), `${p}.routes`, "expected group or exhaustive routes");
    let output: ValueType | undefined, cost = 0;
    function bind(name: string, path: string) {
      const g = get(bindings.groups, name, path);
      need(isDeepStrictEqual(g.inputs, { item: c.type }), path, "expected matching item input");
      const type = g.tasks[g.result].output;
      need(output === undefined || isDeepStrictEqual(type, output), path, "inconsistent route output");
      output = type;
      cost = Math.max(cost, Object.values(g.tasks).reduce((n, t) => n + t.attempts, 0));
    }
    if (step.routes !== undefined) {
      const r = step.routes, q = `${p}.routes`;
      shape(r, q, ["field", "cases", "default"]);
      need(typeof c.type === "object" && "record" in c.type && get(c.type.record, r.field, `${q}.field`) === "string", `${q}.field`);
      object(r.cases, `${q}.cases`);
      bind(r.default, `${q}.default`);
      for (const [literal, name] of Object.entries(r.cases)) bind(name, `${q}.cases.${literal}`);
    } else bind(step.group!, `${p}.group`);
    if (step.into !== undefined) {
      const dest = get(channels, step.into, `${p}.into`);
      need(isDeepStrictEqual(dest.type, output), `${p}.into`, "wrong downstream type");
      producers.get(step.into)!.push(step.id);
    }
    // The aggregate is a count, not an unbounded array of Worker responses.
    return { type: "int" as ValueType, attempts: cost * step.max, steps: 1 + step.max };
  }
  function finish() {
    const visiting = new Set<string>(), done = new Set<string>();
    function size(key: string): number {
      const p = `$.channels.${key}`;
      if (done.has(key)) return sizes.get(key)!;
      need(!visiting.has(key), p, "channel cycle");
      visiting.add(key);
      const pool = pools.get(key);
      need(pool && producers.get(key)!.length, p, "expected producers and consumer pool");
      let n = sizes.get(key) ?? 0;
      for (const upstream of pools.values()) if (upstream.into === key) n += size(upstream.channel);
      need(n <= pool.max, `${p}.maxItems`, `production exceeds ${pool.id}.max`);
      visiting.delete(key);
      done.add(key);
      sizes.set(key, n);
      return n;
    }
    for (const key of producers.keys()) size(key);
    return Object.fromEntries(producers);
  }
  return { check, finish };
}

export function routeGroup(step: Consume, value: unknown) {
  const r = step.routes;
  if (!r) return step.group!;
  object(value, "channel item");
  const literal = value[r.field];
  need(typeof literal === "string", `channel item.${r.field}`, "expected string route value");
  return Object.hasOwn(r.cases, literal) ? r.cases[literal] : r.default;
}

// Only mutate a transition-local copy. Waiting producers keep their payload in
// the original accepted instance; waiting never reserves a Worker or a seat.
type Item = { itemId: string; seq: number; value: unknown };
export type Claim = Item & { lane: number; group: string; claimEpoch: number };
export type ChannelState = {
  queue: Item[]; waiting: string[]; claims: Claim[]; completed: string[]; closed: string[];
  cursor: number; target?: number;
};
export function newChannel(): ChannelState {
  return { queue: [], waiting: [], claims: [], completed: [], closed: [], cursor: 0 };
}
export function offer(q: ChannelState, c: Channel, itemId: string, value: unknown) {
  if (q.completed.includes(itemId) || q.claims.some(i => i.itemId === itemId) || q.queue.some(i => i.itemId === itemId)) return true;
  const seq = q.completed.length + q.claims.length + q.queue.length;
  if (!q.waiting.includes(itemId)) {
    need(seq + q.waiting.length < c.maxItems, itemId, "channel limit exceeded");
    q.waiting.push(itemId);
  }
  if (q.waiting[0] !== itemId || q.queue.length >= c.capacity) return false;
  q.waiting.shift();
  q.queue.push({ itemId, seq, value });
  return true;
}
export function resizePool(q: ChannelState, pool: Consume, target: number, runLimit: number, seats: number) {
  count(target, pool.id, Math.min(pool.parallel, runLimit, seats));
  q.target = target;
}
export function claimNext(q: ChannelState, pool: Consume, epoch: number, seats: number): Claim | undefined {
  const width = Math.min(q.target ?? pool.parallel, pool.parallel, seats, pool.max);
  if (!q.queue.length || q.claims.length >= width) return;
  need(q.completed.length + q.claims.length < pool.max, pool.id, "pool limit exceeded");
  // Shrinking does not kill claims in lanes above the new width. Count only
  // lanes available inside the new width when searching, and never spin if
  // every eligible lane is still occupied.
  let lane = -1;
  for (let offset = 0; offset < width; offset++) {
    const candidate = (q.cursor + offset) % width;
    if (!q.claims.some(c => c.lane === candidate)) { lane = candidate; break; }
  }
  if (lane < 0) return;
  q.cursor = (lane + 1) % width;
  const item = q.queue.shift()!;
  const claim = { ...item, lane, group: routeGroup(pool, item.value), claimEpoch: epoch };
  q.claims.push(claim);
  return claim;
}
export function completeClaim(q: ChannelState, itemId: string, epoch: number) {
  const index = q.claims.findIndex(i => i.itemId === itemId && i.claimEpoch === epoch);
  if (index < 0) return false;
  q.claims.splice(index, 1);
  q.completed.push(itemId);
  return true;
}
export function drained(q: ChannelState, producers: string[]) {
  return !q.queue.length && !q.waiting.length && !q.claims.length && producers.every(id => q.closed.includes(id));
}
