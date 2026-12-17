import test from "node:test"
import assert from "node:assert/strict"

// Pure planning coverage for src/swarm-scheduler.ts (change
// forge-swarm-orchestration, tasks 2.1/2.2): workspace path normalization,
// claim conflict lattice, seat-bounded ready-set selection, dependency
// release on acceptance only, conflict refill and exclusive-claim fairness.
// No plugin.ts import — the scheduler is pure by contract.
import { normalizeSwarmPath, swarmClaimsConflict, swarmOccupiesSeat, selectSwarmReady } from "../../src/forge/workflows/swarm-scheduler.ts"

// ---------------------------------------------------------------------------
// Fixtures (no I/O, plain objects only).
// ---------------------------------------------------------------------------
const claim = (path, mode = "write") => ({ path, mode })
const task = (id, extra = {}) => ({
  id,
  description: `do ${id}`,
  dependencies: [],
  claims: [claim(`src/${id}`)],
  acceptance: ["evidence"],
  state: "ready",
  attempts: [],
  ...extra,
})
const ledger = (tasks, extra = {}) => ({
  version: 1,
  runId: "run-1",
  owner: "owner-1",
  objective: "objective",
  revision: 0,
  seats: 2,
  state: "active",
  tasks,
  ownedChildren: [],
  ...extra,
})
const ids = list => list.map(t => t.id)
const active = (id, claims, extra = {}) => task(id, { state: "running", claims, attempts: [{ number: 1, callId: `call-${id}`, status: "running" }], ...extra })

// ===========================================================================
// normalizeSwarmPath — workspace-relative, case-folded, separator-folded.
// ===========================================================================
test("path: plain relative paths normalize to forward-slash lowercase", () => {
  assert.equal(normalizeSwarmPath("src/swarm-ledger.ts"), "src/swarm-ledger.ts")
  assert.equal(normalizeSwarmPath("SRC/Swarm/Ledger.TS"), "src/swarm/ledger.ts")
  assert.equal(normalizeSwarmPath("src\\swarm\\ledger.ts"), "src/swarm/ledger.ts")
  assert.equal(normalizeSwarmPath("Src\\Swarm/Ledger.ts"), "src/swarm/ledger.ts")
})

test("path: empty segments and '.' segments collapse", () => {
  assert.equal(normalizeSwarmPath("src//a///b"), "src/a/b")
  assert.equal(normalizeSwarmPath("./src/./a"), "src/a")
  assert.equal(normalizeSwarmPath("src/./a/"), "src/a")
})

test("path: '.' and './' and '.'-resolving paths are the workspace root (empty claim)", () => {
  assert.equal(normalizeSwarmPath("."), "")
  assert.equal(normalizeSwarmPath("./"), "")
  assert.equal(normalizeSwarmPath("./."), "")
  assert.equal(normalizeSwarmPath("./a/.."), "")
  assert.equal(normalizeSwarmPath("a/.."), "")
})

test("path: '..' that stays inside the workspace pops the parent segment", () => {
  assert.equal(normalizeSwarmPath("a/b/../c"), "a/c")
  assert.equal(normalizeSwarmPath("src/x/../../src/y"), "src/y")
  assert.equal(normalizeSwarmPath("src/a/../../src/../docs"), "docs")
})

test("path: empty / non-string / NUL claims are rejected with 'invalid claim path'", () => {
  for (const bad of ["", "   ", "\t\n", "a\0b", null, undefined, 42, {}, ["src/a"]]) {
    assert.throws(() => normalizeSwarmPath(bad), /^Error: invalid claim path$/, `input=${JSON.stringify(bad)}`)
  }
})

test("path: absolute POSIX, UNC/backslash-root and Windows drive paths are rejected as workspace-escaping-absolute", () => {
  for (const bad of ["/etc/passwd", "/src/a", "\\src\\a", "\\\\server\\share\\x", "//server/share/x", "C:/Users/x", "c:/x", "C:\\x", "c:x", "Z:relative"]) {
    assert.throws(() => normalizeSwarmPath(bad), /^Error: claim must be workspace relative$/, `input=${JSON.stringify(bad)}`)
  }
})

test("path: '..' escaping the workspace is rejected with 'claim escapes workspace'", () => {
  for (const bad of ["..", "../a", "a/../../b", "src/../..", "./../x", "a/b/../../../c", "a\\..\\..\\b"]) {
    assert.throws(() => normalizeSwarmPath(bad), /^Error: claim escapes workspace$/, `input=${JSON.stringify(bad)}`)
  }
})

// ===========================================================================
// swarmClaimsConflict — overlap is whole-segment prefix; only read+read is
// compatible.
// ===========================================================================
test("claims: write/write on the same normalized path conflicts", () => {
  assert.equal(swarmClaimsConflict(claim("src/a"), claim("src/a")), true)
  assert.equal(swarmClaimsConflict(claim("src/a"), claim("src/a", "write")), true)
})

test("claims: read/read is compatible — same path and ancestor/descendant alike", () => {
  assert.equal(swarmClaimsConflict(claim("src/a", "read"), claim("src/a", "read")), false)
  assert.equal(swarmClaimsConflict(claim("src", "read"), claim("src/a", "read")), false)
  assert.equal(swarmClaimsConflict(claim("src/a", "read"), claim("src", "read")), false)
  assert.equal(swarmClaimsConflict(claim(".", "read"), claim("src/a", "read")), false)
})

test("claims: any non-read side conflicts with read on overlap", () => {
  for (const mode of ["write", "exclusive"]) {
    assert.equal(swarmClaimsConflict(claim("src/a", mode), claim("src/a", "read")), true, `${mode}+read`)
    assert.equal(swarmClaimsConflict(claim("src/a", "read"), claim("src/a", mode)), true, `read+${mode}`)
  }
})

test("claims: exclusive conflicts with exclusive and write on overlap", () => {
  assert.equal(swarmClaimsConflict(claim("src/a", "exclusive"), claim("src/a", "exclusive")), true)
  assert.equal(swarmClaimsConflict(claim("src/a", "exclusive"), claim("src/a", "write")), true)
  assert.equal(swarmClaimsConflict(claim("src/a", "write"), claim("src/a", "exclusive")), true)
})

test("claims: ancestor/descendant directories conflict for writers in both argument orders", () => {
  assert.equal(swarmClaimsConflict(claim("src"), claim("src/a")), true)
  assert.equal(swarmClaimsConflict(claim("src/a"), claim("src")), true)
  assert.equal(swarmClaimsConflict(claim("src/a"), claim("src/a/b/c.ts")), true)
  assert.equal(swarmClaimsConflict(claim("src/a/b/c.ts"), claim("src/a")), true)
  assert.equal(swarmClaimsConflict(claim("src/a/sub"), claim("src/a")), true)
})

test("claims: sibling names sharing a string prefix do NOT conflict", () => {
  assert.equal(swarmClaimsConflict(claim("src/a"), claim("src/ab")), false)
  assert.equal(swarmClaimsConflict(claim("src/ab"), claim("src/a")), false)
  assert.equal(swarmClaimsConflict(claim("src/a/x"), claim("src/ab/x")), false)
  assert.equal(swarmClaimsConflict(claim("src"), claim("src2")), false)
  assert.equal(swarmClaimsConflict(claim("docs/a"), claim("src/a")), false)
})

test("claims: case, backslash and dot-segment spellings are the same path", () => {
  assert.equal(swarmClaimsConflict(claim("SRC/A"), claim("src/a")), true)
  assert.equal(swarmClaimsConflict(claim("src\\a\\b"), claim("src/a/b")), true)
  assert.equal(swarmClaimsConflict(claim("./src/./a"), claim("src/a")), true)
  assert.equal(swarmClaimsConflict(claim("src/x/../a"), claim("src/a")), true)
  assert.equal(swarmClaimsConflict(claim("src/a", "read"), claim("SRC\\A", "read")), false)
})

test("claims: workspace root claim ('.' / '') overlaps everything and is only shared with readers", () => {
  assert.equal(swarmClaimsConflict(claim("."), claim("src/a")), true)
  assert.equal(swarmClaimsConflict(claim("src/a"), claim(".")), true)
  assert.equal(swarmClaimsConflict(claim(".", "exclusive"), claim("src/a", "read")), true)
  assert.equal(swarmClaimsConflict(claim(".", "read"), claim("src/a")), true)
  assert.equal(swarmClaimsConflict(claim(".", "read"), claim("src/a", "read")), false)
})

// DEFECT SWARM-PATH-1 (src/swarm-scheduler.ts:10-19): normalization does not
// canonicalize Windows-equivalent trailing spaces/dots (or padded segments),
// so a writer claiming "src/a." or "src/a " or " src/a " is scheduled
// concurrently with "src/a". The spec requires Windows path normalization so
// a ledger cannot become less restrictive when moved between hosts.
test("DEFECT SWARM-PATH-1: Windows-equivalent trailing dot/space/padded paths conflict like the plain path", () => {
  assert.equal(swarmClaimsConflict(claim("src/a."), claim("src/a")), true, "trailing dot")
  assert.equal(swarmClaimsConflict(claim("src/a "), claim("src/a")), true, "trailing space")
  assert.equal(swarmClaimsConflict(claim("src /a"), claim("src/a")), true, "trailing space before separator")
  assert.equal(swarmClaimsConflict(claim("src/a./b"), claim("src/a/b")), true, "trailing dot on parent segment")
})

// ===========================================================================
// swarmOccupiesSeat — reserved / running / unknown occupy; terminal and
// pre-reservation states do not.
// ===========================================================================
test("seat occupation: reserved, running and quarantined unknown occupy a seat", () => {
  for (const state of ["reserved", "running", "unknown"]) {
    assert.equal(swarmOccupiesSeat({ state }), true, state)
  }
  for (const state of ["ready", "reported", "accepted", "failed"]) {
    assert.equal(swarmOccupiesSeat({ state }), false, state)
  }
})

// ===========================================================================
// selectSwarmReady — ledger state, seat limit, dependencies, conflicts.
// ===========================================================================
test("ready: non-active ledger states offer nothing", () => {
  for (const state of ["stopped", "reconciling", "closed"]) {
    assert.deepEqual(ids(selectSwarmReady(ledger([task("a")], { state }))), [], state)
  }
})

test("ready: active ledger with free seats offers ready tasks in ledger order up to seats", () => {
  const l = ledger([task("a"), task("b"), task("c")], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["a", "b"])
})

test("ready: reserved, running and unknown tasks count against the seat limit", () => {
  for (const state of ["reserved", "running", "unknown"]) {
    const l = ledger([
      task("busy", { state, attempts: [{ number: 1, callId: "c1", status: state }] }),
      task("a"),
    ], { seats: 1 })
    assert.deepEqual(ids(selectSwarmReady(l)), [], `${state} fills the single seat`)
  }
})

test("ready: reported, accepted, failed and ready tasks do not occupy seats", () => {
  for (const state of ["reported", "accepted", "failed", "ready"]) {
    const l = ledger([
      task("prior", { state, attempts: [{ number: 1, callId: "c1", status: state }] }),
      task("a"),
    ], { seats: 1 })
    assert.deepEqual(ids(selectSwarmReady(l)), state === "ready" ? ["prior"] : ["a"], state)
  }
})

test("ready: seats saturated by running work returns an empty offer", () => {
  const l = ledger([active("a", [claim("src/a")]), active("b", [claim("src/b")]), task("c", { claims: [claim("src/c")] })], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), [])
})

test("ready: dependency is satisfied only by an ACCEPTED dependency", () => {
  for (const state of ["ready", "reserved", "running", "unknown", "reported", "failed"]) {
    const l = ledger([
      task("dep", { state, attempts: [{ number: 1, callId: "c1", status: state === "ready" ? "reserved" : state, childId: state === "reported" ? "ch" : undefined }] }),
      task("child", { dependencies: ["dep"], claims: [claim("src/child")] }),
    ], { seats: 2 })
    const got = ids(selectSwarmReady(l))
    assert.ok(!got.includes("child"), `dependency state=${state} must not release the dependent (got ${got})`)
  }
  const l = ledger([
    task("dep", { state: "accepted", attempts: [{ number: 1, callId: "c1", status: "reported", evidence: ["e"] }] }),
    task("child", { dependencies: ["dep"], claims: [claim("src/child")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["child"])
})

test("ready: dependency chain releases one level at a time", () => {
  const tasks = [
    task("a", { claims: [claim("src/a")] }),
    task("b", { dependencies: ["a"], claims: [claim("src/b")] }),
    task("c", { dependencies: ["b"], claims: [claim("src/c")] }),
  ]
  assert.deepEqual(ids(selectSwarmReady(ledger(tasks, { seats: 3 }))), ["a"])
  const afterA = structuredClone(tasks)
  afterA[0] = { ...afterA[0], state: "accepted", attempts: [{ number: 1, callId: "ca", status: "reported", evidence: ["e"] }] }
  assert.deepEqual(ids(selectSwarmReady(ledger(afterA, { seats: 3 }))), ["b"])
})

test("ready: a task depending on an unknown id is never offered", () => {
  const l = ledger([task("a", { dependencies: ["ghost"] })], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), [])
})

test("ready: out-of-order completion — C (depends on B) is offered when B is accepted while A is still running", () => {
  const l = ledger([
    active("a", [claim("src/a")]),
    task("b", { state: "accepted", claims: [claim("src/b")], attempts: [{ number: 1, callId: "cb", status: "reported", evidence: ["e"] }] }),
    task("c", { dependencies: ["b"], claims: [claim("src/c")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["c"], "A still occupies one seat, C takes the freed seat")
})

test("ready: a duplicate/terminal report cannot admit a dependent twice — a task appears at most once", () => {
  const l = ledger([
    task("b", { state: "accepted", claims: [claim("src/b")], attempts: [{ number: 1, callId: "cb", status: "reported", evidence: ["e"] }] }),
    task("c", { dependencies: ["b", "b"], claims: [claim("src/c")] }),
  ], { seats: 4 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["c"])
})

test("ready: failed dependency keeps dependents blocked while unrelated work advances", () => {
  const l = ledger([
    task("b", { state: "failed", claims: [claim("src/b")], attempts: [{ number: 1, callId: "cb", status: "failed", report: "boom" }] }),
    task("c", { dependencies: ["b"], claims: [claim("src/c")] }),
    task("u", { claims: [claim("src/u")] }),
  ], { seats: 4 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["u"])
})

test("ready: conflict with running write skips the contender and still offers compatible unrelated work", () => {
  const l = ledger([
    active("a", [claim("src/shared")]),
    task("b", { claims: [claim("src/shared")] }),
    task("u", { claims: [claim("docs/u")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["u"])
})

test("ready: conflicting ready writers — first in ledger order wins, later one is skipped without consuming a seat", () => {
  const l = ledger([
    task("w1", { claims: [claim("src/shared")] }),
    task("w2", { claims: [claim("SRC\\Shared\\sub")] }),
    task("u", { claims: [claim("docs/u")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["w1", "u"])
})

test("ready: read/read on the same path is admitted concurrently; a writer on that path waits", () => {
  const l = ledger([
    task("r1", { claims: [claim("src/shared", "read")] }),
    task("r2", { claims: [claim("src/shared", "read")] }),
    task("w", { claims: [claim("src/shared")] }),
  ], { seats: 3 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["r1", "r2"])
})

test("ready: a ready writer conflicts with an active reader on an overlapping path", () => {
  const l = ledger([
    active("r", [claim("src/shared", "read")]),
    task("w", { claims: [claim("src/shared")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), [])
})

test("ready: exclusive claim conflicts with read/write/unknown held resources", () => {
  for (const mode of ["read", "write", "exclusive"]) {
    const l = ledger([
      active("held", [claim("src/shared", mode)]),
      task("ex", { claims: [claim("src/shared", "exclusive")] }),
    ], { seats: 2 })
    assert.deepEqual(ids(selectSwarmReady(l)), [], `exclusive vs active ${mode}`)
  }
})

test("ready: root ('.') write claim blocks every other writer and is itself blocked by any held write", () => {
  const rootWriter = ledger([
    active("held", [claim("src/a")]),
    task("root", { claims: [claim(".")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(rootWriter)), [])
  const holdsRoot = ledger([
    active("root", [claim(".")]),
    task("w", { claims: [claim("docs/w")] }),
    task("r", { claims: [claim("docs/r", "read")] }),
  ], { seats: 3 })
  // writer blocked; root is a write claim so even the reader overlaps it.
  assert.deepEqual(ids(selectSwarmReady(holdsRoot)), [])
})

// ===========================================================================
// Exclusive-claim fairness — a waiting exclusive op cannot be overtaken by
// later contenders, while unrelated compatible work still refills seats.
// ===========================================================================
test("fairness: blocked exclusive drains its resources — later contenders wait, unrelated work proceeds", () => {
  const l = ledger([
    active("a", [claim("shared")]),
    task("u", { claims: [claim("docs/u")] }),
    task("ex", { claims: [claim("shared", "exclusive")] }),
    task("w", { claims: [claim("shared/sub")] }),
    task("r", { claims: [claim("shared/readme", "read")] }),
    task("v", { claims: [claim("tests/v")] }),
  ], { seats: 3 })
  // a holds 1 of 3 seats → 2 free: u + v fill them; ex waits for a; w (later
  // contender) and r must not jump ahead of ex.
  assert.deepEqual(ids(selectSwarmReady(l)), ["u", "v"])
})

test("fairness: once the blocking task completes, the waiting exclusive is admitted before later contenders", () => {
  const l = ledger([
    task("a", { state: "accepted", claims: [claim("shared")], attempts: [{ number: 1, callId: "ca", status: "reported", evidence: ["e"] }] }),
    active("u", [claim("docs/u")]),
    active("v", [claim("tests/v")]),
    task("ex", { claims: [claim("shared", "exclusive")] }),
    task("w", { claims: [claim("shared/sub")] }),
  ], { seats: 3 })
  // u+v hold 2 seats → 1 free; ex is chosen, w conflicts with ex.
  assert.deepEqual(ids(selectSwarmReady(l)), ["ex"])
})

test("fairness: exclusive with a second resource blocks later contenders on that resource too, compatible readers proceed", () => {
  const l = ledger([
    active("a", [claim("shared")]),
    task("ex", { claims: [claim("shared", "exclusive"), claim("other")] }),
    task("w", { claims: [claim("other/sub")] }),
    task("r", { claims: [claim("other", "read")] }),
    task("u", { claims: [claim("docs/u")] }),
  ], { seats: 3 })
  // a holds 1 → 2 free. ex blocked by a → draining; w conflicts with ex on
  // 'other' (and ex's read... ex write on other conflicts with w); r read on
  // 'other' conflicts with ex's write; u unrelated is admitted.
  assert.deepEqual(ids(selectSwarmReady(l)), ["u"])
})

test("fairness: read-only task overlapping the exclusive's read-only claim stays compatible", () => {
  const l = ledger([
    active("a", [claim("shared")]),
    task("ex", { claims: [claim("shared", "exclusive"), claim("notes", "read")] }),
    task("r", { claims: [claim("notes", "read")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["r"])
})

test("fairness: an unblocked exclusive is admitted ahead of a later conflicting writer", () => {
  const l = ledger([
    task("ex", { claims: [claim("src/x", "exclusive")] }),
    task("w", { claims: [claim("src/x")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["ex"])
})

test("fairness: seat pressure does not let a later contender past a waiting exclusive across repeated selections", () => {
  // seats=2; a holds 'shared' (1 seat), one seat free.
  // Pass 1: [u, ex, w] → u takes the free seat; ex/w not reached.
  const pass1 = ledger([
    active("a", [claim("shared")]),
    task("u", { claims: [claim("docs/u")] }),
    task("ex", { claims: [claim("shared", "exclusive")] }),
    task("w", { claims: [claim("shared/sub")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(pass1)), ["u"])
  // Pass 2: u now fills the second seat alongside a → nothing free; still no
  // contender admitted.
  const pass2 = structuredClone(pass1)
  pass2.tasks[1].state = "running"
  pass2.tasks[1].attempts = [{ number: 1, callId: "cu", status: "running" }]
  assert.deepEqual(ids(selectSwarmReady(pass2)), [])
  // Pass 3: u finishes (accepted); one free seat; ex is reached and (still
  // blocked by a) starts draining; w is skipped; unrelated v still refills.
  const pass3 = ledger([
    active("a", [claim("shared")]),
    task("u", { state: "accepted", claims: [claim("docs/u")], attempts: [{ number: 1, callId: "cu", status: "reported", evidence: ["e"] }] }),
    task("ex", { claims: [claim("shared", "exclusive")] }),
    task("w", { claims: [claim("shared/sub")] }),
    task("v", { claims: [claim("tests/v")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(pass3)), ["v"])
  // Pass 4: a accepted → ex finally admitted, w still waits.
  const pass4 = ledger([
    task("a", { state: "accepted", claims: [claim("shared")], attempts: [{ number: 1, callId: "ca", status: "reported", evidence: ["e"] }] }),
    active("v", [claim("tests/v")]),
    task("ex", { claims: [claim("shared", "exclusive")] }),
    task("w", { claims: [claim("shared/sub")] }),
  ], { seats: 2 })
  assert.deepEqual(ids(selectSwarmReady(pass4)), ["ex"])
})

test("fairness: two blocked exclusives on the same resource both wait and neither admits the other", () => {
  const l = ledger([
    active("a", [claim("shared")]),
    task("ex1", { claims: [claim("shared", "exclusive")] }),
    task("ex2", { claims: [claim("shared", "exclusive")] }),
  ], { seats: 3 })
  assert.deepEqual(ids(selectSwarmReady(l)), [])
})

test("selection: no phantom tasks are invented to fill capacity", () => {
  const l = ledger([task("only", { claims: [claim("src/only")] })], { seats: 8 })
  assert.deepEqual(ids(selectSwarmReady(l)), ["only"])
})
