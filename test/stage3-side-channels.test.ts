import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { SubagentScheduler } from "../src/schedule.js";
import { ScheduleStore } from "../src/schedule-store.js";
import { AgentManager } from "../src/agent-manager.js";

const dirs: string[] = [];
async function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "stage3-side-"));
  dirs.push(dir);
  const store = await ScheduleStore.create(path.join(dir, "schedules.json"));
  const scheduler = new SubagentScheduler();
  const pi = { events: { emit: vi.fn() } } as any;
  const ctx = { cwd: dir, modelRegistry: { find: vi.fn(), getAll: () => [], getAvailable: () => [] }, sessionManager: { getSessionId: () => "sess-1" } } as any;
  return { dir, store, scheduler, pi, ctx };
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); });

describe("stage3 schedule source, permission, quota and cancellation", () => {
  it("skips overlapping fires and cancels a running job agent on disable and remove", async () => {
    const { store, scheduler, pi, ctx } = await setup();
    const pending = new Map<string, { resolve: () => void; record: any }>();
    let n = 0;
    const manager = {
      abort: vi.fn(),
      spawn: vi.fn(() => {
        const id = `agent-${++n}`;
        let resolve!: () => void;
        const promise = new Promise<string>(r => { resolve = () => r(""); });
        const record = { status: "running", promise };
        pending.set(id, { resolve, record });
        return id;
      }),
      getRecord: vi.fn((id: string) => pending.get(id)?.record),
    } as any;
    await scheduler.start(pi, ctx, manager, store);
    const job = await scheduler.addJob({ name: "side", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "x", enabled: true });
    try {
      const first = (scheduler as any).executeJob(job.id);
      const overlapping = (scheduler as any).executeJob(job.id);
      await overlapping;
      await vi.waitFor(() => expect(manager.spawn).toHaveBeenCalledTimes(1));
      expect(manager.spawn).toHaveBeenCalledTimes(1);
      const agentId = manager.spawn.mock.results[0].value;
      await scheduler.updateJob(job.id, { enabled: false });
      expect(manager.abort).toHaveBeenCalledWith(agentId);
      expect(scheduler.list().find(j => j.id === job.id)?.enabled).toBe(false);
      pending.get(agentId)!.record.status = "stopped";
      pending.get(agentId)!.resolve();
      await first;

      const job2 = await scheduler.addJob({ name: "side2", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "x", enabled: true });
      const run2 = (scheduler as any).executeJob(job2.id);
      await vi.waitFor(() => expect(manager.spawn).toHaveBeenCalledTimes(2));
      const agentId2 = manager.spawn.mock.results[1].value;
      expect(await scheduler.removeJob(job2.id)).toBe(true);
      expect(manager.abort).toHaveBeenCalledWith(agentId2);
      pending.get(agentId2)!.record.status = "stopped";
      pending.get(agentId2)!.resolve();
      await run2;
    } finally { scheduler.stop(); }
  });

  it("rechecks enabled after persisting running and does not spawn a disabled job", async () => {
    const { store, scheduler, pi, ctx } = await setup();
    const manager = { abort: vi.fn(), spawn: vi.fn(), getRecord: vi.fn() } as any;
    await scheduler.start(pi, ctx, manager, store);
    const job = await scheduler.addJob({ name: "disabled-race", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "x", enabled: true });
    try {
      const original = store.update.bind(store);
      let flipped = false;
      (store as any).update = async (id: string, patch: any) => {
        const result = await original(id, patch);
        if (!flipped && patch?.lastStatus === "running") {
          flipped = true;
          await original(id, { enabled: false });
        }
        return result;
      };
      await (scheduler as any).executeJob(job.id);
      expect(manager.spawn).not.toHaveBeenCalled();
      expect(flipped).toBe(true);
      expect(scheduler.list().find(j => j.id === job.id)?.lastStatus).toBe("error");
    } finally { scheduler.stop(); }
  });

  it("propagates runtime gate denial through the real manager without spawning", async () => {
    const { store, scheduler, pi, ctx } = await setup();
    const manager = new AgentManager();
    manager.stopDispatch();
    await scheduler.start(pi, ctx, manager, store);
    const job = await scheduler.addJob({ name: "gated", description: "x", schedule: "1h", subagent_type: "general-purpose", prompt: "x", enabled: true });
    try {
      await expect((scheduler as any).executeJob(job.id)).resolves.toBeUndefined();
      expect(manager.listAgents()).toHaveLength(0);
      expect(scheduler.list().find(j => j.id === job.id)?.lastStatus).toBe("error");
      expect(pi.events.emit).toHaveBeenCalledWith("subagents:scheduled", expect.objectContaining({ type: "error", jobId: job.id }));
    } finally { scheduler.stop(); manager.dispose(); }
  });
});
