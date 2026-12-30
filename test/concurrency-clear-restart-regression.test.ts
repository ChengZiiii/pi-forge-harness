import { expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ForgeLedger } from "../src/forge/ledger.js";

it("persists a cleared run override across reopening without affecting another run", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "forge-clear-restart-"));
  const file = path.join(dir, "ledger.sqlite");
  let db = new ForgeLedger(file);
  try {
    for (const id of ["first", "second"]) {
      db.createRun({ runId: id, project: dir, parentSession: "session" });
      const epoch = db.acquireControl(id, "owner");
      db.workflowBind(id, epoch, "session", "root", JSON.stringify({ object: "root", session: "session", rootId: "root", mode: "swarm", generation: 1, paused: false, stopped: false, consumed: [], swarm: { state: "active", tasks: [], seats: 8 } }));
      db.setRunConcurrency(id, epoch, "session", "root", 8);
      if (id === "first") {
        db.setRunConcurrency(id, epoch, "session", "root", 3);
        db.setRunConcurrency(id, epoch, "session", "root", 8);
        db.setRunConcurrency(id, epoch, "session", "root", undefined);
      }
      db.releaseControl(id, "owner", epoch);
    }
    db.close();
    db = new ForgeLedger(file);
    expect(db.runConcurrency("first", "session", "root")).toBeUndefined();
    expect(db.runConcurrency("second", "session", "root")).toBe(8);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
