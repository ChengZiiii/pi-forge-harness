import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentManager } from "../src/agent-manager.js";
import { ForgeLedger } from "../src/forge/ledger.js";
import { CONCURRENCY_KINDS, type ConcurrencyLimit } from "../src/execution-preferences.js";

it("counts unresolved dispatch IDs once per category, restores overrides and clears without disturbing siblings", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "forge-classified-"));
  const file = path.join(dir, "ledger.sqlite");
  let ledger = new ForgeLedger(file);
  const manager = new AgentManager(undefined, 1);
  const wake = vi.fn();
  try {
    ledger.createRun({ runId: "r", project: dir, parentSession: "s" });
    const generation = ledger.acquireControl("r", "owner");
    manager.setPersistence(ledger, "r", generation);
    manager.setConcurrencyResolver((kind, run) => ({ value: run ?? 1, source: run === undefined ? "session" : "run" }));
    manager.setBackgroundSeatListener(wake);
    for (const root of ["a", "b"]) {
      ledger.workflowBind("r", generation, "s", root, JSON.stringify({ object: root, session: "s", rootId: root,
        mode: "swarm", generation: 1, paused: false, stopped: false, consumed: [],
        swarm: { state: "active", tasks: [], seats: 10 } }));
    }
    const reserve = (kind: typeof CONCURRENCY_KINDS[number], id: string, limit: ConcurrencyLimit, root?: string) => {
      ledger.defineTask("r", generation, id, "{}");
      ledger.reserve({ runId: "r", taskId: id, dispatchId: id, generation, attempt: 1 }, [], { seat: { kind, root, limit } });
    };
    for (const kind of CONCURRENCY_KINDS) {
      reserve(kind, kind, 1, kind === "swarm" ? "a" : undefined);
      expect(manager.getConcurrency(kind)).toMatchObject({ active: 1, full: true });
      expect(() => reserve(kind, `extra-${kind}`, 1)).toThrow(/seat release/);
    }
    manager.setRunConcurrency("s", "a", 8);
    for (let i = 1; i < 8; i++) reserve("swarm", `job-${i}`, 8, "a");
    expect(manager.setRunConcurrency("s", "a", 3)).toMatchObject({ active: 8, local: 8, full: true, programSeats: 10 });
    expect(manager.setRunConcurrency("s", "a", 8)).toMatchObject({ active: 8, full: true });
    expect(manager.setRunConcurrency("s", "a", "unlimited")).toMatchObject({ active: 8, full: false, source: "run" });
    expect(manager.getRunConcurrency("s", "b")).toMatchObject({ active: 8, local: 0, value: 1, full: true });
    expect(() => manager.setRunConcurrency("other", "a", 8)).toThrow();
    expect(() => manager.setRunConcurrency("s", "a", 0)).toThrow();
    expect(wake).toHaveBeenCalledTimes(4);
    ledger.releaseControl("r", "owner", generation);
    manager.clearPersistence();
    ledger.close();
    ledger = new ForgeLedger(file);
    const recovered = ledger.acquireControl("r", "next");
    manager.setPersistence(ledger, "r", recovered);
    expect(manager.getRunConcurrency("s", "a")).toMatchObject({ value: "unlimited", active: 8 });
    expect(manager.setRunConcurrency("s", "a", undefined)).toMatchObject({ source: "session", value: 1 });
    ledger.confirmStopped("job-1", "verified");
    ledger.confirmStopped("job-1", "duplicate");
    expect(manager.getConcurrency("swarm").active).toBe(7);
    expect(manager.getConcurrency("agent").active).toBe(1);
  } finally {
    manager.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true });
  }
});
