/**
 * schedule.test.ts — SubagentScheduler engine.
 *
 * Tests:
 *   - Static format parsers (cron / relative / interval / detection)
 *   - Job lifecycle (add / update / remove / cleanup)
 *   - Fire path (interval, one-shot) with mocked AgentManager + fake timers
 *   - Past-timestamp rejection
 *   - One-shot auto-disable
 *   - Concurrency-bypass option flows through to manager.spawn
 */

import { mkdtempSync, rmSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SubagentScheduler } from "../src/schedule.js";
import { ScheduleStore } from "../src/schedule-store.js";

function makeMockManager() {
  const spawnFn = vi.fn(() => `agent-${Math.random().toString(36).slice(2, 10)}`);
  return {
    spawn: spawnFn,
    getRecord: vi.fn(() => ({ promise: Promise.resolve("done") })),
  } as any;
}

function makeMockPi() {
  return {
    events: { emit: vi.fn() },
  } as any;
}

function makeMockCtx() {
  return {
    cwd: "/tmp",
    modelRegistry: { find: vi.fn(), getAll: () => [], getAvailable: () => [] },
    sessionManager: { getSessionId: () => "sess-1" },
  } as any;
}

describe("SubagentScheduler — static format parsers", () => {
  it("parseRelativeTime accepts +Ns/Nm/Nh/Nd and rejects bare numbers", () => {
    const before = Date.now();
    const iso = SubagentScheduler.parseRelativeTime("+10s");
    expect(iso).not.toBeNull();
    const t = new Date(iso!).getTime();
    expect(t - before).toBeGreaterThanOrEqual(9_000);
    expect(t - before).toBeLessThanOrEqual(11_000);

    expect(SubagentScheduler.parseRelativeTime("+5m")).not.toBeNull();
    expect(SubagentScheduler.parseRelativeTime("+1h")).not.toBeNull();
    expect(SubagentScheduler.parseRelativeTime("+2d")).not.toBeNull();

    // Bare digits / wrong unit / no plus → null
    expect(SubagentScheduler.parseRelativeTime("10s")).toBeNull();
    expect(SubagentScheduler.parseRelativeTime("+5x")).toBeNull();
    expect(SubagentScheduler.parseRelativeTime("hello")).toBeNull();
  });

  it("parseInterval converts unit-suffixed strings to milliseconds", () => {
    expect(SubagentScheduler.parseInterval("10s")).toBe(10_000);
    expect(SubagentScheduler.parseInterval("5m")).toBe(300_000);
    expect(SubagentScheduler.parseInterval("1h")).toBe(3_600_000);
    expect(SubagentScheduler.parseInterval("2d")).toBe(172_800_000);

    expect(SubagentScheduler.parseInterval("+5m")).toBeNull();   // relative isn't an interval
    expect(SubagentScheduler.parseInterval("5x")).toBeNull();
    expect(SubagentScheduler.parseInterval("five-minutes")).toBeNull();
  });

  it("validateCronExpression rejects non-6-field expressions", () => {
    expect(SubagentScheduler.validateCronExpression("* * * * *").valid).toBe(false);  // 5 fields
    expect(SubagentScheduler.validateCronExpression("0 0 9 * * 1").valid).toBe(true);
    expect(SubagentScheduler.validateCronExpression("0 0 9 * * *").valid).toBe(true);
    expect(SubagentScheduler.validateCronExpression("not-a-cron").valid).toBe(false);
  });

  it("detectSchedule tags type and normalizes input", () => {
    expect(SubagentScheduler.detectSchedule("+10m").type).toBe("once");
    expect(SubagentScheduler.detectSchedule("5m").type).toBe("interval");
    expect(SubagentScheduler.detectSchedule("5m").intervalMs).toBe(300_000);
    expect(SubagentScheduler.detectSchedule("0 0 9 * * 1").type).toBe("cron");

    const iso = "2099-01-01T00:00:00.000Z";
    const r = SubagentScheduler.detectSchedule(iso);
    expect(r.type).toBe("once");
    expect(r.normalized).toBe(iso);

    expect(() => SubagentScheduler.detectSchedule("garbage")).toThrow(/Invalid schedule/);
  });
});

describe.skipIf(process.platform !== "win32")("Windows schedule lock contention", () => {
  it("retries transient mkdir EPERM without bypassing the directory lock", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "schedule-lock-"));
    const path = join(tmp, "s.json");
    const store = await ScheduleStore.create(path);
    const mkdir = fs.mkdir.bind(fs);
    let failures = 0;
    const spy = vi.spyOn(fs, "mkdir").mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
      if (String(args[0]) === `${path}.lock` && failures++ < 2) {
        throw Object.assign(new Error("transient"), { code: "EPERM" });
      }
      return mkdir(...args);
    });
    try {
      await store.add({ id: "a", name: "a", description: "x", schedule: "1h", scheduleType: "interval", subagent_type: "general-purpose", prompt: "x", enabled: true, createdAt: new Date().toISOString(), runCount: 0 });
      expect(failures).toBe(3);
      expect((await ScheduleStore.create(path)).list()).toHaveLength(1);
    } finally {
      spy.mockRestore();
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("propagates persistent mkdir EPERM after bounded retries", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "schedule-lock-"));
    const path = join(tmp, "s.json");
    const store = await ScheduleStore.create(path);
    const mkdir = fs.mkdir.bind(fs);
    const denied = Object.assign(new Error("permission denied"), { code: "EPERM" });
    let attempts = 0;
    const spy = vi.spyOn(fs, "mkdir").mockImplementation(async (...args: Parameters<typeof fs.mkdir>) => {
      if (String(args[0]) === `${path}.lock`) { attempts++; throw denied; }
      return mkdir(...args);
    });
    try {
      await expect(store.add({ id: "a", name: "a", description: "x", schedule: "1h", scheduleType: "interval", subagent_type: "general-purpose", prompt: "x", enabled: true, createdAt: new Date().toISOString(), runCount: 0 })).rejects.toBe(denied);
      expect(attempts).toBe(6);
      expect(store.list()).toEqual([]);
    } finally {
      spy.mockRestore();
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("SubagentScheduler — lifecycle", () => {
  let tmp: string;
  let store: ScheduleStore;
  let scheduler: SubagentScheduler;
  let manager: any;
  let pi: any;
  let ctx: any;

  beforeEach(async () => {
    vi.useFakeTimers();
    tmp = mkdtempSync(join(tmpdir(), "scheduler-test-"));
    store = await ScheduleStore.create(join(tmp, "s.json"));
    scheduler = new SubagentScheduler();
    manager = makeMockManager();
    pi = makeMockPi();
    ctx = makeMockCtx();
    await scheduler.start(pi, ctx, manager, store);
  });

  afterEach(() => {
    vi.useRealTimers();
    scheduler.stop();
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("isActive() reports start/stop state", async () => {
    expect(scheduler.isActive()).toBe(true);
    scheduler.stop();
    expect(scheduler.isActive()).toBe(false);
  });

  it("addJob persists, arms, and emits added event", async () => {
    const job = await scheduler.addJob({
      name: "j1",
      description: "test",
      schedule: "1h",
      subagent_type: "general-purpose",
      prompt: "hi",
    });
    expect(job.scheduleType).toBe("interval");
    expect(scheduler.list()).toHaveLength(1);
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "added" }));
  });

  it("addJob rejects duplicate names", async () => {
    await scheduler.addJob({ name: "j1", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "p" });
    await expect(scheduler.addJob({
      name: "j1", description: "y", schedule: "2h", subagent_type: "general-purpose", prompt: "p2",
    })).rejects.toThrow(/already exists/);
  });

  it("removeJob clears the job and emits removed", async () => {
    const job = await scheduler.addJob({ name: "j1", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "p" });
    expect(await scheduler.removeJob(job.id)).toBe(true);
    expect(scheduler.list()).toEqual([]);
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "removed", jobId: job.id }));
  });

  it("updateJob({enabled: false}) unschedules but keeps the record", async () => {
    const job = await scheduler.addJob({ name: "j1", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "p" });
    await scheduler.updateJob(job.id, { enabled: false });
    expect(scheduler.list()[0].enabled).toBe(false);
    expect(scheduler.getNextRun(job.id)).toBeUndefined();
  });

  // Regression: getNextRun on a freshly-created interval used to return undefined
  // (the lastRun-based branch needs lastRun, which is undefined before first fire),
  // surfacing as "Next run: (unknown)" in the agent's create-response.
  it("getNextRun returns an approximate future time for a fresh interval (no lastRun yet)", async () => {
    const before = Date.now();
    const job = await scheduler.addJob({
      name: "fresh-interval", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "p",
    });
    const next = scheduler.getNextRun(job.id);
    expect(next).toBeDefined();
    const t = new Date(next!).getTime();
    // Should be ~now + 1h, with a small tolerance for the time spent in the call
    expect(t - before).toBeGreaterThanOrEqual(3_600_000 - 100);
    expect(t - before).toBeLessThanOrEqual(3_600_000 + 100);
  });

  it("getNextRun follows the armed interval, not completion history", async () => {
    const job = await scheduler.addJob({
      name: "ran-once", description: "x", schedule: "1h",
      subagent_type: "general-purpose", prompt: "p",
    });
    const lastRun = new Date(Date.now() - 30 * 60_000).toISOString(); // 30m ago
    const before = Date.now();
    await scheduler.updateJob(job.id, { lastRun });
    const next = scheduler.getNextRun(job.id);
    expect(Date.parse(next!)).toBeGreaterThanOrEqual(before + 3_600_000);
  });

  it("keeps interval display stable and admits distinct adjacent slots without duplicate dispatch", async () => {
    const job = await scheduler.addJob({ name: "slots", description: "x", schedule: "1m", subagent_type: "general-purpose", prompt: "p" });
    const next = scheduler.getNextRun(job.id);
    vi.setSystemTime(Date.now() + 1000);
    expect(scheduler.getNextRun(job.id)).toBe(next);
    const fire = (scheduler as any).executeJob.bind(scheduler);
    await fire(job.id, 60_000);
    await fire(job.id, 60_000);
    await fire(job.id, 120_000);
    expect(manager.spawn).toHaveBeenCalledTimes(2);
  });

  it("passes explicit token and inherit settings to the scheduled worker", async () => {
    const job = await scheduler.addJob({ name: "budget", description: "x", schedule: "1m", subagent_type: "general-purpose", prompt: "p", model: "inherit", max_tokens: 0 });
    await (scheduler as any).executeJob(job.id, 60_000);
    expect(manager.spawn.mock.calls[0][4]).toMatchObject({ model: undefined, maxSpendTokens: 0 });
  });

  it("does not dispatch after stop wins while running state is being saved", async () => {
    const job = await scheduler.addJob({ name: "cancel-save", description: "x", schedule: "1m", subagent_type: "general-purpose", prompt: "p" });
    let release!: () => void;
    const original = store.update.bind(store);
    const update = vi.spyOn(store, "update").mockImplementation(async (id, patch) => {
      if (patch.lastStatus === "running") await new Promise<void>(resolve => { release = resolve; });
      return original(id, patch);
    });
    const fire = (scheduler as any).executeJob(job.id, 60_000);
    scheduler.stop();
    release();
    await fire;
    expect(manager.spawn).not.toHaveBeenCalled();
    update.mockRestore();
  });

  it("reports settlement write failure without dispatching again", async () => {
    const job = await scheduler.addJob({ name: "save-error", description: "x", schedule: "1m", subagent_type: "general-purpose", prompt: "p" });
    const original = store.update.bind(store);
    vi.spyOn(store, "update").mockImplementation(async (id, patch) => {
      if (patch.lastStatus === "success") throw new Error("settlement unavailable");
      return original(id, patch);
    });
    await (scheduler as any).executeJob(job.id, 60_000);
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "error", error: "settlement unavailable" }));
  });

  it("rejects past one-shot timestamps upfront — no record created", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    await expect(scheduler.addJob({
      name: "past", description: "x", schedule: past, subagent_type: "general-purpose", prompt: "p",
    })).rejects.toThrow(/in the past/);
    // No dead-on-arrival record left behind
    expect(scheduler.list()).toEqual([]);
  });

  // The safety net in scheduleJob's past-branch only fires on store reload —
  // a once-job persisted with a future ISO whose time has now passed (process
  // restart after the trigger window). detectSchedule rejects past timestamps
  // at create time, so this is the only remaining production path.

  describe("SubagentScheduler — bounds (CVE-005)", () => {
    it("updateJob enforces input bounds", async () => {
      const job = await scheduler.addJob({
        name: "test", description: "test", schedule: "+10m",
        subagent_type: "general-purpose", prompt: "x",
      });

      await expect(scheduler.updateJob(job.id, { prompt: "c".repeat(50001) }))
        .rejects.toThrow(/Prompt must be a string <= 50000 characters/);

      await expect(scheduler.updateJob(job.id, { name: "n".repeat(101) }))
        .rejects.toThrow(/Schedule name must be a string <= 100 characters/);

      await expect(scheduler.updateJob(job.id, { description: "d".repeat(501) }))
        .rejects.toThrow(/Description must be a string <= 500 characters/);
    });

    it("enforces MAX_SCHEDULES concurrently (TOCTOU protection)", { timeout: 15000 }, async () => {
      // Seed the real store once; only the ten competing additions are under test.
      scheduler.stop();
      const jobs = Array.from({ length: 99 }, (_, i) => ({
        ...scheduler.buildJob({ name: `filler-${i}`, description: "x", schedule: "+10m", subagent_type: "general-purpose", prompt: "x" }),
        enabled: false,
      }));
      const path = join(tmp, "s.json");
      await fs.writeFile(path, JSON.stringify({ version: 1, jobs }));
      store = await ScheduleStore.create(path);
      await scheduler.start(pi, ctx, manager, store);
      expect(scheduler.list()).toHaveLength(99);

      // Now we have 99 jobs. MAX_SCHEDULES is 100.
      // Fire 10 concurrent requests.
      const concurrentPromises = [];
      for(let i = 0; i < 10; i++) {
        concurrentPromises.push(scheduler.addJob({
          name: `concurrent-${i}`,
          description: "x",
          schedule: "+10m",
          subagent_type: "general-purpose",
          prompt: "x"
        }).then(() => true).catch(_e => false)); // resolve true if success, false if error
      }

      vi.useRealTimers();
      const results = await Promise.all(concurrentPromises);
      vi.useFakeTimers();
      const successes = results.filter(r => r).length;

      expect(successes).toBe(1); // Only 1 should have succeeded
      expect(scheduler.list().length).toBe(100);
    });

    it("enforces unique names concurrently", { timeout: 15000 }, async () => {
      // Fire 10 concurrent requests with the SAME name
      const concurrentPromises = [];
      for(let i = 0; i < 10; i++) {
        concurrentPromises.push(scheduler.addJob({
          name: `unique-name-test`,
          description: "x",
          schedule: "+10m",
          subagent_type: "general-purpose",
          prompt: "x"
        }).then(() => true).catch(_e => false));
      }

      vi.useRealTimers();
      const results = await Promise.all(concurrentPromises);
      vi.useFakeTimers();
      const successes = results.filter(r => r).length;

      expect(successes).toBe(1);
    });
  });

  it("disables a previously-enabled one-shot reloaded from disk past its time", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    // Direct store insert bypasses addJob's upfront validation, mimicking a
    // record that was valid when written but is now stale on reload.
    await store.add({
      id: "reload-test",
      name: "reload",
      description: "reload",
      schedule: past,
      scheduleType: "once",
      subagent_type: "general-purpose",
      prompt: "x",
      enabled: true,
      createdAt: past,
      runCount: 0,
    });
    // Re-arm: stop drops timers, start re-reads store.list() and calls scheduleJob
    // for every enabled job → the past-branch fires for our seeded record.
    scheduler.stop();
    await scheduler.start(pi, ctx, manager, store);

    const reloaded = scheduler.list().find(j => j.id === "reload-test");
    expect(reloaded?.enabled).toBe(false);
    expect(reloaded?.lastStatus).toBe("error");
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: "reload-test", error: expect.stringMatching(/in the past/),
    }));
  });
});

/** Wait for a predicate, polling at 5ms intervals, with a deadline. */
async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise(r => setTimeout(r, 5));
  }
}

describe("SubagentScheduler — fire path", () => {
  let tmp: string;
  let store: ScheduleStore;
  let scheduler: SubagentScheduler;
  let manager: any;
  let pi: any;
  let ctx: any;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "scheduler-fire-"));
    store = await ScheduleStore.create(join(tmp, "s.json"));
    scheduler = new SubagentScheduler();
    manager = makeMockManager();
    pi = makeMockPi();
    ctx = makeMockCtx();
    await scheduler.start(pi, ctx, manager, store);
  });

  afterEach(() => {
    scheduler.stop();
    // maxRetries + retryDelay handles Windows file-locking races where the
    // fs.mkdir lock directory is briefly held open after release.
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("interval jobs fire repeatedly via setInterval", async () => {
    const job = await scheduler.addJob({
      name: "every-10ms", description: "tick", schedule: "10s",
      subagent_type: "general-purpose", prompt: "tick",
    });
    // Override with a 10ms interval for fast testing
    await scheduler.updateJob(job.id, { intervalMs: 10, schedule: "10ms" });

    expect(manager.spawn).toHaveBeenCalledTimes(0);
    await waitFor(() => manager.spawn.mock.calls.length >= 1);
    await waitFor(() => manager.spawn.mock.calls.length >= 3);
  });

  it("one-shot fires once and auto-disables", async () => {
    const future = new Date(Date.now() + 1000).toISOString();
    const job = await scheduler.addJob({
      name: "soon", description: "once", schedule: future,
      subagent_type: "general-purpose", prompt: "once",
    });

    await waitFor(() => manager.spawn.mock.calls.length === 1);

    // The auto-disable happens inside the async Cron callback after executeJob
    // completes and its store updates are flushed.
    await waitFor(() => scheduler.list().find(j => j.id === job.id)?.enabled === false);

    // Subsequent time should not fire again (one-shot auto-disabled)
    await new Promise(r => setTimeout(r, 200));
    expect(manager.spawn).toHaveBeenCalledTimes(1);
  });

  it("fire respects normal concurrency queue limits (no bypassQueue)", async () => {
    const job = await scheduler.addJob({
      name: "every-10ms", description: "x", schedule: "10s",
      subagent_type: "general-purpose", prompt: "x",
    });
    await scheduler.updateJob(job.id, { intervalMs: 10, schedule: "10ms" });

    await waitFor(() => manager.spawn.mock.calls.length >= 1);
    const optsArg = manager.spawn.mock.calls[0][4];
    expect(optsArg.bypassQueue).not.toBe(true);
    expect(optsArg.isBackground).toBe(true);

    // Clean up so pending intervals don't leak to other tests
    scheduler.stop();
  });

  it("disabled jobs do not fire", async () => {
    const future = new Date(Date.now() + 1000).toISOString();
    const job = await scheduler.addJob({
      name: "off", description: "x", schedule: future,
      subagent_type: "general-purpose", prompt: "x",
    });
    await scheduler.updateJob(job.id, { enabled: false });
    await new Promise(r => setTimeout(r, 300));
    expect(manager.spawn).toHaveBeenCalledTimes(0);
  });

  it("emits fired event with agentId on successful spawn", async () => {
    const future = new Date(Date.now() + 1000).toISOString();
    await scheduler.addJob({
      name: "fire-once", description: "x", schedule: future,
      subagent_type: "general-purpose", prompt: "x",
    });
    await waitFor(() => manager.spawn.mock.calls.length >= 1);
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "fired", name: "fire-once", agentId: expect.stringMatching(/^agent-/),
    }));
  });

  it("records lastStatus error and emits when manager.spawn throws", async () => {
    manager.spawn.mockImplementationOnce(() => { throw new Error("no slots"); });
    const future = new Date(Date.now() + 1000).toISOString();
    const job = await scheduler.addJob({
      name: "boom", description: "x", schedule: future,
      subagent_type: "general-purpose", prompt: "x",
    });

    // The spawn-throw path does await store.update inside executeJob's catch
    await waitFor(() => scheduler.list().find(j => j.id === job.id)?.lastStatus === "error");
    expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({
      type: "error", jobId: job.id, error: "no slots",
    }));
  });

  // ── Status reflection from record.status (regression for bug #1) ────
  // The real AgentManager's promise *always* resolves (its .catch returns ""),
  // so the schedule's success/error must be inferred from `record.status`,
  // not from promise resolution. These two tests model that contract.
  describe("infers success vs error from record.status, not promise resolution", () => {
    type FakeRecord = { status: string; promise: Promise<string>; resolve: () => void };

    function installFaithfulMock(): Map<string, FakeRecord> {
      const records = new Map<string, FakeRecord>();
      manager.spawn.mockImplementation(() => {
        const id = `agent-${Math.random().toString(36).slice(2, 10)}`;
        let resolve!: () => void;
        const promise = new Promise<string>(r => { resolve = () => r(""); });
        records.set(id, { status: "running", promise, resolve });
        return id;
      });
      manager.getRecord.mockImplementation((id: string) => records.get(id));
      return records;
    }

    it("records lastStatus 'error' when the agent terminates with status='error'", async () => {
      const records = installFaithfulMock();
      const future = new Date(Date.now() + 1000).toISOString();
      const job = await scheduler.addJob({
        name: "fail-job", description: "x", schedule: future,
        subagent_type: "general-purpose", prompt: "x",
      });

      await waitFor(() => manager.spawn.mock.calls.length === 1);

      // The agent ran and ended in error
      const r = [...records.values()][0];
      r.status = "error";
      r.resolve();

      // Wait for finalize to complete
      await waitFor(() => scheduler.list().find(j => j.id === job.id)?.lastStatus === "error");
    });

    it("records lastStatus 'success' when the agent terminates with status='completed'", async () => {
      const records = installFaithfulMock();
      const future = new Date(Date.now() + 1000).toISOString();
      const job = await scheduler.addJob({
        name: "ok-job", description: "x", schedule: future,
        subagent_type: "general-purpose", prompt: "x",
      });

      await waitFor(() => manager.spawn.mock.calls.length === 1);
      const r = [...records.values()][0];
      r.status = "completed";
      r.resolve();

      await waitFor(() => scheduler.list().find(j => j.id === job.id)?.lastStatus === "success");
    });


    it("records lastStatus 'error' when the manager's runAgent promise rejects", async () => {
      const future = new Date(Date.now() + 1000).toISOString();
      let rejectPromise: (reason?: any) => void;
      const promise = new Promise((_, r) => { rejectPromise = r; });

      // Prevent unhandled promise rejection warnings in the test runner
      promise.catch(() => {});

      manager.spawn.mockImplementationOnce(() => "agent-reject");
      manager.getRecord.mockImplementation((id) => {
        if (id === "agent-reject") return { promise, status: "running" };
        return { promise: Promise.resolve("") };
      });

      const job = await scheduler.addJob({
        name: "reject-job", description: "x", schedule: future,
        subagent_type: "general-purpose", prompt: "x",
      });

      await waitFor(() => manager.spawn.mock.calls.length === 1);

      rejectPromise(new Error("runAgent promise rejection"));

      await waitFor(() => scheduler.list().find(j => j.id === job.id)?.lastStatus === "error");
    });

    it("treats aborted and stopped as errors (terminal failure states)", async () => {
      const records = installFaithfulMock();
      // Use the same +1000ms margin as the other fire-path tests: Windows CI can
      // spend >200ms in addJob I/O, which made `Date.now() + 200` already-past by
      // the second addJob call. Keep the margin inside waitFor's poll budget below
      // so both jobs still fire before the deadline (a larger margin than the
      // waitFor timeout would time out deterministically on every platform).
      const futureA = new Date(Date.now() + 1000).toISOString();
      const futureB = new Date(Date.now() + 1000).toISOString();
      const a = await scheduler.addJob({
        name: "abort-job", description: "x", schedule: futureA,
        subagent_type: "general-purpose", prompt: "x",
      });
      const b = await scheduler.addJob({
        name: "stop-job", description: "x", schedule: futureB,
        subagent_type: "general-purpose", prompt: "x",
      });

      await waitFor(() => manager.spawn.mock.calls.length >= 2);
      const recs = [...records.values()];
      recs[0].status = "aborted";
      recs[0].resolve();
      recs[1].status = "stopped";
      recs[1].resolve();

      await waitFor(() => {
        const list = scheduler.list();
        return list.find(j => j.id === a.id)?.lastStatus === "error"
            && list.find(j => j.id === b.id)?.lastStatus === "error";
      });
    });
  });
});

describe("SubagentScheduler — stopped state", () => {
  it("throws on mutation when not started", async () => {
    const scheduler = new SubagentScheduler();
    await expect(scheduler.addJob({
      name: "x", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "p",
    })).rejects.toThrow(/not started/);
  });

  it("list() returns empty array when not started", () => {
    const scheduler = new SubagentScheduler();
    expect(scheduler.list()).toEqual([]);
  });
});
