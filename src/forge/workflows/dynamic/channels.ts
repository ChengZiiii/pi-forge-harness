import { isDeepStrictEqual } from "node:util";
import { count, need, shape, validateValue } from "./data.js";
import { routeGroup } from "./channel-core.js";
import type { Preview } from "./program.js";
import type { EngineState } from "./engine.js";

export type { Channel, Emit, Consume } from "./data.js";
export * from "./channel-core.js";

// Revalidate durable queue identity before any recovered intent can be sent.
export function checkChannels(preview: Preview, engine: EngineState) {
  if (!preview.program.channels) return;
  need(engine?.channels, "channel checkpoint");
  shape(engine.channels, "channels", Object.keys(preview.program.channels));
  for (const { step, path } of Object.values(preview.pools!)) {
    const key = step.channel, c = preview.program.channels[key], q = engine.channels[key];
    const total = q.queue.length + q.claims.length + q.completed.length;
    const ids = [...q.completed, ...q.waiting, ...q.queue.map(i => i.itemId), ...q.claims.map(i => i.itemId)];
    need(q.queue.length <= c.capacity && ids.length <= step.max && new Set(ids).size === ids.length &&
      q.closed.every(id => preview.producers![key].includes(id)) && new Set(q.claims.map(i => i.lane)).size === q.claims.length,
      key, "invalid channel checkpoint");
    if (q.target !== undefined) count(q.target, key, step.parallel);
    for (const [index, item] of q.queue.entries()) {
      need(item.seq === total - q.queue.length + index, key, "invalid queue order");
      validateValue(item.value, c.type, preview.bindings, key);
    }
    for (const claim of q.claims) {
      validateValue(claim.value, c.type, preview.bindings, key);
      const instance = engine.instances[JSON.stringify([engine.runId, engine.revision, `${path}/${claim.seq}`])];
      const intent = instance?.intent;
      need(claim.claimEpoch === engine.ownerEpoch && claim.group === routeGroup(step, claim.value) &&
        Number.isSafeInteger(claim.lane) && claim.lane >= 0 && claim.lane < step.parallel &&
        intent?.lease?.itemId === claim.itemId && intent.lease.lane === claim.lane && intent.lease.channel === key &&
        intent.lease.claimEpoch === claim.claimEpoch && intent.step.op === "stage" && intent.step.group === claim.group &&
        isDeepStrictEqual(intent.args.item, claim.value), key, "unverified channel claim");
    }
  }
}
