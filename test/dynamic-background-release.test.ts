import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentManager } from "../src/agent-manager.js";
import { ForgeLedger } from "../src/forge/ledger.js";

it("notifies dynamic concurrency subscribers when a background command releases its seat", () => {
  const dir = mkdtempSync(join(tmpdir(), "dynamic-seat-"));
  const ledger = new ForgeLedger(join(dir, "ledger.sqlite"));
  const manager = new AgentManager(undefined, 1);
  try {
    ledger.createRun({ runId: "run", project: dir, parentSession: "session" });
    const generation = ledger.acquireControl("run", "owner");
    manager.setPersistence(ledger, "run", generation);
    const ctx: any = { cwd: dir, sessionManager: { getSessionId: () => "session" } };
    const notify = vi.fn();
    const unsubscribe = manager.onConcurrencyChanged(notify);
    const seat = manager.admitBackgroundCommand({ ctx, cwd: dir, requestId: "command" });
    expect(seat.ok).toBe(true);
    if (!seat.ok) throw new Error(seat.code);
    expect(seat.release()).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(seat.release()).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    unsubscribe();
  } finally {
    manager.dispose();
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
