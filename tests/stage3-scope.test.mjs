import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ForgeLedger } from "../src/forge/ledger.ts";

function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), "forge-stage3-scope-"));
  mkdirSync(path.join(dir, "src", "sub"), { recursive: true });
  writeFileSync(path.join(dir, "src", "a.ts"), "a\n");
  writeFileSync(path.join(dir, "src", "b.ts"), "b\n");
  writeFileSync(path.join(dir, "src", "sub", "c.ts"), "c\n");
  const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
  ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
  const generation = ledger.acquireControl("r", "owner");
  return { dir, ledger, generation, cleanup: () => { ledger.close(); rmSync(dir, { recursive: true, force: true }); } };
}
function reserve(ledger, generation, n, claims, scope) {
  const id = `d${n}`;
  ledger.defineTask("r", generation, `t${n}`, "{}");
  ledger.reserve({ runId: "r", taskId: `t${n}`, attempt: 1, dispatchId: id, generation }, claims, scope);
  return id;
}

test("same file, parent-child and Windows case aliases conflict; independent paths run in parallel", () => {
  const { dir, ledger, generation, cleanup } = fixture();
  try {
    const a = path.join(dir, "src/a.ts"), b = path.join(dir, "src/b.ts"), c = path.join(dir, "src/sub/c.ts");
    reserve(ledger, generation, 1, [{ path: a, mode: "write" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true });
    reserve(ledger, generation, 2, [{ path: b, mode: "write" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true });
    // read/read and read/write on the same file follow the known path rules.
    ledger.defineTask("r", generation, "t3", "{}");
    assert.throws(() => ledger.reserve({ runId: "r", taskId: "t3", attempt: 1, dispatchId: "d3", generation },
      [{ path: a, mode: "write" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true }), /resource conflict/);
    // parent directory vs child file
    ledger.defineTask("r", generation, "t4", "{}");
    assert.throws(() => ledger.reserve({ runId: "r", taskId: "t4", attempt: 1, dispatchId: "d4", generation },
      [{ path: path.join(dir, "src"), mode: "exclusive" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true }), /resource conflict/);
    // parent-child known paths are disjoint when they are sibling files
    reserve(ledger, generation, 5, [{ path: c, mode: "write" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true });

    if (process.platform === "win32") {
      ledger.defineTask("r", generation, "t6", "{}");
      const upper = path.join(dir, "SRC", "A.TS");
      assert.throws(() => ledger.reserve({ runId: "r", taskId: "t6", attempt: 1, dispatchId: "d6", generation },
        [{ path: upper, mode: "write" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true }), /resource conflict/);
    }
  } finally { cleanup(); }
});

test("a separate connection sees the same durable reservations", () => {
  const { dir, ledger, generation, cleanup } = fixture();
  const other = new ForgeLedger(path.join(dir, "ledger.sqlite"));
  try {
    const a = path.join(dir, "src/a.ts");
    reserve(ledger, generation, 1, [{ path: a, mode: "write" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true });
    ledger.releaseControl("r", "owner", generation);
    const generation2 = other.acquireControl("r", "other-owner");
    other.defineTask("r", generation2, "t2", "{}");
    assert.throws(() => other.reserve({ runId: "r", taskId: "t2", attempt: 1, dispatchId: "d2", generation: generation2 },
      [{ path: a, mode: "write" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true }), /resource conflict/);
  } finally { other.close(); cleanup(); }
});

test("ordinary unknown writes do not add implicit locks but cannot bypass known protected writes", () => {
  const { dir, ledger, generation, cleanup } = fixture();
  try {
    // Two ordinary unknown-write attempts coexist (no implicit project lock).
    reserve(ledger, generation, 1, [], { workspaceRoot: dir, unknownWrite: true, autoTask: false });
    reserve(ledger, generation, 2, [], { workspaceRoot: dir, unknownWrite: true, autoTask: false });

    // A protected auto task targeting a known path in that workspace must wait.
    ledger.defineTask("r", generation, "t3", "{}");
    assert.throws(() => ledger.reserve({ runId: "r", taskId: "t3", attempt: 1, dispatchId: "d3", generation },
      [{ path: path.join(dir, "src/a.ts"), mode: "write" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true }), /resource conflict/);
  } finally { cleanup(); }
});

test("protected auto unknown-write tasks serialize per workspace while disjoint workspaces proceed", () => {
  const { dir, ledger, generation, cleanup } = fixture();
  try {
    const otherDir = mkdtempSync(path.join(tmpdir(), "forge-stage3-other-"));
    try {
      reserve(ledger, generation, 1, [], { workspaceRoot: dir, unknownWrite: true, autoTask: true });
      ledger.defineTask("r", generation, "t2", "{}");
      assert.throws(() => ledger.reserve({ runId: "r", taskId: "t2", attempt: 1, dispatchId: "d2", generation },
        [], { workspaceRoot: dir, unknownWrite: true, autoTask: true }), /resource conflict/);
      reserve(ledger, generation, 3, [], { workspaceRoot: otherDir, unknownWrite: true, autoTask: true });
    } finally { rmSync(otherDir, { recursive: true, force: true }); }
  } finally { cleanup(); }
});

test("a protected path reservation blocks a later ordinary unknown writer (reverse order)", () => {
  const { dir, ledger, generation, cleanup } = fixture();
  try {
    reserve(ledger, generation, 1, [{ path: path.join(dir, "src/a.ts"), mode: "write" }], { workspaceRoot: dir, unknownWrite: false, autoTask: true });
    ledger.defineTask("r", generation, "t2", "{}");
    assert.throws(() => ledger.reserve({ runId: "r", taskId: "t2", attempt: 1, dispatchId: "d2", generation },
      [], { workspaceRoot: dir, unknownWrite: true, autoTask: false }), /resource conflict/);
  } finally { cleanup(); }
});
