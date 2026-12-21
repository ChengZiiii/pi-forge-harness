import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildWorkersSnapshot,
  formatWorkerDuration,
  renderWorkersLines,
  sanitizeWorkerRole,
  sortActiveWorkers,
  WORKERS_WIDGET_KEY,
  WORKERS_WIDGET_PLACEMENT,
  WorkersWidget,
  type ActiveWorker,
  type WorkerSourceRecord,
} from "../src/ui/workers-widget.js";
import { visibleWidth } from "../src/ui/tui-shim.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";

function record(id: string, overrides: Partial<WorkerSourceRecord> = {}): WorkerSourceRecord {
  return {
    id,
    type: "Architect",
    status: "running",
    startedAt: 1_000_000,
    spawnedAt: 1_000_000,
    ...overrides,
  };
}

function active(id: string, overrides: Partial<ActiveWorker> = {}): ActiveWorker {
  return {
    id,
    type: "Architect",
    status: "running",
    startedAt: 1_000_000,
    spawnedAt: 1_000_000,
    ...overrides,
  };
}

function makeCtx(overrides: Record<string, unknown> = {}) {
  const hasUiOverride = Object.prototype.hasOwnProperty.call(overrides, "ui");
  const ui = hasUiOverride ? overrides.ui : { setWidget: vi.fn() };
  const ctx = {
    mode: "rpc",
    hasUI: true,
    cwd: "C:/work/project",
    sessionManager: { getSessionId: () => "session-a" },
    ui,
    ...overrides,
  };
  return { ctx, ui: ui as { setWidget: ReturnType<typeof vi.fn> } };
}

class FakeManager {
  records: WorkerSourceRecord[] = [];
  owners = new Map<string, string>();
  failList = false;
  failOwns = false;
  listAgents(): readonly WorkerSourceRecord[] {
    if (this.failList) throw new Error("list failed");
    return this.records;
  }
  ownsAgent(id: string, ctx: unknown): boolean {
    if (this.failOwns) throw new Error("owns failed");
    const owner = this.owners.get(id);
    if (!owner) return false;
    const c: any = ctx;
    const sid = c?.sessionManager?.getSessionId?.() ?? "";
    return owner === `${c?.cwd}|${sid}`;
  }
  set(id: string, status: "running" | "queued" | "completed", fields: Partial<WorkerSourceRecord> = {}, owner = "C:/work/project|session-a") {
    this.owners.set(id, owner);
    this.records.push({ id, type: "Architect", status, startedAt: 1_000_000, spawnedAt: 1_000_000, ...fields });
  }
}

describe("workers-widget pure projection", () => {
  it("keeps only owned running/queued records with valid project/session identity", () => {
    const { ctx } = makeCtx();
    const records = [
      record("run-1", { status: "running", type: "Architect", description: "secret task text" }),
      record("queue-1", { status: "queued", type: "Reviewer" }),
      record("done-1", { status: "completed" }),
      record("other-1", { status: "running" }),
      record("", { status: "running" }),
      record("missing-id", { id: undefined, status: "running" }),
    ];
    const snapshot = buildWorkersSnapshot({
      ctx,
      records,
      owns: (id) => id === "run-1" || id === "queue-1" || id === "done-1" || id === "missing-id",
    });
    expect(snapshot).toBeDefined();
    expect(snapshot?.workers.map((w) => w.id)).toEqual(["run-1", "queue-1"]);
    // Raw copies only: description and other fields are never carried.
    expect(Object.keys(snapshot!.workers[0]).sort()).toEqual(["id", "spawnedAt", "startedAt", "status", "type"]);
    expect(JSON.stringify(snapshot)).not.toContain("secret");
  });

  it("rejects snapshots when project or session identity is unavailable", () => {
    const records = [record("run-1", { status: "running" })];
    expect(buildWorkersSnapshot({ ctx: { cwd: "", sessionManager: { getSessionId: () => "s" } }, records, owns: () => true })).toBeUndefined();
    expect(buildWorkersSnapshot({ ctx: { cwd: "C:/p", sessionManager: { getSessionId: () => "" } }, records, owns: () => true })).toBeUndefined();
    expect(buildWorkersSnapshot({ ctx: { cwd: "C:/p", sessionManager: { getSessionId: () => { throw new Error("gone"); } } }, records, owns: () => true })).toBeUndefined();
    expect(buildWorkersSnapshot({ ctx: undefined, records, owns: () => true })).toBeUndefined();
  });

  it("drops all records when ownership throws", () => {
    const { ctx } = makeCtx();
    const snapshot = buildWorkersSnapshot({
      ctx,
      records: [record("run-1")],
      owns: () => { throw new Error("bad"); },
    });
    expect(snapshot?.workers).toEqual([]);
  });

  it("sorts running before queued, ascending time, invalid last, tie by id", () => {
    const sorted = sortActiveWorkers([
      active("q-b", { status: "queued", spawnedAt: 500 }),
      active("q-a", { status: "queued", spawnedAt: 500 }),
      active("q-missing", { status: "queued", spawnedAt: undefined }),
      active("r-late", { startedAt: 3000 }),
      active("r-invalid", { startedAt: NaN }),
      active("r-early-b", { startedAt: 1000 }),
      active("r-early-a", { startedAt: 1000 }),
    ]);
    expect(sorted.map((w) => w.id)).toEqual([
      "r-early-a",
      "r-early-b",
      "r-late",
      "r-invalid",
      "q-a",
      "q-b",
      "q-missing",
    ]);
  });

  it("formats durations with floor, clamp, and hour rollover", () => {
    expect(formatWorkerDuration(1_000_000, 1_000_999)).toBe("00:00");
    expect(formatWorkerDuration(1_000_000, 1_001_000)).toBe("00:01");
    expect(formatWorkerDuration(1_000_000, 1_093_999)).toBe("01:33");
    expect(formatWorkerDuration(1_000_000, 4_599_999)).toBe("59:59");
    expect(formatWorkerDuration(1_000_000, 4_600_000)).toBe("01:00:00");
    expect(formatWorkerDuration(1_000_000, 1_000_000 - 5_000)).toBe("00:00");
    expect(formatWorkerDuration(undefined, 1_000_000)).toBe("--:--");
    expect(formatWorkerDuration(0, 1_000_000)).toBe("--:--");
    expect(formatWorkerDuration(Number.POSITIVE_INFINITY, 1_000_000)).toBe("--:--");
    const long = formatWorkerDuration(1_000_000, 1_000_000 + 100 * 3600_000);
    expect(long).toBe("100:00:00");
  });

  it("sanitizes role names and truncates at 24 visible columns keeping graphemes", () => {
    expect(sanitizeWorkerRole("Architect")).toBe("Architect");
    expect(sanitizeWorkerRole("  Worker-B_2  ")).toBe("Worker-B_2");
    expect(sanitizeWorkerRole("架构师")).toBe("架构师");
    expect(sanitizeWorkerRole("e\u0301")).toBe("e\u0301");
    expect(sanitizeWorkerRole("has space")).toBe("has space");
    for (const bad of ["", "   ", "a/b", "a\\b", "a.b", "a\nb", "a\u001b[31mb", "a\tb", "a\u0000b", "a:b", "a|b", undefined, 42]) {
      expect(sanitizeWorkerRole(bad)).toBe("Agent");
    }
    const longAscii = "A".repeat(40);
    const truncated = sanitizeWorkerRole(longAscii);
    expect(visibleWidth(truncated)).toBeLessThanOrEqual(24);
    expect(truncated.endsWith("…")).toBe(true);
    expect(truncated).toBe(`${"A".repeat(23)}…`);

    const longChinese = "中文角色名称非常非常长需要截断处理";
    const cut = sanitizeWorkerRole(longChinese);
    expect(visibleWidth(cut)).toBeLessThanOrEqual(24);
    expect(cut.endsWith("…")).toBe(true);
    for (const unit of cut) expect(longChinese.includes(unit) || unit === "…").toBe(true);

    const combining = `a\u0301${"b".repeat(30)}`;
    const cutCombining = sanitizeWorkerRole(combining);
    expect(cutCombining.startsWith(`a\u0301`)).toBe(true);
    expect(visibleWidth(cutCombining)).toBeLessThanOrEqual(24);
  });

  it("renders the five-line cap, counts and hidden remainder without sensitive data", () => {
    const workers = [
      active("a", { type: "Architect", status: "running", startedAt: 1_000_000 }),
      active("b", { type: "Reviewer", status: "running", startedAt: 1_000_000 }),
      active("c", { type: "Worker-B", status: "queued", spawnedAt: 1_000_000 }),
      active("d", { type: "Worker-C", status: "queued", spawnedAt: 1_000_000 }),
    ];
    const lines = renderWorkersLines(workers, 1_092_000);
    expect(lines).toEqual([
      "Forge workers  running 2  queued 2",
      "running Architect 01:32",
      "running Reviewer 01:32",
      "queued Worker-B",
      "1 more not shown",
    ]);
    expect(lines!.length).toBeLessThanOrEqual(5);
    expect(renderWorkersLines([], 1_092_000)).toBeUndefined();
    const single = renderWorkersLines([active("x", { type: "架构师", status: "queued" })], 1_092_000);
    expect(single).toEqual(["Forge workers  running 0  queued 1", "queued 架构师"]);
    const onlyQueued = renderWorkersLines(
      [
        active("q1", { status: "queued", type: "用\u001b[31m色" }),
        active("q2", { status: "queued", type: "path/name" }),
      ],
      1_000_000,
    );
    expect(onlyQueued).toEqual([
      "Forge workers  running 0  queued 2",
      "queued Agent",
      "queued Agent",
    ]);
    for (const line of lines!) {
      expect(line).not.toMatch(/[\u001b\u0000-\u001f\u007f-\u009f]/);
    }
  });
});

describe("WorkersWidget lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeWidget(nowValue = 1_092_000) {
    const manager = new FakeManager();
    const widget = new WorkersWidget({ manager, now: () => nowValue });
    return { manager, widget };
  }

  it("does not bind or start timers outside qualifying RPC main sessions", () => {
    const cases: Array<Record<string, unknown>> = [
      { mode: "tui" },
      { mode: "print" },
      { mode: "json" },
      { mode: "unknown-mode" },
      { hasUI: false },
      { hasUI: undefined },
      { ui: undefined },
      { ui: { setWidget: undefined } },
      { cwd: "" },
      { sessionManager: { getSessionId: () => "" } },
      { sessionManager: { getSessionId: () => { throw new Error("no session"); } } },
    ];
    for (const overrides of cases) {
      const { ctx, ui } = makeCtx(overrides);
      const { widget } = makeWidget();
      widget.bind(ctx);
      if (typeof (ui as { setWidget?: unknown } | undefined)?.setWidget === "function") {
        expect(ui.setWidget).not.toHaveBeenCalled();
      }
      expect(vi.getTimerCount()).toBe(0);
      widget.dispose();
    }
  });

  it("samples immediately on first bind, then once per second without events", () => {
    const { manager, widget } = makeWidget();
    const { ctx, ui } = makeCtx();
    widget.bind(ctx);
    expect(ui.setWidget).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);

    manager.set("w1", "queued");
    expect(ui.setWidget).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(ui.setWidget).toHaveBeenLastCalledWith(
      WORKERS_WIDGET_KEY,
      ["Forge workers  running 0  queued 1", "queued Architect"],
      { placement: WORKERS_WIDGET_PLACEMENT },
    );

    // Same text at next sample is deduplicated.
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);

    // Queued -> running changes lines at the next tick.
    manager.records[0] = { ...manager.records[0], status: "running", startedAt: 1_091_000 };
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(2);
    expect(ui.setWidget.mock.calls[1][1]).toEqual([
      "Forge workers  running 1  queued 0",
      "running Architect 00:01",
    ]);

    // A running worker's duration change resends (clock advanced by 1s).
    manager.records[0] = { ...manager.records[0], startedAt: 1_090_000 };
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(3);
    expect(ui.setWidget.mock.calls[2][1]).toEqual([
      "Forge workers  running 1  queued 0",
      "running Architect 00:02",
    ]);
    widget.dispose();
  });

  it("coalesces event bursts and repeated binds without extra timers or immediate frames", () => {
    const { manager, widget } = makeWidget();
    const { ctx, ui } = makeCtx();
    widget.bind(ctx);
    expect(vi.getTimerCount()).toBe(1);
    manager.set("w1", "running");
    for (let i = 0; i < 50; i++) widget.update();
    // Same owner with a fresh ctx object keeps the existing timer schedule.
    const { ctx: ctx2 } = makeCtx({ ui });
    widget.bind(ctx2);
    widget.bind(ctx2);
    expect(vi.getTimerCount()).toBe(1);
    expect(ui.setWidget).not.toHaveBeenCalled();
    vi.advanceTimersByTime(999);
    expect(ui.setWidget).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    widget.dispose();
  });

  it("deduplicates identical lines, clears once with undefined, and redisplays after clearing", () => {
    const { manager, widget } = makeWidget();
    const { ctx, ui } = makeCtx();
    manager.set("w1", "queued", { type: "Reviewer" });
    widget.bind(ctx);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(ui.setWidget).toHaveBeenLastCalledWith(
      WORKERS_WIDGET_KEY,
      ["Forge workers  running 0  queued 1", "queued Reviewer"],
      { placement: WORKERS_WIDGET_PLACEMENT },
    );

    manager.records = [];
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(2);
    expect(ui.setWidget).toHaveBeenLastCalledWith(
      WORKERS_WIDGET_KEY,
      undefined,
      { placement: WORKERS_WIDGET_PLACEMENT },
    );
    // Persistent empty state does not re-clear.
    vi.advanceTimersByTime(5000);
    expect(ui.setWidget).toHaveBeenCalledTimes(2);

    // Same text as before appears again after a successful clear: resend.
    manager.set("w2", "queued", { type: "Reviewer" });
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(3);
    expect(ui.setWidget.mock.calls[2][1]).toEqual(["Forge workers  running 0  queued 1", "queued Reviewer"]);
    widget.dispose();
  });

  it("retries failed send/clear on the next cycle without tight retry", () => {
    const { manager, widget } = makeWidget();
    const { ctx, ui } = makeCtx();
    widget.bind(ctx);
    manager.set("w1", "queued");
    ui.setWidget.mockImplementationOnce(() => { throw new Error("rpc down"); });
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    // Failure is not treated as delivered; no tight immediate retry.
    vi.advanceTimersByTime(0);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(2);
    expect(ui.setWidget.mock.calls[1][1]).toEqual(["Forge workers  running 0  queued 1", "queued Architect"]);

    // Clear failure keeps it displayed so it retries later.
    manager.records = [];
    ui.setWidget.mockImplementationOnce(() => { throw new Error("rpc down"); });
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(3);
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(4);
    expect(ui.setWidget.mock.calls[3][1]).toBeUndefined();
    widget.dispose();
  });

  it("withdraws old key through the old channel before a new session first frame", () => {
    const { manager, widget } = makeWidget();
    const ui = { setWidget: vi.fn() };
    const first = makeCtx({ ui });
    manager.set("old", "running");
    widget.bind(first.ctx);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);

    manager.records = [];
    manager.owners.clear();
    const second = makeCtx({
      ui,
      sessionManager: { getSessionId: () => "session-b" },
    });
    manager.set("new", "queued", {}, "C:/work/project|session-b");
    ui.setWidget.mockClear();
    widget.bind(second.ctx);
    expect(ui.setWidget).toHaveBeenCalledTimes(2);
    expect(ui.setWidget.mock.calls[0]).toEqual([
      WORKERS_WIDGET_KEY,
      undefined,
      { placement: WORKERS_WIDGET_PLACEMENT },
    ]);
    expect(ui.setWidget.mock.calls[1][1]).toEqual(["Forge workers  running 0  queued 1", "queued Architect"]);
    // Only one timer remains; advancing does not resurrect old session content.
    expect(vi.getTimerCount()).toBe(1);
    manager.records = [];
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenLastCalledWith(
      WORKERS_WIDGET_KEY,
      undefined,
      { placement: WORKERS_WIDGET_PLACEMENT },
    );
    widget.dispose();
  });

  it("invalidates a binding when identity getters fail and clears through the old UI", () => {
    const { manager, widget } = makeWidget();
    const { ctx, ui } = makeCtx();
    manager.set("w1", "queued");
    widget.bind(ctx);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);

    (ctx.sessionManager as any).getSessionId = () => { throw new Error("session gone"); };
    ui.setWidget.mockClear();
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(ui.setWidget.mock.calls[0]).toEqual([
      WORKERS_WIDGET_KEY,
      undefined,
      { placement: WORKERS_WIDGET_PLACEMENT },
    ]);
    expect(vi.getTimerCount()).toBe(0);
    widget.dispose();
  });

  it("dispose is idempotent, stops timers, and prevents resurrection", () => {
    const { manager, widget } = makeWidget();
    const { ctx, ui } = makeCtx();
    manager.set("w1", "queued");
    widget.bind(ctx);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    ui.setWidget.mockClear();

    widget.dispose();
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(ui.setWidget).toHaveBeenCalledWith(
      WORKERS_WIDGET_KEY,
      undefined,
      { placement: WORKERS_WIDGET_PLACEMENT },
    );
    expect(vi.getTimerCount()).toBe(0);
    widget.dispose();
    expect(ui.setWidget).toHaveBeenCalledTimes(1);

    // Re-binding after dispose does nothing, and old timers never fire.
    widget.bind(ctx);
    widget.update();
    vi.advanceTimersByTime(5000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never throws from listAgents/ownsAgent errors and keeps UI failures isolated", () => {
    const { manager, widget } = makeWidget();
    const { ctx, ui } = makeCtx();
    const logs: string[] = [];
    const isolated = new WorkersWidget({ manager, now: () => 1_092_000, log: (m) => logs.push(m) });
    manager.failList = true;
    isolated.bind(ctx);
    expect(ui.setWidget).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    manager.failList = false;
    manager.set("w1", "queued");
    manager.failOwns = true;
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).not.toHaveBeenCalled();
    manager.failOwns = false;
    vi.advanceTimersByTime(1000);
    expect(ui.setWidget).toHaveBeenCalledTimes(1);
    ui.setWidget.mockImplementation(() => { throw new Error("closed"); });
    manager.records = [];
    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(logs).toContain("workers widget withdraw failed");
    isolated.dispose();
    widget.dispose();
  });
});


describe("workers widget localization", () => {
  afterEach(() => resetLanguage());

  it("renders exact Chinese lines when language is zh and keeps identifiers intact", () => {
    setLanguage("zh");
    const workers = [
      active("a", { type: "Architect", status: "running", startedAt: 1_000_000 }),
      active("b", { type: "Reviewer", status: "running", startedAt: 1_000_000 }),
      active("c", { type: "Worker-B", status: "queued", spawnedAt: 1_000_000 }),
      active("d", { type: "Worker-C", status: "queued", spawnedAt: 1_000_000 }),
    ];
    expect(renderWorkersLines(workers, 1_092_000)).toEqual([
      "Forge 子代理  运行 2  排队 2",
      "运行 Architect 01:32",
      "运行 Reviewer 01:32",
      "排队 Worker-B",
      "另有 1 名未显示",
    ]);
    expect(sanitizeWorkerRole("a/b")).toBe("子代理");
  });
});
