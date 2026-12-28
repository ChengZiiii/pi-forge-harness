import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-ai", () => ({}));
vi.mock("../src/ui/tui-shim.js", () => {
  class MockText { content: string; constructor(content: string, _x: unknown, _y: unknown) { this.content = content; } }
  return { Text: MockText };
});
import { createWorktree, cleanupWorktree } from "../src/worktree.js";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCustomAgents } from "../src/custom-agents.js";
import { setTrustedProjectRoot, clearTrustedProjectRoot } from "../src/project-trust.js";
import { saveGlobalPermissionMode, saveProjectPermissionMode } from "../src/forge/permission-settings.js";
vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(message: string, public readonly code: string, public readonly context?: Record<string, unknown>) {
      super(message); this.name = "AgentRunnerError";
    }
  },
  normalizeMaxTurns: (n: number | undefined): number | undefined => (n === 0 ? undefined : n),
  getDefaultMaxTurns: () => undefined,
}));
vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
}));
vi.mock("../src/logger.js", () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("../src/hooks.js", () => ({ HookRegistry: class { dispatch = vi.fn(async () => "allow" as const); } }));
vi.mock("../src/custom-agents.js", () => ({
  loadCustomAgents: vi.fn(async () => new Map()),
  loadAgentSourceCopiesSync: vi.fn(() => ({ project: [], global: [], builtin: [] })),
  resolveBooleanOptional: vi.fn((v: unknown) => (typeof v === "string" ? v === "true" : Boolean(v))),
  resolveBooleanWithDefault: vi.fn((v: unknown, def: boolean) => typeof v === "string" ? v === "true" : (v ?? def)),
  parseFrontmatter: vi.fn(() => ({})),
}));
vi.mock("../src/output-file.js", () => ({
  createOutputFilePath: vi.fn(() => "/tmp/orch-test-output.md"),
  streamToOutputFile: vi.fn(() => () => {}),
  writeInitialEntry: vi.fn(),
}));

import { AgentManager } from "../src/agent-manager.js";
import { setDefaultJoinMode, setOrchestrationMode, type OrchestrationMode } from "../src/agent-registry.js";
import { runAgent } from "../src/agent-runner.js";
import { BatchOrchestrator } from "../src/batch-orchestrator.js";
import { clearDispatchHistory, computeDispatchHistogram } from "../src/dispatch-history.js";
import { clearSessionPermissionState, setSessionApprovalMemory, setSessionPermissionOverride } from "../src/forge/permission-mode.js";
import { createAgentTool } from "../src/tools/agent.js";
import type { ToolContext } from "../src/tools/context.js";

function buildToolContext() {
  const manager = new AgentManager();
  const groupJoin = { registerGroup: vi.fn(), onAgentComplete: vi.fn(() => "pass" as const) } as any;
  const swarmJoin = {
    createSwarm: vi.fn(() => "swarm-it-1"), addAgentToSwarm: vi.fn(() => true),
    onAgentComplete: vi.fn(() => "pass" as const), listSwarms: vi.fn(() => []),
  } as any;
  const liveWidgets = {
    ensureTimer: vi.fn(), debouncedUpdate: vi.fn(), markFinished: vi.fn(), setUICtx: vi.fn(),
    update: vi.fn(), onTurnStart: vi.fn(), bind: vi.fn(), dispose: vi.fn(),
  } as any;
  const agentActivity = new Map<string, any>();
  const batchOrchestrator = new BatchOrchestrator({ manager, groupJoin, swarmJoin, onAgentHandled: vi.fn(), onWidgetUpdate: vi.fn() });
  const scheduler = { isActive: () => false } as any;
  const pi = { events: { emit: vi.fn() } } as any;
  const piCtx = {
    cwd: "/tmp", model: undefined, ui: undefined,
    modelRegistry: {
      getAvailable: () => [
        { provider: "anthropic", id: "claude-sonnet-4-5-20250901", name: "Claude Sonnet" },
        { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku" },
      ],
      getAll: () => [
        { provider: "anthropic", id: "claude-sonnet-4-5-20250901", name: "Claude Sonnet" },
        { provider: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku" },
      ],
      find: (provider: string, id: string) => provider === "anthropic" && ["claude-sonnet-4-5-20250901", "claude-haiku-4-5"].includes(id)
        ? { provider, id, name: id } : undefined,
    },
    sessionManager: { getSessionId: () => "integration-test-session" },
  } as any;
  const ctx: ToolContext = {
    pi, manager, liveWidgets, agentActivity, batchOrchestrator, scheduler, swarmJoin,
    hookRegistry: { dispatch: vi.fn(async () => "allow" as const) } as any,
    sendIndividualNudge: vi.fn(), cancelNudge: vi.fn(), scheduleNudge: vi.fn(),
  };
  return { ctx, manager, groupJoin, swarmJoin, piCtx };
}

function installRunAgentMock(text: string | string[]) {
  const list = Array.isArray(text) ? text : [text];
  let calls = 0;
  vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
    const responseText = list[Math.min(calls++, list.length - 1)];
    const session = { dispose: vi.fn() } as any;
    opts.onSessionCreated?.(session);
    return { responseText, session, aborted: false, steered: false } as any;
  });
  return { countCalls: () => calls };
}

describe("orchestration-dispatch integration — ordinary Agent is always a single dispatch", () => {
  let agentDir: string;
  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "forge-agent-integration-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.clearAllMocks();
    setDefaultJoinMode("async");
    clearDispatchHistory();
  });
  afterEach(() => {
    clearTrustedProjectRoot();
    vi.unstubAllEnvs();
    rmSync(agentDir, { recursive: true, force: true });
    clearSessionPermissionState("integration-test-session");
    setOrchestrationMode("single");
    setDefaultJoinMode("smart");
  });

  it.each<OrchestrationMode>(["single", "auto", "crew", "swarm"])(
    "legacy mode %s with review/plan/compare keywords spawns exactly one role for foreground calls",
    async (mode) => {
      setOrchestrationMode(mode);
      const tally = installRunAgentMock("single worker result");
      const before = computeDispatchHistogram();
      const { ctx, manager, groupJoin, swarmJoin, piCtx } = buildToolContext();
      const tool = createAgentTool(ctx);
      const result: any = await tool.execute!("call-id", {
        subagent_type: "general-purpose",
        prompt: "Please review the plan, compare alternatives and implement the refactor in ./a.ts and ./b.ts",
        description: "review plan compare",
      } as any, undefined, undefined, piCtx);

      expect(tally.countCalls()).toBe(1);
      expect(manager.listAgents()).toHaveLength(1);
      expect(manager.listAgents()[0]!.type).toBe("general-purpose");
      expect(groupJoin.registerGroup).not.toHaveBeenCalled();
      expect(groupJoin.onAgentComplete).not.toHaveBeenCalled();
      expect(swarmJoin.createSwarm).not.toHaveBeenCalled();
      expect(swarmJoin.addAgentToSwarm).not.toHaveBeenCalled();
      const text = result.content[0].text as string;
      expect(text).toContain("single worker result");
      expect(text).not.toContain("Crew completed");
      const after = computeDispatchHistogram();
      expect(after.byKind.single - before.byKind.single).toBe(1);
      expect(after.byKind.crew - before.byKind.crew).toBe(0);
      expect(after.byKind.swarm - before.byKind.swarm).toBe(0);
      expect(after.bySource.explicit - before.bySource.explicit).toBe(1);
    },
  );

  it("joins two independent background calls without creating a managed group", async () => {
    const { ctx, manager, groupJoin, swarmJoin, piCtx } = buildToolContext();
    piCtx.hasUI = true;
    piCtx.ui = { confirm: vi.fn(async () => true) };
    const tool = createAgentTool(ctx);
    const tally = installRunAgentMock("separate result");
    const roles = ["Explore", "general-purpose"];
    await Promise.all(roles.map(role => tool.execute!(role, {
      subagent_type: role, description: role, prompt: "inspect", run_in_background: true,
    } as any, undefined, undefined, piCtx)));
    const records = manager.listAgents();
    expect(records.map(r => r.type).sort()).toEqual(roles);
    await Promise.all(records.map(r => r.promise));
    expect(tally.countCalls()).toBe(2);
    expect(groupJoin.registerGroup).not.toHaveBeenCalled();
    expect(swarmJoin.createSwarm).not.toHaveBeenCalled();
  });

  it.each(["async", "smart", "group", "swarm"] as const)(
    "background dispatch under join mode %s never creates extra agents or join side effects",
    async (join) => {
      setOrchestrationMode("crew");
      setDefaultJoinMode(join);
      const tally = installRunAgentMock("background worker result");
      const { ctx, manager, groupJoin, swarmJoin, piCtx } = buildToolContext();
      const tool = createAgentTool(ctx);
      piCtx.hasUI = true;
      piCtx.ui = { confirm: vi.fn(async () => true) };
      const result: any = await tool.execute!("call-bg", {
        subagent_type: "Explore",
        prompt: "Plan and compare two options for background work",
        description: "bg work",
        run_in_background: true,
      } as any, undefined, undefined, piCtx);
      const text = result.content[0].text as string;
      expect(text).toMatch(/Agent started in background/);
      expect(piCtx.ui.confirm).toHaveBeenCalledTimes(1);
      const records = manager.listAgents();
      expect(records).toHaveLength(1);
      await records[0]!.promise;
      expect(tally.countCalls()).toBe(1);
      expect(groupJoin.registerGroup).not.toHaveBeenCalled();
      expect(swarmJoin.createSwarm).not.toHaveBeenCalled();
    },
  );

  const background = { subagent_type: "Explore", prompt: "review files", description: "review", run_in_background: true };
  it.each(["standard", "readOnly"] as const)("requires a fresh %s decision despite approval memory", async mode => {
    const { ctx, piCtx, manager } = buildToolContext();
    setSessionPermissionOverride("integration-test-session", mode);
    setSessionApprovalMemory("integration-test-session", true);
    const tool = createAgentTool(ctx);
    const run = () => tool.execute!("bg", background, undefined, undefined, piCtx);
    await run(); // no UI
    piCtx.hasUI = true;
    piCtx.ui = { confirm: vi.fn(async () => false) };
    await run();
    piCtx.ui.confirm.mockImplementationOnce(async () => {
      setSessionPermissionOverride("integration-test-session", "yolo");
      setSessionPermissionOverride("integration-test-session", mode);
      return true;
    });
    await run();
    expect(piCtx.ui.confirm).toHaveBeenCalledTimes(2);
    expect(manager.listAgents()).toHaveLength(0);
  });

  it("ignores project roles and project YOLO after persisted denial on RPC", async () => {
    const { ctx, piCtx, manager } = buildToolContext();
    piCtx.cwd = agentDir;
    piCtx.isProjectTrusted = () => true;
    setTrustedProjectRoot(agentDir);
    expect(saveProjectPermissionMode(agentDir, "yolo")).toBe(true);
    new ProjectTrustStore(agentDir).set(agentDir, false);
    const result: any = await createAgentTool(ctx).execute!("bg", background, undefined, undefined, piCtx);
    expect(loadCustomAgents).toHaveBeenCalledWith(agentDir, { projectTrusted: false });
    expect(result.content[0].text).toMatch(/requires interactive approval/);
    expect(manager.listAgents()).toHaveLength(0);
  });

  it.each(["project round trip", "unrelated global change", "persisted denial"])("rechecks a fresh background Agent after worktree setup: %s", async change => {
    const { ctx, piCtx, manager } = buildToolContext();
    piCtx.cwd = agentDir;
    piCtx.isProjectTrusted = () => true;
    setTrustedProjectRoot(agentDir);
    expect(saveProjectPermissionMode(agentDir, "yolo")).toBe(true);
    let release!: (value: { path: string; branch: string }) => void;
    vi.mocked(createWorktree).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const tally = installRunAgentMock("ok");
    await createAgentTool(ctx).execute!("bg", { ...background, isolation: "worktree" }, undefined, undefined, piCtx);
    const record = manager.listAgents()[0]!;
    expect(record.status).toBe("queued");
    expect(tally.countCalls()).toBe(0);
    if (change === "project round trip") {
      expect(saveProjectPermissionMode(agentDir, "standard")).toBe(true);
      expect(saveProjectPermissionMode(agentDir, "yolo")).toBe(true);
    } else if (change === "persisted denial") {
      new ProjectTrustStore(agentDir).set(agentDir, false);
    } else {
      expect(saveGlobalPermissionMode("readOnly")).toBe(true);
    }
    release({ path: join(agentDir, "worktree"), branch: "test" });
    if (change === "unrelated global change") {
      await record.promise;
      expect(tally.countCalls()).toBe(1);
    } else {
      await expect(record.promise).rejects.toThrow(/authorization changed/);
      expect(tally.countCalls()).toBe(0);
      expect(cleanupWorktree).toHaveBeenCalledOnce();
    }
  });

  it.each([true, false])("full YOLO skips only the ordinary Agent approval (hasUI=%s)", async hasUI => {
    const { ctx, piCtx, manager } = buildToolContext();
    setSessionPermissionOverride("integration-test-session", "yolo");
    const confirm = vi.fn(async () => false);
    piCtx.hasUI = hasUI;
    piCtx.ui = { confirm };
    installRunAgentMock("ok");
    const spawn = vi.spyOn(manager, "spawn");
    await createAgentTool(ctx).execute!("bg", background, undefined, undefined, piCtx);
    expect(confirm).not.toHaveBeenCalled();
    expect(manager.listAgents()).toHaveLength(1);
    await manager.listAgents()[0]!.promise;
    setSessionPermissionOverride("integration-test-session", "standard");
    expect(spawn.mock.calls[0]![4]?.preStartCheck?.()).toMatch(/authorization changed/);
  });

  it("explicit independent invocations remain separately traceable and only join when explicitly requested", async () => {
    setOrchestrationMode("auto");
    const tally = installRunAgentMock(["one", "two"]);
    const { ctx, manager, piCtx } = buildToolContext();
    const tool = createAgentTool(ctx);
    const r1: any = await tool.execute!("call-1", { subagent_type: "general-purpose", prompt: "same prompt", description: "first" } as any, undefined, undefined, piCtx);
    const r2: any = await tool.execute!("call-2", { subagent_type: "general-purpose", prompt: "same prompt", description: "second" } as any, undefined, undefined, piCtx);
    expect(tally.countCalls()).toBe(2);
    expect(manager.listAgents()).toHaveLength(2);
    expect(new Set(manager.listAgents().map(r => r.id)).size).toBe(2);
    expect(r1.content[0].text).toContain("one");
    expect(r2.content[0].text).toContain("two");
  });
});
