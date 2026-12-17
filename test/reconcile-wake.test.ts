import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ForgeLedger } from "../src/forge/ledger.js";
import { WakeCoordinator } from "../src/forge/reconcile-wake.js";

afterEach(() => vi.useRealTimers());
describe("wake reconciliation", () => {
  it("claims once, bounds observation without duplicate submission, and confirms on start", () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(path.join(tmpdir(), "forge-wake-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "owner");
    ledger.queueWake("r", generation, "one");
    ledger.queueWake("r", generation, "two");
    const submit = vi.fn();
    const wake = new WakeCoordinator(ledger, "r", generation, submit, () => true);
    try {
      wake.request(); wake.request();
      expect(submit).toHaveBeenCalledTimes(1);
      expect(ledger.getWake("r", "one")?.state).toBe("claimed");
      expect(ledger.getWake("r", "two")?.state).toBe("claimed");
      vi.advanceTimersByTime(3000);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(ledger.getWake("r", "one")?.state).toBe("claimed");
      wake.observed("other");
      expect(ledger.getWake("r", "one")?.state).toBe("claimed");
      wake.observed("one");
      expect(ledger.getWake("r", "one")?.state).toBe("settled");
      expect(ledger.getWake("r", "two")?.state).toBe("settled");
    } finally { wake.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("retries only a confirmed pre-submission refusal and preserves unknown delivery on stop", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-wake-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "owner");
    ledger.queueWake("r", generation, "one");
    const submit = vi.fn().mockReturnValueOnce(false).mockImplementationOnce(() => { throw new Error("unknown delivery"); });
    const wake = new WakeCoordinator(ledger, "r", generation, submit, () => true);
    try {
      wake.request();
      expect(ledger.getWake("r", "one")?.state).toBe("pending");
      wake.request(); wake.request();
      expect(submit).toHaveBeenCalledTimes(2);
      expect(ledger.getWake("r", "one")?.state).toBe("claimed");
      wake.dispose(); wake.request();
      expect(submit).toHaveBeenCalledTimes(2);
      expect(ledger.getWake("r", "one")?.state).toBe("claimed");
    } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("holds late wakes while paused without affecting another run", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-wake-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "a", project: dir, parentSession: "a" });
    ledger.createRun({ runId: "b", project: dir, parentSession: "b" });
    const a = ledger.acquireControl("a", "a"), b = ledger.acquireControl("b", "b");
    const submitA = vi.fn(), submitB = vi.fn();
    const wakeA = new WakeCoordinator(ledger, "a", a, submitA, () => true);
    const wakeB = new WakeCoordinator(ledger, "b", b, submitB, () => true);
    try {
      wakeA.pause();
      ledger.queueWake("a", a, "late"); ledger.queueWake("b", b, "other");
      wakeA.request(); wakeB.request();
      expect(submitA).not.toHaveBeenCalled();
      expect(ledger.getWake("a", "late")?.state).toBe("pending");
      expect(submitB).toHaveBeenCalledTimes(1);
      wakeA.resume(); wakeA.request();
      expect(submitA).toHaveBeenCalledTimes(1);
    } finally { wakeA.dispose(); wakeB.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("does not submit ineligible wakes", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-wake-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "owner");
    ledger.queueWake("r", generation, "consumed");
    const submit = vi.fn();
    const wake = new WakeCoordinator(ledger, "r", generation, submit, () => false);
    try { wake.request(); expect(submit).not.toHaveBeenCalled(); }
    finally { wake.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("releases an invalidated pre-submit wake and submits at most once after eligibility returns", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-wake-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "owner");
    ledger.queueWake("r", generation, "goal:one:event");
    let allow = false;
    const submit = vi.fn(() => allow);
    const wake = new WakeCoordinator(ledger, "r", generation, submit, () => true);
    try {
      wake.request();
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenLastCalledWith("goal:one:event");
      expect(ledger.getWake("r", "goal:one:event")).toEqual({ state: "pending", generation: null });
      allow = true;
      wake.request();
      expect(submit).toHaveBeenCalledTimes(2);
      expect(ledger.getWake("r", "goal:one:event")?.state).toBe("claimed");
      wake.observed("goal:one:event");
      expect(ledger.getWake("r", "goal:one:event")?.state).toBe("settled");
    } finally { wake.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("persists unknown submission diagnostics and blocks a second wake after restart", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-wake-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "owner");
    ledger.queueWake("r", generation, "goal:one:event-1");
    const submit = vi.fn(() => { throw new Error("host send failed"); });
    const first = new WakeCoordinator(ledger, "r", generation, submit, () => true);
    try {
      first.request();
      expect(submit).toHaveBeenCalledTimes(1);
      expect(ledger.getWake("r", "goal:one:event-1")).toEqual({ state: "claimed", generation });
      expect(ledger.wakeDiagnostics("r")).toMatchObject([{ wakeId: "goal:one:event-1", state: "claimed", reason: expect.stringMatching(/submission outcome unknown: host send failed.*not resent/) }]);
      ledger.queueWake("r", generation, "goal:one:event-2");
      const afterRestart = new WakeCoordinator(ledger, "r", generation, vi.fn(), () => true);
      try {
        afterRestart.request();
        expect(ledger.getWake("r", "goal:one:event-2")?.state).toBe("pending");
        expect(ledger.claimedWakes("r")).toEqual(["goal:one:event-1"]);
        expect(ledger.wakeDiagnostics("r").filter(item => item.state === "claimed")).toHaveLength(1);
      } finally { afterRestart.dispose(); }
    } finally { first.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it("records submission observations without consuming receipts", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-wake-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "owner");
    ledger.queueWake("r", generation, "goal:one:event");
    const wake = new WakeCoordinator(ledger, "r", generation, () => true, () => true);
    try {
      wake.request();
      expect(ledger.wakeDiagnostics("r")[0]).toMatchObject({ wakeId: "goal:one:event", state: "claimed", reason: "submitted; awaiting delivery observation" });
      wake.observed("goal:one:event");
      expect(ledger.wakeDiagnostics("r")[0]).toMatchObject({ state: "settled" });
    } finally { wake.dispose(); ledger.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
