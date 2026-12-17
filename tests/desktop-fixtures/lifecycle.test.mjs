import { test } from "node:test"
import assert from "node:assert/strict"
import { LifecycleManager } from "../src/lifecycle.ts"
import { started, stepStarted, terminal, stream } from "./helpers/host-fixtures.mjs"

// LifecycleManager contract (design D1/D3/D4/D5): one FIFO slot, correlation
// gates admission (no join ⇒ fail closed), terminal tombstones reject the same
// execution's queued work, admission retires the elder under the slot, and a
// single 10s close is idempotent and final. Pure module → fake backend.
// Sequencing notes (match the correlator): a SECOND execution.started zeroes
// the previous span's reliability, so same-key FIFO uses ONE started + N
// step.started; cross-key retire feeds the next started only AFTER the prior
// admit; a raw LifecycleManager needs onTerminal/onDeleted wired by hand.

function mkBackend() {
  return {
    calls: [],
    killCount: 0,
    alive: true,
    isAlive() { return this.alive },
    kill() { this.killCount++ },
    async call(tool, args) { this.calls.push([tool, args]); return { content: [] } },
  }
}
function mkHandle() {
  return { restarted: false, restartReason: "crash", invalidated: 0, invalidateTarget() { this.invalidated++; this.lifecycleActive = false } }
}
function wire(m) {
  m.correlator.onTerminal((n) => m.handleTerminal(n))
  m.correlator.onDeleted((n) => m.handleDeleted(n))
}
const obs = (m, evs) => { for (const e of evs) m.correlator.observe(e) }
const tick = () => new Promise((r) => setImmediate(r))
const S = "ses_L"

test("admit runs complete work, sets the active execution, lease is fresh", async () => {
  const m = new LifecycleManager(mkBackend())
  const h = mkHandle()
  m.ensureOwner(S, h)
  obs(m, [started("K1", S, 2), stepStarted("s3", S, 3, "m1")])
  const seen = []
  const r = await m.admit(S, "m1", async (lease) => { seen.push(lease.id); return "A" }, { queueTimeoutMs: 1000 })
  assert.equal(r, "A")
  assert.ok(seen[0] >= 1, "lease id assigned")
  assert.equal(m.owner(S).activeExecution, "K1")
  assert.equal(m.isTombstoned("K1"), false)
})

test("FIFO: same-span messages start only after the first settles", async () => {
  const m = new LifecycleManager(mkBackend())
  m.ensureOwner(S, mkHandle())
  // ONE started + two steps → both messages join the same key K1 (no second
  // started to zero the span).
  obs(m, stream(S, 2, 4, { 2: started("K1", S, 2), 3: stepStarted("a", S, 3, "m1"), 4: stepStarted("b", S, 4, "m2") }))
  const order = []
  let resolve1
  const p1 = m.admit(S, "m1", () => new Promise((r) => { order.push("start1"); resolve1 = () => { order.push("end1"); r("A") } }), { queueTimeoutMs: 1000 })
  const p2 = m.admit(S, "m2", async () => { order.push("start2"); return "B" }, { queueTimeoutMs: 1000 })
  await tick()
  assert.deepEqual(order, ["start1"], "second has not started while the first holds the slot")
  resolve1()
  assert.equal(await p1, "A")
  assert.equal(await p2, "B")
  assert.deepEqual(order, ["start1", "end1", "start2"])
})

test("admission retires the elder under the slot (end_session then new work)", async () => {
  const backend = mkBackend()
  const m = new LifecycleManager(backend)
  m.ensureOwner(S, mkHandle())
  obs(m, [started("K1", S, 2), stepStarted("a", S, 3, "m1")])
  const order = []
  await m.admit(S, "m1", async () => { order.push("w1") }, { queueTimeoutMs: 1000 })
  // Next execution only after the prior admit settles, so its key is distinct.
  obs(m, [started("K2", S, 4), stepStarted("b", S, 5, "m2")])
  await m.admit(S, "m2", async () => { order.push("w2") }, { queueTimeoutMs: 1000 })
  assert.deepEqual(order, ["w1", "w2"])
  assert.equal(backend.calls.length, 1, "one end_session for the retired elder")
  assert.equal(backend.calls[0][0], "end_session")
  assert.equal(m.isTombstoned("K1"), true, "retired elder tombstoned")
  assert.equal(m.owner(S).activeExecution, "K2")
})

test("owned terminal cleans only its execution; a later execution is unaffected", async () => {
  const backend = mkBackend()
  const m = new LifecycleManager(backend)
  m.ensureOwner(S, mkHandle())
  wire(m)
  obs(m, [started("K1", S, 2), stepStarted("a", S, 3, "m1")])
  await m.admit(S, "m1", async () => "A", { queueTimeoutMs: 1000 }) // active K1
  obs(m, [terminal("t1", S, 4, "succeeded")]) // closes the open K1 span
  await tick()
  assert.equal(m.isTombstoned("K1"), true)
  assert.equal(backend.calls.length, 1, "owned cleanup ran once")
  // New execution after the owned terminal.
  obs(m, [started("K2", S, 5), stepStarted("b", S, 6, "m2")])
  await m.admit(S, "m2", async () => "B", { queueTimeoutMs: 1000 })
  assert.equal(m.owner(S).activeExecution, "K2", "A2 starts fresh after A1 cleanup")
})

test("terminal tombstone rejects the same execution's queued work", async () => {
  const m = new LifecycleManager(mkBackend())
  m.ensureOwner(S, mkHandle())
  wire(m)
  obs(m, [started("K1", S, 2), stepStarted("a", S, 3, "m1")])
  await m.admit(S, "m1", async () => "A", { queueTimeoutMs: 1000 })
  obs(m, [terminal("t1", S, 4, "succeeded")]) // tombstone K1
  await tick()
  await assert.rejects(() => m.admit(S, "m1", async () => "again", { queueTimeoutMs: 1000 }), /execution_ended/)
})

test("queue timeout: a busy slot fails closed and never dispatches later", async () => {
  const m = new LifecycleManager(mkBackend())
  m.ensureOwner(S, mkHandle())
  obs(m, stream(S, 2, 4, { 2: started("K1", S, 2), 3: stepStarted("a", S, 3, "m1"), 4: stepStarted("b", S, 4, "m2") }))
  let resolve1
  const p1 = m.admit(S, "m1", () => new Promise((r) => { resolve1 = () => r("A") }), { queueTimeoutMs: 1000 })
  const p2 = m.admit(S, "m2", async () => "B", { queueTimeoutMs: 1 })
  await assert.rejects(() => p2, /queue_timeout/)
  resolve1()
  assert.equal(await p1, "A")
})

test("cancellation before admission and while queued both reject", async () => {
  const m = new LifecycleManager(mkBackend())
  m.ensureOwner(S, mkHandle())
  obs(m, stream(S, 2, 4, { 2: started("K1", S, 2), 3: stepStarted("a", S, 3, "m1"), 4: stepStarted("b", S, 4, "m2") }))
  const e1 = await m.admit(S, "m1", async () => "X", { signal: { aborted: true }, queueTimeoutMs: 1000 }).catch((err) => err.message)
  assert.match(e1, /cancelled before admission/)
  let resolve1
  const p1 = m.admit(S, "m1", () => new Promise((r) => { resolve1 = () => r("A") }), { queueTimeoutMs: 1000 })
  const sig = { aborted: false }
  const p2 = m.admit(S, "m2", async () => "B", { signal: sig, queueTimeoutMs: 1000 })
  await tick()
  sig.aborted = true
  const rejected = assert.rejects(p2, /cancelled/)
  resolve1()
  await rejected
  assert.equal(await p1, "A")
})

test("close is idempotent, kills once, clears owners, and blocks further admission", async () => {
  const backend = mkBackend()
  const m = new LifecycleManager(backend)
  m.ensureOwner(S, mkHandle())
  obs(m, [started("K1", S, 2), stepStarted("a", S, 3, "m1")])
  await m.admit(S, "m1", async () => "A", { queueTimeoutMs: 1000 })
  const c1 = m.close()
  const c2 = m.close()
  assert.equal(c1, c2, "same close promise")
  await c1
  assert.equal(backend.killCount, 1)
  assert.equal(m.owner(S), null, "owners cleared")
  assert.equal(m.diagnostic(undefined).state, "CLOSED")
  await assert.rejects(() => m.admit(S, "m1", async () => "X", { queueTimeoutMs: 1000 }), /closed/)
})

test("close cancels queued-but-unstarted work", async () => {
  const m = new LifecycleManager(mkBackend())
  m.ensureOwner(S, mkHandle())
  obs(m, stream(S, 2, 4, { 2: started("K1", S, 2), 3: stepStarted("a", S, 3, "m1"), 4: stepStarted("b", S, 4, "m2") }))
  let resolve1
  const p1 = m.admit(S, "m1", () => new Promise((r) => { resolve1 = () => r("A") }), { queueTimeoutMs: 1000 })
  const p2 = m.admit(S, "m2", async () => "B", { queueTimeoutMs: 1000 })
  await tick()
  const rejected = assert.rejects(p2, /closing/)
  const closing = m.close()
  resolve1()
  await rejected
  await p1
  await closing
})

test("missing identity fails closed without touching the backend", async () => {
  const backend = mkBackend()
  const m = new LifecycleManager(backend)
  await assert.rejects(() => m.admit(undefined, "m", async () => 1), /missing_session_id/)
  m.ensureOwner(S, mkHandle())
  await assert.rejects(() => m.admit(S, undefined, async () => 1), /missing_message_id/)
  await assert.rejects(() => m.admit("nope", "m", async () => 1), /missing_session_id/)
  assert.equal(backend.calls.length, 0)
})

test("session.deleted cleans only the matching owner", async () => {
  const backend = mkBackend()
  const m = new LifecycleManager(backend)
  const hA = mkHandle()
  m.ensureOwner("A", hA)
  m.ensureOwner("B", mkHandle())
  wire(m)
  obs(m, [started("K", "A", 2), stepStarted("s", "A", 3, "am")])
  await m.admit("A", "am", async () => 1, { queueTimeoutMs: 1000 })
  obs(m, [{ id: "d", type: "session.deleted", durable: { aggregateID: "A", seq: 4, version: 2 }, data: { sessionID: "A" } }])
  await tick()
  assert.equal(m.owner("A"), null, "deleted owner removed")
  assert.ok(m.owner("B"), "sibling B retained")
  assert.ok(hA.invalidated >= 1, "deleted owner's state invalidated")
})
