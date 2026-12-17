import { test } from "node:test"
import assert from "node:assert/strict"
import { ExecutionCorrelator } from "../src/event-correlator.ts"
import {
  SESSIONS,
  started,
  stepStarted,
  terminal,
  deleted,
  stream,
  A_EXEC1,
  A_EXEC2,
  A_DELETE,
  M_EXEC,
  L1_EXEC,
  L2_EXEC,
  A_EXEC1_KEY,
  A_EXEC2_KEY,
  A_MSG1,
  A_MSG1B,
  A_MSG2,
  M_KEY,
  M_MSG1,
  M_MSG2,
  M_MSG3,
  L1_KEY,
  L1_MSG,
  L2_KEY,
  L2_MSG,
} from "./helpers/host-fixtures.mjs"

// The new correlator flags a durable seq gap whenever an observed seq is not
// lastSeq+1, so SUCCESS paths must feed a CONTIGUOUS per-aggregate stream
// (filler events included). The dedicated gap test is the only one that may
// skip seqs on purpose. signalSnapshot stays unconsumed.

const A = SESSIONS.A
const B = SESSIONS.B
const M = SESSIONS.M
const L = SESSIONS.L

function feed(c, evs) {
  for (const e of evs) c.observe(e)
}

// ── pending-before-event ────────────────────────────────────────────────────

test("pending-before-event: a registered tool joins its span (matched, not immediate reduced)", async () => {
  const c = new ExecutionCorrelator()
  c.registerPending(A, A_MSG1) // BEFORE any host event, per D3/D4
  const p = c.correlate(A, A_MSG1, 1000)
  feed(c, stream(A, 2, 5, { 2: A_EXEC1.started, 5: A_EXEC1.step1 })) // contiguous 2..5
  const r = await p
  assert.deepEqual(r, { status: "matched", executionKey: A_EXEC1_KEY, seq: 2 })
})

// ── multi-step, one execution ───────────────────────────────────────────────

test("multi-step same execution: three step.started collapse to one execution key", async () => {
  const c = new ExecutionCorrelator()
  const notices = []
  c.onTerminal((n) => notices.push(n))
  c.registerPending(M, M_MSG1)
  c.registerPending(M, M_MSG2)
  c.registerPending(M, M_MSG3)
  feed(c, stream(M, 2, 27, { 2: M_EXEC.started, 5: M_EXEC.step1, 13: M_EXEC.step2, 21: M_EXEC.step3, 27: M_EXEC.terminal }))
  for (const mid of [M_MSG1, M_MSG2, M_MSG3]) {
    assert.deepEqual(await c.correlate(M, mid, 1000), { status: "matched", executionKey: M_KEY, seq: 2 })
  }
  assert.equal(notices.length, 1, "exactly one terminal notice for the multi-step execution")
  assert.equal(notices[0].executionKey, M_KEY)
  assert.equal(notices[0].seq, 27)
  assert.equal(notices[0].kind, "succeeded")
  assert.equal(notices[0].reliable, true)
})

// ── durable seq gap → reduced (intentional skip, kept as the failure path) ──

test("durable seq gap marks the span reduced (no false matched across a gap)", async () => {
  const c = new ExecutionCorrelator()
  feed(c, stream(A, 2, 19, { 2: A_EXEC1.started, 5: A_EXEC1.step1, 13: A_EXEC1.step2, 19: A_EXEC1.terminal }))
  assert.equal(c.diagnostic(A).reduced, false, "contiguous stream is not reduced")
  // A fresh span whose first step skips seqs => gap.
  c.observe(started("evt_gap_start", A, 21)) // 21 == 19+1 (contiguous)
  c.registerPending(A, "gap_msg")
  c.observe(stepStarted("evt_gap_step", A, 30, "gap_msg")) // 21 -> 30 (no 22..29)
  assert.equal(c.diagnostic(A).reduced, true, "skipped seqs flag a gap")
  assert.equal((await c.correlate(A, "gap_msg", 1000)).status, "reduced")
})

// ── data.sessionID != durable.aggregateID is rejected ───────────────────────

test("foreign data.sessionID does not leak into the aggregate's span", async () => {
  const c = new ExecutionCorrelator()
  feed(c, stream(A, 2, 5, { 2: A_EXEC1.started, 5: A_EXEC1.step1 }))
  // step.started whose aggregateID is A but data.sessionID is B (must be ignored).
  c.observe({ id: "x", type: "session.step.started", durable: { aggregateID: A, seq: 6, version: 1 }, data: { sessionID: B, assistantMessageID: "mx" } })
  assert.equal((await c.correlate(B, "mx", 50)).status, "reduced", "foreign sessionID must not open B's span")
  assert.deepEqual(await c.correlate(A, A_MSG1, 1000), { status: "matched", executionKey: A_EXEC1_KEY, seq: 2 })
})

// ── duplicate old A1 terminal must not end the newer A2 span ────────────────

test("duplicate old A1 terminal (seq<=last) does not close the open A2 span", async () => {
  const c = new ExecutionCorrelator()
  // exec1 (2..19) then A2 opened (21..23), A2 terminal NOT fed yet.
  feed(c, stream(A, 2, 23, { 2: A_EXEC1.started, 5: A_EXEC1.step1, 13: A_EXEC1.step2, 19: A_EXEC1.terminal, 21: A_EXEC2.started, 23: A_EXEC2.step }))
  c.observe(A_EXEC1.terminal) // late/duplicate, seq 19 <= last 23 => ignored
  assert.deepEqual(await c.correlate(A, A_MSG2, 1000), { status: "matched", executionKey: A_EXEC2_KEY, seq: 21 }, "A2 stays open with its own key")
})

// ── closed span keeps its tombstone ─────────────────────────────────────────

test("a closed span still resolves its own message ids to the matched tombstone", async () => {
  const c = new ExecutionCorrelator()
  feed(c, stream(M, 2, 27, { 2: M_EXEC.started, 5: M_EXEC.step1, 13: M_EXEC.step2, 21: M_EXEC.step3, 27: M_EXEC.terminal }))
  // Join AFTER the terminal: the tombstone must be retained, not timed out.
  assert.deepEqual(await c.correlate(M, M_MSG2, 1000), { status: "matched", executionKey: M_KEY, seq: 2 })
})

// ── interrupted old execution vs next execution (no rebind) ─────────────────

test("interrupted L1 and fresh L2 do not cross-bind", async () => {
  const c = new ExecutionCorrelator()
  c.registerPending(L, L1_MSG)
  c.registerPending(L, L2_MSG)
  feed(c, stream(L, 2, 31, { 2: L1_EXEC.started, 5: L1_EXEC.step, 13: L1_EXEC.terminal, 15: L2_EXEC.started, 17: L2_EXEC.step, 31: L2_EXEC.terminal }))
  assert.deepEqual(await c.correlate(L, L1_MSG, 1000), { status: "matched", executionKey: L1_KEY, seq: 2 })
  assert.deepEqual(await c.correlate(L, L2_MSG, 1000), { status: "matched", executionKey: L2_KEY, seq: 15 })
  assert.equal((await c.correlate(L, L1_MSG, 1000)).executionKey, L1_KEY, "late L1 keeps L1's key (no rebind to L2)")
})

// ── timeout / no-events / deleted / abort ───────────────────────────────────

test("nothing within the window reports timeout for a closed (started-seen) session", async () => {
  const c = new ExecutionCorrelator()
  feed(c, stream(A, 2, 19, { 2: A_EXEC1.started, 5: A_EXEC1.step1, 19: A_EXEC1.terminal }))
  assert.equal((await c.correlate(A, "never_seen", 5)).status, "timeout")
})

test("no events observed reports reduced", async () => {
  const c = new ExecutionCorrelator()
  assert.equal((await c.correlate(B, "m", 50)).status, "reduced")
})

test("session.deleted resolves pending waiters reduced and fires onDeleted", async () => {
  const c = new ExecutionCorrelator()
  const dels = []
  c.onDeleted((n) => dels.push(n))
  feed(c, stream(A, 2, 5, { 2: A_EXEC1.started, 5: A_EXEC1.step1 }))
  c.registerPending(A, A_MSG1B)
  const p = c.correlate(A, A_MSG1B, 1000)
  c.observe(A_DELETE)
  const r = await p
  assert.equal(r.status, "reduced")
  assert.equal(dels.length, 1)
  assert.equal(dels[0].seq, 38)
})

test("abortAll resolves every pending join reduced with the given reason", async () => {
  const c = new ExecutionCorrelator()
  feed(c, stream(M, 2, 5, { 2: M_EXEC.started, 5: M_EXEC.step1 }))
  c.registerPending(M, M_MSG2)
  const p = c.correlate(M, M_MSG2, 1000) // M_MSG2 not streamed yet
  c.abortAll("plugin close")
  const r = await p
  assert.equal(r.status, "reduced")
  assert.equal(r.reason, "plugin close")
})

test("registerPending with a missing id is a no-op (still reduced)", async () => {
  const c = new ExecutionCorrelator()
  c.registerPending("", "")
  assert.equal((await c.correlate(SESSIONS.F, "m", 30)).status, "reduced")
})

test("feed() sanity: non-object and missing-type envelopes are ignored", async () => {
  const c = new ExecutionCorrelator()
  for (const bad of [null, undefined, 0, "", { noType: true }]) c.observe(bad)
  assert.equal((await c.correlate(A, "m", 20)).status, "reduced")
})
