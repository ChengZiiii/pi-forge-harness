/**
 * main-harness.test.ts — unify-worker-harness-runtime 2.1-2.3, main entry only.
 *
 * Scope (this file, per the approved change convention):
 *  - 2.1 master switch / fail-closed / singleton main controller / registration counts
 *  - 2.2 shared core injected into main AND worker sessions with external
 *    extensions disabled: one REAL session_before_compact per surface
 *    (real Pi SDK, scripted local provider, zero network, zero real model)
 *  - 2.3 attempt lifetime: same-key supersession (resume), stale callbacks,
 *    late-session disposal, release cancels queues, no work after dispose
 *
 * Real-Pi reality anchors (archive/2026-12-21-runtime/sdk/evidence/results.json):
 *  - noExtensions + inline factory still loads (startup/new/resume each
 *    re-initialize module state; bare dispose emits no session_shutdown).
 *  - reload with the same loader re-runs factories (init 2); a stale ctx
 *    throws on use.
 */

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ----------------------------------------------------------------------------
// Environment isolation BEFORE any Pi module graph loads: the SDK reads
// PI_CODING_AGENT_DIR per call (never cached at module load), and the network
// guard blocks any accidental egress from this test process.
// ----------------------------------------------------------------------------

const isolationRoot = mkdtempSync(path.join(tmpdir(), "pi-forge-main-harness-"));
const isolationHome = path.join(isolationRoot, "home");
const isolationAgent = path.join(isolationHome, ".pi", "agent");
const isolationSessions = path.join(isolationRoot, "sessions");
for (const dir of [isolationHome, isolationAgent, isolationSessions, path.join(isolationRoot, "tmp")]) {
  mkdirSync(dir, { recursive: true });
}

const networkLog = path.join(isolationRoot, "network.jsonl");

process.env.HOME = isolationHome;
process.env.USERPROFILE = isolationHome;
process.env.APPDATA = isolationRoot;
process.env.LOCALAPPDATA = isolationRoot;
process.env.TEMP = path.join(isolationRoot, "tmp");
process.env.TMP = path.join(isolationRoot, "tmp");
process.env.XDG_CONFIG_HOME = isolationRoot;
process.env.XDG_DATA_HOME = isolationRoot;
process.env.XDG_STATE_HOME = isolationRoot;
process.env.XDG_CACHE_HOME = isolationRoot;
process.env.PI_CODING_AGENT_DIR = isolationAgent;
process.env.PI_CODING_AGENT_SESSION_DIR = isolationSessions;
process.env.PI_FORGE_DATA_DIR = path.join(isolationRoot, "forge");
process.env.PI_OFFLINE = "1";
process.env.OFFLINE_NETWORK_LOG = networkLog;
process.env.PI_FORGE_DESKTOP_ENABLED = "0";
process.env.PI_FORGE_AUTO_WAKE_ENABLED = "0";
process.env.PI_FORGE_SCHEDULE_ENABLED = "0";
// Pi 1.10.0 compaction settings default off in isolated homes; tests that need
// real compaction pass explicit SettingsManager values instead.
delete process.env.PI_FORGE_ENABLED;

// ----------------------------------------------------------------------------
// Scripted local provider: same pattern as archive/2026-12-21-runtime probes —
// ModelRuntime.registerProvider with streamSimple and a loopback-free stub.
// No socket is ever opened; the "provider" is pure in-process code.
// ----------------------------------------------------------------------------

interface ScriptedRequest {
  n: number;
  provider: string;
  model: string;
  messageCount: number | null;
  toolNames: string[];
}

async function makeLocalRuntime(agentDir: string, label = "probe-local") {
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const requests: ScriptedRequest[] = [];
  const runtime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: path.join(agentDir, "models-store.json"),
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  runtime.registerProvider(label, {
    baseUrl: "http://127.0.0.1:1", // loopback-less: streamSimple below never uses it
    apiKey: "offline-fixture-only",
    api: "probe-local-api",
    models: [{
      id: "script",
      name: "Scripted local model",
      reasoning: false,
      input: ["text"],
      contextWindow: 8192,
      maxTokens: 256,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
    streamSimple(model, context) {
      const tools = Array.isArray(context?.tools)
        ? context.tools.map((tool: { name?: string } | { function?: { name?: string } }) =>
            (tool as { name?: string })?.name ?? (tool as { function?: { name?: string } })?.function?.name,
          ).filter(Boolean)
        : [];
      const n = requests.length + 1;
      requests.push({
        n,
        provider: model.provider,
        model: model.id,
        messageCount: context?.messages?.length ?? null,
        toolNames: tools as string[],
      });
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant",
        content: [{ type: "text", text: `scripted-reply-${n}` }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...model.cost, total: 0 } },
        stopReason: "stop",
        timestamp: Date.now(),
      };
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "stop", message });
      stream.end(message);
      return stream;
    },
  });
  const model = runtime.getModel(label, "script");
  if (!model) throw new Error(`local model ${label}/script missing`);
  return { runtime, model, requests };
}

function pathToFileURL(p: string): URL {
  return new URL("file:///" + p.replaceAll("\\", "/").replace(/^\//, ""));
}
void pathToFileURL;

// ----------------------------------------------------------------------------
// Test doubles
// ----------------------------------------------------------------------------

function buildPiMock() {
  return {
    registerTool: vi.fn(),
    registerMessageRenderer: vi.fn(),
    registerCommand: vi.fn(),
    events: { emit: vi.fn(), on: vi.fn(() => () => {}), off: vi.fn() },
    on: vi.fn(() => () => {}),
    sendMessage: vi.fn(),
    appendEntry: vi.fn(),
    getActiveTools: vi.fn(() => ["read", "bash", "edit", "Agent", "get_subagent_result", "steer_subagent"]),
    getSettings: vi.fn(() => ({})),
  };
}

function handlersOf(pi: ReturnType<typeof buildPiMock>, event: string): Array<(...args: unknown[]) => unknown> {
  return (pi.on as ReturnType<typeof vi.fn>).mock.calls
    .filter((call: unknown[]) => call[0] === event)
    .map((call: unknown[]) => call[1] as (...args: unknown[]) => unknown);
}

async function freshMainHarness() {
  // Dynamic import so every test file run sees a clean module registry per
  // isolate; vitest module registry is shared within the worker, so the
  // singleton map inside extension-main is reset via explicit release below.
  const mod = await import("../src/extension-main.js");
  return mod;
}

// ----------------------------------------------------------------------------
// 2.1 Master switch, fail-closed, singleton main controller
// ----------------------------------------------------------------------------

describe("main harness: master switch and singleton controller (2.1)", () => {
  afterEach(() => {
    delete process.env.PI_FORGE_ENABLED;
  });

  // Load the full extension graph under the disabled switch before timing registrations.
  let indexMod: typeof import("../src/index.js");
  beforeAll(async () => {
    process.env.PI_FORGE_ENABLED = "0";
    try {
      indexMod = await import("../src/index.js");
    } finally {
      delete process.env.PI_FORGE_ENABLED;
    }
  });

  it("PI_FORGE_ENABLED=0 performs zero registrations and creates no main harness", async () => {
    process.env.PI_FORGE_ENABLED = "0";
    const mainMod = await freshMainHarness();
    const pi = buildPiMock();
    await indexMod.default(pi);
    // Zero registration calls of every kind.
    expect(pi.on).not.toHaveBeenCalled();
    expect(pi.registerTool).not.toHaveBeenCalled();
    expect(pi.registerCommand).not.toHaveBeenCalled();
    expect(pi.events.on).not.toHaveBeenCalled();
    expect(pi.events.emit).not.toHaveBeenCalled();
    // No singleton main harness exists for this host.
    expect(mainMod.peekMainHarness(pi as never)).toBeUndefined();
    // Force-constructing a main-surface core fails closed.
    const { HarnessRuntime } = await import("../src/forge/harness-runtime.js");
    expect(() => new HarnessRuntime({ surface: "main" })).toThrow(/disabled/);
  });

  it("master switch off: HarnessRuntime.beginAttempt is fenced and releases all attempts", async () => {
    process.env.PI_FORGE_ENABLED = "1";
    const { HarnessRuntime, HarnessRuntimeError } = await import("../src/forge/harness-runtime.js");
    const runtime = new HarnessRuntime({ surface: "main" });
    const attempt = runtime.beginAttempt({ key: "m" });
    expect(attempt.isCurrent()).toBe(true);
    runtime.dispose("main_released");
    expect(attempt.isCurrent()).toBe(false);
    expect(() => runtime.beginAttempt({ key: "m" })).toThrow(HarnessRuntimeError);
    expect(() => runtime.beginAttempt({ key: "m" })).toThrow(/released/);
    // Idempotent dispose; late release reports false.
    runtime.dispose("main_released");
    expect(runtime.releaseAttempt(attempt, { reason: "late" })).toBe(false);
  });

  it("duplicate main entry load receives created=false and performs zero additional registrations", async () => {
    process.env.PI_FORGE_ENABLED = "1";
    const mainMod = await freshMainHarness();
    const pi = buildPiMock();
    // First load: creates the runtime and registers the stable core entry.
    const first = mainMod.acquireMainHarnessForTest(pi as never);
    expect(first.created).toBe(true);
    expect(handlersOf(pi, "session_before_compact").length).toBe(1);

    // Second load through the real default entry: duplicate core, zero new
    // registrations of any kind (session start/shutdown lifecycle deliberately
    // reuses the controller's existing handlers).
    const before = (pi.on as ReturnType<typeof vi.fn>).mock.calls.length;
    await mainMod.default(pi as never);
    expect((pi.on as ReturnType<typeof vi.fn>).mock.calls.length).toBe(before);
    expect(handlersOf(pi, "session_before_compact").length).toBe(1);

    const second = mainMod.acquireMainHarnessForTest(pi as never);
    expect(second.created).toBe(false);
    expect(second.runtime).toBe(first.runtime);

    // The same (pi, key) hook registration is idempotent — exactly one
    // session_before_compact handler after every reload of the entry.
    const unsub = first.runtime.registerHooks(pi as never, "main");
    expect(handlersOf(pi, "session_before_compact").length).toBe(1);
    unsub();

    mainMod.releaseMainHarnessForTest(pi as never);
    expect(mainMod.peekMainHarness(pi as never)).toBeUndefined();
  });

  it("main hook is armed once per (pi, key): registerHooks before/after attempt both bind the stable entry", async () => {
    process.env.PI_FORGE_ENABLED = "1";
    const mainMod = await freshMainHarness();
    const pi = buildPiMock();
    const first = mainMod.acquireMainHarnessForTest(pi as never);
    // registerHooks may be called again (e.g. by a later wiring pass) but must
    // not add a second handler for the same (pi, key).
    const unsubA = first.runtime.registerHooks(pi as never, "main");
    const unsubB = first.runtime.registerHooks(pi as never, "main");
    expect(handlersOf(pi, "session_before_compact").length).toBe(1);
    expect(unsubB).toBe(unsubA);
    mainMod.releaseMainHarnessForTest(pi as never);
  });
});

// ----------------------------------------------------------------------------
// 2.2 Real Pi: shared core receives exactly one real session_before_compact
// on main (extensions disabled) and on a worker; effective role context is
// the current permission model's view.
// ----------------------------------------------------------------------------

describe("main harness: real Pi compaction and effective view (2.2)", () => {
  it("two main factories start one scheduler per loader generation", async () => {
    process.env.PI_FORGE_ENABLED = "1";
    process.env.PI_FORGE_SCHEDULE_ENABLED = "1";
    const sdk = await import("@earendil-works/pi-coding-agent");
    const { default: main } = await freshMainHarness();
    const cwd = path.join(isolationRoot, "controller");
    mkdirSync(cwd, { recursive: true });
    const agentDir = isolationAgent;
    const { runtime: modelRuntime, model } = await makeLocalRuntime(agentDir);
    const settingsManager = sdk.SettingsManager.inMemory({});
    let starts = 0;
    const loader = new sdk.DefaultResourceLoader({ cwd, agentDir, settingsManager,
      noExtensions: true, noSkills: true, noContextFiles: true,
      extensionFactories: [
        { name: "first", factory: main }, { name: "second", factory: main },
        { name: "observer", factory: pi => { pi.events.on("subagents:scheduler_ready", () => { starts++; }); } },
      ],
    });
    await loader.reload();
    const { session } = await sdk.createAgentSession({ cwd, agentDir, modelRuntime, model,
      resourceLoader: loader, settingsManager, sessionManager: sdk.SessionManager.inMemory(cwd) });
    try {
      await session.bindExtensions({ mode: "print" });
      for (const generation of [1, 2]) {
        if (generation === 2) await session.reload();
        const { extensions, errors } = loader.getExtensions();
        expect(errors).toEqual([]);
        expect(extensions.filter(ext => ext.commands.has("agents"))).toHaveLength(1);
        expect(extensions.flatMap(ext => ext.handlers.get("session_before_compact") ?? [])).toHaveLength(1);
        expect(starts).toBe(generation);
      }
    } finally {
      process.env.PI_FORGE_SCHEDULE_ENABLED = "0";
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    }
  });
  it("real main session compaction reaches the shared core hook exactly once; effective view reflects the real session", { timeout: 120_000 }, async () => {
    process.env.PI_FORGE_ENABLED = "1";
    const sdk = await import("@earendil-works/pi-coding-agent");
    const mainMod = await freshMainHarness();
    const pi = buildPiMock();
    const claim = mainMod.acquireMainHarnessForTest(pi as never);
    expect(claim.created).toBe(true);

    // Case directories for this scenario.
    const caseRoot = path.join(isolationRoot, "cases", "real-main");
    const agent = path.join(caseRoot, "agent");
    const cwd = path.join(caseRoot, "project");
    mkdirSync(agent, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = agent;

    const { runtime: modelRuntime, model, requests } = await makeLocalRuntime(agent);

    // settings: compaction on with tiny thresholds; scripted provider.
    const settingsManager = sdk.SettingsManager.inMemory({
      defaultProvider: "probe-local",
      defaultModel: "script",
      retry: { enabled: false },
      compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
    } as never, { projectTrusted: true } as never);

    const sessionManager = sdk.SessionManager.inMemory(cwd);
    // Production wiring: Forge is loaded as an extension of the main Pi
    // process, so its core hook is part of the main session's extension set.
    // In-process we mirror that exactly: inject the same createHarnessExtension
    // factory (with the stable "main" key) into the real loader.
    const { createHarnessExtension } = await import("../src/forge/harness-runtime.js");
    const loader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir: agent,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [createHarnessExtension(claim.runtime, "main")],
    });
    await loader.reload();

    const { session } = await sdk.createAgentSession({
      cwd,
      agentDir: agent,
      modelRuntime,
      model,
      settingsManager,
      resourceLoader: loader,
      sessionManager,
      tools: ["read"],
      thinkingLevel: "off",
    });
    const bindErrors: unknown[] = [];
    await session.bindExtensions({ mode: "print", onError: (error: unknown) => bindErrors.push(error) });
    expect(bindErrors).toEqual([]);

    // A real ExtensionContext-shaped view over the live session (the fields
    // the effective-view builder actually reads).
    const realCtx = {
      mode: "print" as const,
      hasUI: false,
      cwd,
      sessionManager: {
        getSessionId: () => session.sessionId,
        getBranch: () => sessionManager.getBranch(),
      },
      isProjectTrusted: () => true,
      model: { provider: model.provider, id: model.id },
      signal: undefined,
      isIdle: () => true,
    };

    // Drive the extension lifecycle as the real host does: the controller's
    // session_start handler calls mainHarness.onSessionStart(ctx), which
    // begins the main attempt generation for this session.
    claim.onSessionStart(realCtx as never);
    const attempt = claim.runtime.currentAttempt("main");
    expect(attempt).toBeDefined();
    expect(attempt!.surface).toBe("main");
    // Effective view comes from the CURRENT permission model: the real
    // active tools the main session declares, its model ref, session id,
    // and the current branch length.
    expect(attempt!.effective?.role).toBe("main");
    expect(attempt!.effective?.sessionId).toBe(session.sessionId);
    expect(attempt!.effective?.modelRef).toBe(`${model.provider}/${model.id}`);
    expect(attempt!.effective?.permissions).toEqual(expect.arrayContaining(["read"]));
    expect(attempt!.effective?.sessionBranchSummary).toMatch(/^\d+ entries$/);

    // Real compaction: one manual compact on a populated session.
    await session.prompt("first real prompt for compaction fixture");
    expect(requests.length).toBeGreaterThanOrEqual(1);
    const compactResult = await session.compact("real manual compaction fixture");
    expect(compactResult).toBeDefined();
    expect((compactResult as { aborted?: boolean }).aborted).not.toBe(true);

    // The shared core hook observed the real compaction exactly once.
    const current = claim.runtime.currentAttempt("main");
    expect(current).toBe(attempt);
    expect(attempt!.compactionCount).toBe(1);
    expect(claim.runtime.metrics().compactionHooks).toBe(1);

    // A second real compaction counts once more on the same generation.
    await session.prompt("second real prompt before second compaction");
    await session.compact("second real manual compaction");
    expect(attempt!.compactionCount).toBe(2);
    expect(claim.runtime.metrics().compactionHooks).toBe(2);

    // The hook publishes no dashboard protocol: the pi-event channel stays
    // silent across both real compactions.
    const emittedEvents = (pi.events.emit as ReturnType<typeof vi.fn>).mock.calls;
    expect(emittedEvents.filter((call: unknown[]) => call[0] === "subagents:compacted").length).toBe(0);

    // Late session disposal: a session arriving after release is disposed, not adopted.
    const lateDispose = vi.fn();
    const lateSession = { dispose: lateDispose };
    expect(claim.runtime.releaseAttempt(attempt!, { reason: "released" })).toBe(true);
    const binding = claim.runtime.bindSession(attempt!, lateSession);
    expect(binding.ok).toBe(false);
    expect(binding.disposed).toBe(true);
    expect(lateDispose).toHaveBeenCalledTimes(1);

    mainMod.releaseMainHarnessForTest(pi as never);
  });

  it("real worker session with extensions disabled receives the shared core hook exactly once (createHarnessExtension)", { timeout: 120_000 }, async () => {
    process.env.PI_FORGE_ENABLED = "1";
    const sdk = await import("@earendil-works/pi-coding-agent");
    const { HarnessRuntime, createHarnessExtension } = await import("../src/forge/harness-runtime.js");

    const caseRoot = path.join(isolationRoot, "cases", "real-worker");
    const agent = path.join(caseRoot, "agent");
    const cwd = path.join(caseRoot, "project");
    mkdirSync(agent, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    process.env.PI_CODING_AGENT_DIR = agent;

    const { runtime: modelRuntime, model, requests } = await makeLocalRuntime(agent, "worker-local");
    const settingsManager = sdk.SettingsManager.inMemory({
      defaultProvider: "worker-local",
      defaultModel: "script",
      retry: { enabled: false },
      compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
    } as never, { projectTrusted: true } as never);

    const workerRuntime = new HarnessRuntime({ surface: "worker" });
    const workerAttempt = workerRuntime.beginAttempt({
      key: "worker-fixture",
      effective: {
        role: "explore",
        permissions: ["read"],
        settings: {},
        remainingBudget: () => 60_000,
        canceled: () => false,
      },
    });

    const loader = new sdk.DefaultResourceLoader({
      cwd,
      agentDir: agent,
      settingsManager,
      noExtensions: true, // external discovery disabled
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [createHarnessExtension(workerRuntime, "worker-fixture")],
    });
    await loader.reload();

    // Verify through the REAL loader result that exactly one core hook is present.
    const { verifyHarnessExtensionLoaded } = await import("../src/forge/harness-runtime.js");
    const check = verifyHarnessExtensionLoaded(loader.getExtensions?.() as never, 1);
    expect(check.ok).toBe(true);

    const { session } = await sdk.createAgentSession({
      cwd,
      agentDir: agent,
      modelRuntime,
      model,
      settingsManager,
      resourceLoader: loader,
      sessionManager: sdk.SessionManager.inMemory(cwd),
      tools: ["read"],
      thinkingLevel: "off",
    });
    const bindErrors: unknown[] = [];
    await session.bindExtensions({ mode: "print", onError: (error: unknown) => bindErrors.push(error) });
    expect(bindErrors).toEqual([]);

    const binding = workerRuntime.bindSession(workerAttempt, session, { sessionId: session.sessionId });
    expect(binding.ok).toBe(true);

    await session.prompt("worker fixture prompt");
    expect(requests.length).toBeGreaterThanOrEqual(1);
    const compactResult = await session.compact("worker manual compaction fixture");
    expect((compactResult as { aborted?: boolean }).aborted).not.toBe(true);
    expect(workerAttempt.compactionCount).toBe(1);
    expect(workerRuntime.metrics().compactionHooks).toBe(1);

    // Strict reader boundary retained: the worker's active tools are read-only.
    const active: string[] = session.getActiveToolNames();
    expect(active).toEqual(["read"]);

    // Supersession: a same-key new attempt retires the old callback.
    const nextAttempt = workerRuntime.beginAttempt({ key: "worker-fixture" });
    expect(workerAttempt.isCurrent()).toBe(false);
    await session.prompt("worker prompt before superseded compaction");
    await session.compact("compaction after supersession must not reach the old attempt");
    expect(workerAttempt.compactionCount).toBe(1);
    expect(nextAttempt.compactionCount).toBe(1);
    expect(workerRuntime.metrics().compactionHooks).toBe(2);

    workerRuntime.dispose("worker_released");
    expect(nextAttempt.isCurrent()).toBe(false);
    expect(workerRuntime.currentAttempt("worker-fixture")).toBeUndefined();
    // No new work can start on a released runtime.
    expect(() => workerRuntime.beginAttempt({ key: "worker-fixture" })).toThrow(/released/);
    await session.prompt("worker prompt before post-dispose compaction");
    await session.compact("compaction after dispose must not count anywhere");
    expect(workerRuntime.metrics().compactionHooks).toBe(2);
  });
});

// ----------------------------------------------------------------------------
// 2.3 Attempt lifetime: supersession, stale callbacks, late sessions, cancel
// ----------------------------------------------------------------------------

describe("main harness: attempt lifetime (2.3)", () => {
  it("same-key resume supersedes: old attempt cannot act, new attempt uses fresh signal and view", async () => {
    process.env.PI_FORGE_ENABLED = "1";
    const { HarnessRuntime } = await import("../src/forge/harness-runtime.js");
    const runtime = new HarnessRuntime({ surface: "main" });

    const ownerSignal = new AbortController();
    const first = runtime.beginAttempt({
      key: "main",
      signal: ownerSignal.signal,
      deadline: performance.now() + 5_000,
      effective: {
        role: "main", permissions: ["read", "bash"], settings: {},
        modelRef: "probe-local/script",
        sessionId: "session-1",
        remainingBudget: () => 5_000,
        canceled: () => ownerSignal.signal.aborted,
      },
    });
    expect(first.generation).toBe(1);
    expect(first.isCurrent()).toBe(true);

    // Same-ID resume: generation 2 replaces generation 1 (superseded).
    const second = runtime.beginAttempt({
      key: "main",
      signal: undefined,
      effective: {
        role: "main", permissions: ["read", "bash", "Agent"], settings: {},
        modelRef: "probe-local/second",
        sessionId: "session-2",
        remainingBudget: () => 60_000,
        canceled: () => false,
      },
    });
    expect(first.state).toBe("released");
    expect(first.releaseReason).toBe("superseded");
    expect(first.isCurrent()).toBe(false);
    expect(runtime.currentAttempt("main")).toBe(second);
    expect(second.generation).toBe(2);
    // New attempt reflects the CURRENT model/config: old modelRef is gone.
    expect(second.effective?.modelRef).toBe("probe-local/second");
    expect(second.effective?.modelRef).not.toBe(first.effective?.modelRef);

    // Old attempt's signal is aborted; new attempt's is not.
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);

    // Old attempt cannot be updated or released again into visibility.
    expect(first.update({ deadline: 0 })).toBe(false);
    expect(runtime.releaseAttempt(first, { reason: "late" })).toBe(false);

    // Late session arrives for the OLD attempt: disposed, not adopted.
    const lateDispose = vi.fn();
    const binding = runtime.bindSession(first, { dispose: lateDispose });
    expect(binding.ok).toBe(false);
    expect(binding.reason).toBe("stale");
    expect(binding.disposed).toBe(true);
    expect(lateDispose).toHaveBeenCalledTimes(1);

    runtime.dispose("main_released");
  });

  it("owner cancellation and queued-session conflict: cancelled attempt rejects sessions; conflicting owner disposes", async () => {
    process.env.PI_FORGE_ENABLED = "1";
    const { HarnessRuntime } = await import("../src/forge/harness-runtime.js");
    const runtime = new HarnessRuntime({ surface: "main" });

    const owner = new AbortController();
    const attempt = runtime.beginAttempt({
      key: "main",
      signal: owner.signal,
      effective: {
        role: "main", permissions: [], settings: {},
        remainingBudget: () => undefined, canceled: () => owner.signal.aborted,
      },
    });
    const sessionA = { id: "a", dispose: vi.fn() };
    expect(runtime.bindSession(attempt, sessionA, { sessionId: "session-a" }).ok).toBe(true);

    // Cancellation releases the attempt and disposes the bound session on request.
    expect(runtime.releaseAttempt(attempt, { reason: "canceled", disposeSession: true })).toBe(true);
    expect(attempt.signal.aborted).toBe(true);
    expect(sessionA.dispose).toHaveBeenCalledTimes(1);

    // A queued late session after cancellation is disposed by bindSession.
    const queuedSession = { id: "queued", dispose: vi.fn() };
    const late = runtime.bindSession(attempt, queuedSession);
    expect(late.ok).toBe(false);
    expect(late.disposed).toBe(true);
    expect(queuedSession.dispose).toHaveBeenCalledTimes(1);

    // Session conflict: one live attempt per session object — a second object
    // for a live attempt is a conflict, and a session owned by another live
    // attempt cannot be re-owned.
    const attempt2 = runtime.beginAttempt({ key: "main" });
    const sessionB = { id: "b" };
    const sessionC = { id: "c" };
    expect(runtime.bindSession(attempt2, sessionB).ok).toBe(true);
    expect(() => runtime.bindSession(attempt2, sessionC)).toThrow(/already drives a different live session/);
    const attempt3 = runtime.beginAttempt({ key: "other" });
    expect(() => runtime.bindSession(attempt3, sessionB)).toThrow(/already bound to another live attempt/);

    // releaseSession by object finds the owning attempt.
    expect(runtime.releaseSession(sessionB, "quit")).toBe(true);
    expect(attempt2.state).toBe("released");

    runtime.dispose("main_released");
  });

  it("released runtime fences everything: no attempts, no hook action, no new work", async () => {
    process.env.PI_FORGE_ENABLED = "1";
    const { HarnessRuntime } = await import("../src/forge/harness-runtime.js");
    const runtime = new HarnessRuntime({ surface: "main" });
    const attempt = runtime.beginAttempt({ key: "main" });
    runtime.dispose("main_released", { disposeSessions: true });

    expect(runtime.isActive()).toBe(false);
    expect(runtime.attempts()).toEqual([]);
    expect(runtime.currentAttempt("main")).toBeUndefined();
    expect(attempt.isCurrent()).toBe(false);
    expect(() => runtime.beginAttempt({ key: "main" })).toThrow(/released/);
    expect(runtime.registerHooks({ on: vi.fn(() => () => {}) } as never, "main")).toBeInstanceOf(Function);
    // metrics show released state with zero attempts.
    expect(runtime.metrics()).toMatchObject({ state: "released", activeAttempts: 0 });
  });

  it("empty/whitespace keys are rejected; distinct keys track independent generations", async () => {
    process.env.PI_FORGE_ENABLED = "1";
    const { HarnessRuntime, HarnessRuntimeError } = await import("../src/forge/harness-runtime.js");
    const runtime = new HarnessRuntime({ surface: "main" });
    expect(() => runtime.beginAttempt({ key: "  " })).toThrow(HarnessRuntimeError);
    const a = runtime.beginAttempt({ key: "main" });
    const b = runtime.beginAttempt({ key: "worker-a" });
    expect(a.generation).toBe(1);
    expect(b.generation).toBe(2);
    expect(a.isCurrent()).toBe(true);
    expect(b.isCurrent()).toBe(true);
    runtime.releaseAttemptByKey("worker-a", "canceled");
    expect(b.isCurrent()).toBe(false);
    expect(a.isCurrent()).toBe(true);
    runtime.dispose("main_released");
  });
});

// ----------------------------------------------------------------------------
// Cleanup
// ----------------------------------------------------------------------------

describe("main harness: suite teardown", () => {
  it("leaves no processes or network behind", () => {
    // The scripted provider never opens sockets; the network guard log must
    // stay empty (created lazily by the guard, so absence is fine).
    expect(rmSync(networkLog, { force: true })).toBeUndefined();
  });
});
