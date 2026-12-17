import { test } from "node:test"
import assert from "node:assert/strict"
import { LifecycleManager } from "../src/lifecycle.ts"

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
const handle = () => ({ lifecycleActive: true, restarted: false, restartReason: "crash", invalidateTarget() { this.lifecycleActive = false } })
function event(manager, owner, seq, type, extra = {}) {
  manager.correlator.observe({ id: `${owner}-${seq}`, type, durable: { aggregateID: owner, seq }, data: { sessionID: owner, ...extra } })
}
function start(manager, owner, seq, message) {
  event(manager, owner, seq, "session.execution.started")
  event(manager, owner, seq + 1, "session.step.started", { assistantMessageID: message })
}
function managerWithBackend(call = async () => {}) {
  const manager = new LifecycleManager({ call, isAlive: () => true, kill() {} })
  manager.correlator.onTerminal(n => manager.handleTerminal(n))
  manager.correlator.onDeleted(n => manager.handleDeleted(n))
  return manager
}

test("terminal rejects same-execution work queued behind an admitted operation", async () => {
  const m = managerWithBackend()
  m.ensureOwner("A", handle())
  start(m, "A", 1, "M1")
  const hold = deferred(), entered = deferred()
  const first = m.admit("A", "M1", async () => { entered.resolve(); await hold.promise })
  await entered.promise
  let dispatched = false
  const second = m.admit("A", "M1", async () => { dispatched = true })
  const rejected = assert.rejects(second, /execution_ended/)
  await Promise.resolve()
  event(m, "A", 3, "session.execution.interrupted")
  hold.resolve()
  await first
  await rejected
  assert.equal(dispatched, false)
  await m.close()
})

test("termination while elder retirement awaits prevents newer dispatch", async () => {
  const hold = deferred(), ending = deferred()
  const m = managerWithBackend(async () => { ending.resolve(); await hold.promise })
  const state = handle()
  m.ensureOwner("A", state)
  start(m, "A", 1, "M1")
  await m.admit("A", "M1", async () => {})
  start(m, "A", 3, "M2")
  let dispatched = false
  const newer = m.admit("A", "M2", async () => { dispatched = true })
  const rejected = assert.rejects(newer, /execution_ended/)
  await ending.promise
  event(m, "A", 5, "session.execution.interrupted")
  hold.resolve()
  await rejected
  assert.equal(dispatched, false)
  await m.close()
})

test("deleted active owner remains eligible for named cleanup during immediate unload", async () => {
  const calls = []
  const m = managerWithBackend(async (name, args) => { calls.push({ name, args }) })
  const owner = m.ensureOwner("A", handle())
  m.ensureOwner("B", handle())
  start(m, "A", 1, "MA")
  start(m, "B", 1, "MB")
  await m.admit("A", "MA", async () => {})
  const hold = deferred(), entered = deferred()
  const busy = m.admit("B", "MB", async () => { entered.resolve(); await hold.promise })
  await entered.promise
  event(m, "A", 3, "session.deleted")
  const closing = m.close()
  hold.resolve()
  await busy
  await closing
  assert.ok(calls.some(c => c.name === "end_session" && c.args.session === owner.label))
  assert.equal(m.ensureOwner("A", handle()), null)
})

test("terminal before first-use approval prevents any dispatch", async () => {
  const m = managerWithBackend()
  m.ensureOwner("A", handle())
  m.registerExecution("A", "M")
  start(m, "A", 1, "M")
  event(m, "A", 3, "session.execution.interrupted")
  let dispatched = false
  await assert.rejects(m.admit("A", "M", async () => { dispatched = true }), /execution_ended/)
  assert.equal(dispatched, false)
  await m.close()
})

test("older pending approval cannot retire an already admitted newer execution", async () => {
  const calls = []
  const m = managerWithBackend(async (...args) => calls.push(args))
  m.ensureOwner("A", handle())
  start(m, "A", 1, "M1")
  start(m, "A", 3, "M2")
  await m.admit("A", "M2", async () => {})
  await assert.rejects(m.admit("A", "M1", async () => assert.fail("old work ran")), /correlated_execution|execution_ended/)
  assert.equal(m.owner("A").activeExecution, "A-3")
  assert.equal(calls.length, 0)
  await m.close()
})

test("failed cleanup stays diagnosed and sibling operation remains available", async () => {
  const m = managerWithBackend(async () => { throw new Error("end rejected") })
  m.ensureOwner("A", handle())
  m.ensureOwner("B", handle())
  start(m, "A", 1, "MA")
  await m.admit("A", "MA", async () => {})
  event(m, "A", 3, "session.execution.succeeded")
  start(m, "B", 1, "MB")
  assert.equal(await m.admit("B", "MB", async () => "B survived"), "B survived")
  assert.match(m.diagnostic("A").cleanupFindings.join("\n"), /end rejected/)
  await m.close()
})

test("close uses one shared deadline across multiple hung owners", async () => {
  let killed = false
  const m = new LifecycleManager({ call: () => new Promise(() => {}), isAlive: () => true, kill() { killed = true } })
  for (const id of ["A", "B", "C"]) {
    m.ensureOwner(id, handle())
    start(m, id, 1, `M${id}`)
    await m.admit(id, `M${id}`, async () => {})
  }
  const started = Date.now()
  const close = m.close(40)
  assert.equal(m.close(40), close)
  await close
  assert.ok(Date.now() - started < 300)
  assert.equal(killed, true)
  assert.equal(m.diagnostic("A").state, "CLOSED")
})
