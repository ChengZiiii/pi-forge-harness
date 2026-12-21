/**
 * Dedicated tests for the shared harness lifecycle core (unify-worker-
 * harness-runtime 2.1/2.2/2.3): master switch fail-closed, real compaction
 * hook once per attempt, attempt-bound callbacks, late sessions, and
 * protection reports. No real model traffic: the compaction hook is invoked
 * through a captured ExtensionAPI double that mirrors the SDK contract.
 */
import diagnostics from "node:diagnostics_channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HARNESS_COMPACTION_HOOK,
  HARNESS_CORE_EXTENSION_NAME,
  HARNESS_CORE_EXTENSION_PATH,
  HARNESS_DIAGNOSTICS_CHANNEL,
  HarnessRuntime,
  HarnessRuntimeError,
  assertHarnessProtections,
  createHarnessExtension,
  verifyHarnessExtensionLoaded,
  verifyHarnessProtections,
  type HarnessAttempt,
} from "../src/forge/harness-runtime.js";

type Handler = (event: unknown, ctx?: unknown) => unknown;

function buildPi() {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on: vi.fn((event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    }),
    emit(event: string, payload: unknown, ctx?: unknown) {
      for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
    },
    handlerCount(event: string) {
      return (handlers.get(event) ?? []).length;
    },
  };
  return pi;
}

const compactEvent = Object.freeze({ type: HARNESS_COMPACTION_HOOK, reason: "manual" });

beforeEach(() => {
  delete process.env.PI_FORGE_ENABLED;
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.PI_FORGE_ENABLED;
});

describe("master switch (2.1)", () => {
  it("creates no core instance when Forge is disabled", () => {
    process.env.PI_FORGE_ENABLED = "0";
    expect(() => new HarnessRuntime({ surface: "worker" })).toThrowError(HarnessRuntimeError);
    try {
      new HarnessRuntime({ surface: "worker" });
    } catch (error) {
      expect((error as HarnessRuntimeError).code).toBe("disabled");
    }
  });

  it("begins attempts only while active and refuses after dispose", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    runtime.dispose("test_done");
    expect(() => runtime.beginAttempt({ key: "a" })).toThrowError(/released/);
    expect(runtime.currentAttempt("a")).toBeUndefined();
    expect(runtime.metrics()).toMatchObject({ state: "released", activeAttempts: 0 });
  });
});

describe("attempt lifecycle (2.3)", () => {
  it("supersedes the same key: old attempt releases with reason superseded and its signal aborts", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const first = runtime.beginAttempt({ key: "agent-1" });
    const controller = new AbortController();
    const withSignal = runtime.beginAttempt({ key: "agent-1", signal: controller.signal });
    expect(first.state).toBe("released");
    expect(first.releaseReason).toBe("superseded");
    expect(first.isCurrent()).toBe(false);
    expect(withSignal.isCurrent()).toBe(true);
    // The superseded attempt's combined signal is aborted, but the OWNER's
    // signal stays live — a same-key resume must not cancel the caller.
    expect(first.signal.aborted).toBe(true);
    expect(controller.signal.aborted).toBe(false);

    const second = runtime.beginAttempt({ key: "agent-1" });
    expect(withSignal.state).toBe("released");
    expect(withSignal.signal.aborted).toBe(true);
    expect(second.isCurrent()).toBe(true);
    expect(runtime.currentAttempt("agent-1")).toBe(second);
  });

  it("releases an attempt explicitly and rejects late binding with disposal", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const attempt = runtime.beginAttempt({
      key: "agent-2",
      disposeSession: (session) => (session as { dispose: () => void }).dispose(),
    });
    const lateSession = { dispose: vi.fn() };
    runtime.releaseAttempt(attempt, "completed");
    const binding = runtime.bindSession(attempt, lateSession);
    expect(binding.ok).toBe(false);
    expect(binding.reason).toBe("released");
    expect(binding.disposed).toBe(true);
    expect(lateSession.dispose).toHaveBeenCalledOnce();
    expect(runtime.beginAttempt({ key: "agent-2" })).toBeDefined();
  });

  it("disposes stale superseded sessions without adopting them", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const first = runtime.beginAttempt({ key: "agent-3" });
    const late = { dispose: vi.fn() };
    runtime.beginAttempt({ key: "agent-3" }); // supersede
    const binding = runtime.bindSession(first, late);
    expect(binding).toMatchObject({ ok: false, reason: "stale", disposed: true });
    expect(late.dispose).toHaveBeenCalledOnce();
  });

  it("rejects a second live session for the same runtime as a conflict", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const attempt = runtime.beginAttempt({ key: "agent-4" });
    const sessionA = { sessionId: "s-a" };
    const sessionB = { sessionId: "s-b" };
    expect(runtime.bindSession(attempt, sessionA).ok).toBe(true);
    expect(() => runtime.bindSession(attempt, sessionB)).toThrowError(HarnessRuntimeError);
  });

  it("is idempotent for duplicate binds of the same session object", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const attempt = runtime.beginAttempt({ key: "agent-5" });
    const session = { sessionId: "s-5" };
    expect(runtime.bindSession(attempt, session)).toMatchObject({ ok: true, sessionId: "s-5" });
    expect(runtime.bindSession(attempt, session)).toMatchObject({ ok: true });
  });
});

describe("compaction hook binding (2.2/2.3)", () => {
  it("counts exactly once per compaction and publishes diagnostics only with subscribers", () => {
    const published: unknown[] = [];
    const subscriber = (message: unknown) => {
      published.push(message);
    };
    diagnostics.subscribe(HARNESS_DIAGNOSTICS_CHANNEL, subscriber);
    try {
      const runtime = new HarnessRuntime({ surface: "worker" });
      const attempt = runtime.beginAttempt({ key: "agent-6" });
      const extension = createHarnessExtension(runtime, "agent-6");
      expect(extension).toMatchObject({ name: HARNESS_CORE_EXTENSION_NAME });
      const pi = buildPi();
      (extension.factory as (api: typeof pi) => void)(pi);
      expect(pi.handlerCount(HARNESS_COMPACTION_HOOK)).toBe(1);

      pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
      pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
      expect(attempt.compactionCount).toBe(2);
      expect(runtime.metrics().compactionHooks).toBe(2);
      expect(published).toEqual([
        { surface: "worker", hook: HARNESS_COMPACTION_HOOK },
        { surface: "worker", hook: HARNESS_COMPACTION_HOOK },
      ]);
    } finally {
      diagnostics.unsubscribe(HARNESS_DIAGNOSTICS_CHANNEL, subscriber);
    }
  });

  it("publishes nothing when no subscriber is attached", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const attempt = runtime.beginAttempt({ key: "agent-7" });
    const pi = buildPi();
    runtime.registerHooks(pi as never, "agent-7");
    pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(attempt.compactionCount).toBe(1);
    expect(diagnostics.hasSubscribers(HARNESS_DIAGNOSTICS_CHANNEL)).toBe(false);
  });

  it("routes the stable entry to the current generation and never to a stale capture", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const first = runtime.beginAttempt({ key: "agent-8" });
    const pi = buildPi();
    runtime.registerHooks(pi as never, "agent-8");

    // A stale captured reference (e.g. an old resume callback) must not act.
    pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(first.compactionCount).toBe(1);
    expect(runtime.metrics().compactionHooks).toBe(1);

    // Same key reopened (resume): the SAME stable entry now serves the new
    // generation; the old attempt object can no longer be reached by it.
    const second = runtime.beginAttempt({ key: "agent-8" });
    pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(first.compactionCount).toBe(1);
    expect(second.compactionCount).toBe(1);
    expect(runtime.metrics().compactionHooks).toBe(2);

    // Releasing the current attempt silences the entry again.
    runtime.releaseAttemptByKey("agent-8", "done");
    pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(second.compactionCount).toBe(1);
    expect(runtime.metrics().compactionHooks).toBe(2);
  });

  it("ignores callbacks belonging to an invalidated loader generation", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const first = buildPi();
    const next = buildPi();
    runtime.registerHooks(first as never, "worker");
    runtime.registerHooks(next as never, "worker");
    const attempt = runtime.beginAttempt({ key: "worker" });
    first.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(attempt.compactionCount).toBe(0);
    next.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(attempt.compactionCount).toBe(1);
  });

  it("registers idempotently per (pi, key) pair", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const attempt = runtime.beginAttempt({ key: "agent-10" });
    const pi = buildPi();
    const unsub1 = runtime.registerHooks(pi as never, "agent-10");
    const unsub2 = runtime.registerHooks(pi as never, "agent-10");
    expect(pi.handlerCount(HARNESS_COMPACTION_HOOK)).toBe(1);
    pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(attempt.compactionCount).toBe(1);
    unsub1();
    unsub2();
    pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(attempt.compactionCount).toBe(1);
  });

  it("stops counting after releaseAttempt and runtime dispose", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const attempt = runtime.beginAttempt({ key: "agent-9" });
    const pi = buildPi();
    runtime.registerHooks(pi as never, "agent-9");
    runtime.releaseAttempt(attempt, "done");
    pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(attempt.compactionCount).toBe(0);
    expect(runtime.metrics().compactionHooks).toBe(0);

    const other = runtime.beginAttempt({ key: "agent-9b" });
    runtime.dispose("shutdown");
    pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(other.compactionCount).toBe(0);
    expect(runtime.currentAttempt("agent-9b")).toBeUndefined();
  });

  it("forwards compaction events with the live attempt to onCompaction observers", () => {
    const runtime = new HarnessRuntime({ surface: "worker" });
    const attempt = runtime.beginAttempt({ key: "agent-11" });
    const seen: Array<{ reason: string; generation: number }> = [];
    const pi = buildPi();
    runtime.registerHooks(pi as never, "agent-11", {
      onCompaction: (event, _ctx, live) => {
        seen.push({ reason: (event as { reason: string }).reason, generation: live.generation });
      },
    });
    pi.emit(HARNESS_COMPACTION_HOOK, compactEvent);
    expect(seen).toEqual([{ reason: "manual", generation: attempt.generation }]);
  });
});

describe("protection reports", () => {
  it("fails closed on missing checks and carries reasons", () => {
    const report = verifyHarnessProtections([
      { name: "core", ok: true },
      { name: "bash-limit", ok: false, reason: "no bounded bash" },
    ]);
    expect(report.ok).toBe(false);
    expect(report.failures).toEqual([{ name: "bash-limit", ok: false, reason: "no bounded bash" }]);
    expect(() => assertHarnessProtections(report, "Worker x")).toThrowError(/bash-limit: no bounded bash/);
    expect(() => assertHarnessProtections(verifyHarnessProtections([{ name: "core", ok: true }]))).not.toThrow();
  });
});

describe("verifyHarnessExtensionLoaded", () => {
  it("accepts a real loader result with one core hook", () => {
    const check = verifyHarnessExtensionLoaded({
      extensions: [
        { path: "/some/external.js", handlers: new Map([["session_start", [() => {}]]]) },
        { path: HARNESS_CORE_EXTENSION_PATH, handlers: new Map([[HARNESS_COMPACTION_HOOK, [() => {}]]]) },
      ],
      errors: [],
    });
    expect(check.ok).toBe(true);
  });

  it("fails closed on a missing core extension and surfaces load errors", () => {
    const check = verifyHarnessExtensionLoaded({
      extensions: [{ path: "/some/external.js", handlers: new Map() }],
      errors: [{ path: HARNESS_CORE_EXTENSION_PATH, error: "factory threw" }],
    });
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("factory threw");
  });

  it("rejects lookalikes, duplicate factories, unexpected sources and partial loader failures", () => {
    const core = { path: HARNESS_CORE_EXTENSION_PATH, handlers: new Map([[HARNESS_COMPACTION_HOOK, [() => {}]]]) };
    for (const extensions of [[{ ...core, path: `fake-${core.path}` }], [core, core], [core, { path: "rogue" }]]) {
      expect(verifyHarnessExtensionLoaded({ extensions }, 1, []).ok).toBe(false);
    }
    expect(verifyHarnessExtensionLoaded({ extensions: [core], errors: [{ path: "other", error: "failed" }] }, 1, []).ok).toBe(false);
  });

  it("fails closed on duplicated hook registration", () => {
    const check = verifyHarnessExtensionLoaded({
      extensions: [
        { path: HARNESS_CORE_EXTENSION_PATH, handlers: new Map([[HARNESS_COMPACTION_HOOK, [() => {}, () => {}]]]) },
      ],
      errors: [],
    }, 1);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("hook count is 2");
  });

  it("fails closed without any result", () => {
    expect(verifyHarnessExtensionLoaded(undefined).ok).toBe(false);
  });
});
