import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-ai", () => ({}));
vi.mock("../src/ui/tui-shim.js", () => {
  class MockText { content: string; constructor(content: string, _x: unknown, _y: unknown) { this.content = content; } }
  return { Text: MockText };
});
import { createWorktree, cleanupWorktree } from "../src/worktree.js";
import { ordinaryReminder } from "../src/forge/workflows/work-context.js";
import { registerWorkflows } from "../src/forge/workflows/index.js";
import { listProjectWorkflowFiles } from "../src/forge/workflows/project-workflow-files.js";
import { SessionManager, ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAgentSourceCopiesSync } from "../src/custom-agents.js";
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
vi.mock("../src/custom-agents.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/custom-agents.js")>();
  return { ...actual, loadAgentSourceCopiesSync: vi.fn(actual.loadAgentSourceCopiesSync) };
});
vi.mock("../src/output-file.js", () => ({
  createOutputFilePath: vi.fn(() => "/tmp/orch-test-output.md"),
  streamToOutputFile: vi.fn(() => () => {}),
  writeInitialEntry: vi.fn(),
}));

import { AgentManager } from "../src/agent-manager.js";
import { setDefaultJoinMode, setOrchestrationMode, setSchedulingEnabled, type OrchestrationMode } from "../src/agent-registry.js";
import { runAgent } from "../src/agent-runner.js";
import { NotificationHub } from "../src/notification-hub.js";
import { BatchOrchestrator } from "../src/batch-orchestrator.js";
import { clearDispatchHistory, computeDispatchHistogram } from "../src/dispatch-history.js";
import { clearSessionPermissionState, setSessionApprovalMemory, setSessionPermissionOverride } from "../src/forge/permission-mode.js";
import { createAgentTool } from "../src/tools/agent.js";
import { writeInitialEntry } from "../src/output-file.js";
import { createGetResultTool } from "../src/tools/get-result.js";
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
    cwd: "/tmp", model: { provider: "anthropic", id: "claude-sonnet-4-5-20250901", name: "Claude Sonnet" }, ui: undefined,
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
    setSchedulingEnabled(false);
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

  it.each([["haiku", "anthropic/claude-haiku-4-5"], ["inherit", "inherit"]])(
    "stores scheduled model %s and token budget", async (input, expected) => {
      setSchedulingEnabled(true);
      const { ctx, piCtx } = buildToolContext();
      const addJob = vi.fn(async () => ({ id: "job", name: "inspect" }));
      ctx.scheduler = { isActive: () => true, addJob, getNextRun: () => "later" } as any;
      const result: any = await createAgentTool(ctx).execute!("schedule", {
        subagent_type: "general-purpose", description: "inspect", prompt: "inspect",
        schedule: "+10m", model: input, max_spend_tokens: 2000,
      } as any, undefined, undefined, piCtx);
      expect(result.content[0].text).toContain("Scheduled");
      expect(addJob).toHaveBeenCalledWith(expect.objectContaining({ model: expected, max_tokens: 2000 }));
    },
  );

  it("returns the actual agent ID when optional transcript initialization fails", async () => {
    const { ctx, manager, piCtx } = buildToolContext();
    piCtx.hasUI = true;
    piCtx.ui = { confirm: vi.fn(async () => true) };
    installRunAgentMock("result survives");
    vi.mocked(writeInitialEntry).mockImplementationOnce(() => { throw new Error("disk unavailable"); });
    const result: any = await createAgentTool(ctx).execute!("bg", {
      subagent_type: "general-purpose", description: "inspect", prompt: "inspect", run_in_background: true,
    } as any, undefined, undefined, piCtx);
    const record = manager.listAgents()[0]!;
    expect(result.content[0].text).toContain(`Agent ID: ${record.id}`);
    expect(result.content[0].text).toContain("disk unavailable");
    expect(record.outputFile).toBeUndefined();
    await record.promise;
    const status: any = await createGetResultTool(ctx).execute!("result", { agent_id: record.id }, undefined, undefined, piCtx);
    expect(status.content[0].text).toContain("disk unavailable");
    expect(status.content[0].text).toContain("result survives");
  });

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
  it("delivers ordinary collaboration receipts without queueing another model request", () => {
    const { ctx } = buildToolContext();
    ctx.pi.sendMessage = vi.fn();
    let idle = false;
    const hub = new NotificationHub({ pi: ctx.pi, agentActivity: ctx.agentActivity, getWidgets: () => ctx.liveWidgets,
      cooperationDelivery: () => idle ? "wake" : "hold" });
    const record = { id: "A", description: "A", status: "completed", result: "verified", toolUses: 0,
      type: "Explore", lifetimeUsage: { input: 2, output: 1 }, startedAt: 1, completedAt: 3 } as any;
    hub.emitIndividual(record);
    expect(ctx.pi.sendMessage).toHaveBeenLastCalledWith(expect.anything(), { deliverAs: "followUp" });
    record.cooperation = { sessionId: "s", workId: "a", method: "swarm" };
    hub.emitIndividual(record);
    expect(ctx.pi.sendMessage).toHaveBeenCalledTimes(1);
    record.resultConsumed = true;
    idle = true;
    hub.settle(false);
    expect(ctx.pi.sendMessage).toHaveBeenCalledTimes(1);
    idle = false;
    hub.emitIndividual({ ...record, id: "B", resultConsumed: false });
    idle = true;
    hub.settle(false);
    expect(ctx.pi.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ display: true }), { triggerTurn: true });
    hub.settle(false);
    expect(ctx.pi.sendMessage).toHaveBeenCalledTimes(2);
    idle = false;
    hub.emitIndividual({ ...record, id: "C", resultConsumed: false });
    hub.settle(true);
    expect(ctx.pi.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ display: true }), { triggerTurn: false });
  });

  it.each(["crew", "swarm", "dynamic"])("rejects command-only %s before background confirmation even without cooperation", async kind => {
    writeFileSync(join(agentDir, "forgeharness.json"), JSON.stringify({ allowCrewFromChat: false, allowSwarmFromChat: false, allowDynamicFromChat: false }));
    const { ctx, manager, piCtx } = buildToolContext();
    const root = mkdtempSync(join(agentDir, "project-"));
    const sm = SessionManager.inMemory(root);
    const confirm = vi.fn(async () => true);
    Object.assign(piCtx, { cwd: root, isProjectTrusted: () => true, sessionManager: sm, hasUI: true, ui: { confirm } });
    ctx.pi.appendEntry = sm.appendCustomEntry.bind(sm);
    ctx.projectWriter = registerWorkflows({ on() {} } as any).projectWriter;
    sm.appendMessage({ role: "user", content: `Use ${kind} to execute this fixture inspection.`, timestamp: Date.now() });
    const tool = createAgentTool(ctx);
    const result = await tool.execute!("call", background, undefined, undefined, piCtx);
    expect(result.content[0].text).toContain(`/${kind} <request>`);
    expect(confirm).not.toHaveBeenCalled();
    setSchedulingEnabled(true);
    const addJob = vi.fn();
    ctx.scheduler = { isActive: () => true, addJob } as any;
    const scheduled = await tool.execute!("schedule", { ...background, schedule: "+10m" }, undefined, undefined, piCtx);
    expect(scheduled.content[0].text).toContain(`/${kind} <request>`);
    expect(addJob).not.toHaveBeenCalled();
    expect(manager.listAgents()).toHaveLength(0);
    expect(listProjectWorkflowFiles(root)).toHaveLength(0);
    expect(sm.getEntries()).toHaveLength(1);
  });

  it("checks the current request before resuming a worker, without cutting off existing work", async () => {
    const { ctx, manager, piCtx } = buildToolContext();
    const root = mkdtempSync(join(agentDir, "project-"));
    const sm = SessionManager.inMemory(root);
    Object.assign(piCtx, { cwd: root, isProjectTrusted: () => true, sessionManager: sm, hasUI: true, ui: { confirm: async () => true } });
    ctx.pi.appendEntry = sm.appendCustomEntry.bind(sm);
    ctx.projectWriter = registerWorkflows({ on() {} } as any).projectWriter;
    installRunAgentMock("verified");
    const tool = createAgentTool(ctx);
    const user = (content: string) => sm.appendMessage({ role: "user", content, timestamp: Date.now() });
    user("使用 Crew 检查日期");
    await tool.execute!("first", background, undefined, undefined, piCtx);
    const worker = manager.listAgents()[0]!;
    await worker.promise;
    const resume = vi.spyOn(manager, "resume").mockResolvedValue(worker);
    const again = (id: string) => tool.execute!(id, { ...background, resume: worker.id }, undefined, undefined, piCtx);
    writeFileSync(join(agentDir, "forgeharness.json"), JSON.stringify({ allowCrewFromChat: false, allowSwarmFromChat: false }));
    user("继续");
    await again("continue");
    expect(resume).toHaveBeenCalledOnce();
    user("继续，不要使用 Crew，请用普通子代理");
    expect((await again("ordinary")).content[0].text).toContain("ordinary");
    user("只起草 Crew 方案，禁止派工");
    expect((await again("draft")).content[0].text).toContain("Draft");
    user("使用 Swarm 执行其他任务");
    expect((await again("new")).content[0].text).toContain("/swarm");
    expect(resume).toHaveBeenCalledOnce();
  });

  it("links parallel Agent receipts to a single original and reports an independent failed save without replay", async () => {
    const { ctx, manager, piCtx } = buildToolContext();
    const root = mkdtempSync(join(agentDir, "project-"));
    const sm = SessionManager.inMemory(root);
    Object.assign(piCtx, { cwd: root, isProjectTrusted: () => true, sessionManager: sm, hasUI: true, ui: { confirm: async () => true } });
    ctx.pi.appendEntry = sm.appendCustomEntry.bind(sm);
    ctx.projectWriter = registerWorkflows({ on() {} } as any).projectWriter;
    const tally = installRunAgentMock("verified");
    const tool = createAgentTool(ctx);
    const dispatch = (id: string) => tool.execute!(id, { ...background, description: id, work_basis: id }, undefined, undefined, piCtx);
    sm.appendMessage({ role: "user", content: "使用 Crew 检查日期和名称", timestamp: Date.now() });
    const results = await Promise.all([dispatch("date"), dispatch("name")]);
    const files = listProjectWorkflowFiles(root);
    expect(files).toHaveLength(1);
    for (const result of results) {
      expect(result.details).toMatchObject({ agentId: expect.any(String), cooperation: { method: "crew", workId: files[0]!.item!.id } });
      expect(result.content[0].text).toContain(files[0]!.path);
    }
    piCtx.isProjectTrusted = () => false;
    sm.appendMessage({ role: "user", content: "用 Swarm 核对另一项", timestamp: Date.now() });
    const failed = await dispatch("other");
    expect(failed.content[0].text).toContain("not saved");
    expect(failed.details).toMatchObject({ agentId: expect.any(String), cooperation: { method: "swarm" } });
    await Promise.all(manager.listAgents().map(r => r.promise));
    expect(tally.countCalls()).toBe(3);
    expect(listProjectWorkflowFiles(root)).toHaveLength(1);
  });

  it("keeps Crew seats across omitted labels and separates Swarm and ordinary requests", async () => {
    const { ctx, manager, piCtx } = buildToolContext();
    const sm = SessionManager.inMemory();
    piCtx.sessionManager = sm;
    piCtx.hasUI = true;
    piCtx.ui = { confirm: vi.fn(async () => true) };
    ctx.pi.appendEntry = sm.appendCustomEntry.bind(sm);
    const user = (content: string) => sm.appendMessage({ role: "user", content, timestamp: Date.now() });
    const tool = createAgentTool(ctx);
    const dispatch = async (id: string, extra = {}) => {
      const result = await tool.execute!(id, { ...background, description: id, ...extra }, undefined, undefined, piCtx);
      sm.appendMessage({ role: "toolResult", toolName: "Agent", toolCallId: id, ...result, isError: false, timestamp: Date.now() } as any);
      return result;
    };
    manager.setConcurrencyResolver(kind => ({ value: kind === "crew" ? 1 : 2, source: "builtin" }));
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(runAgent).mockImplementation(async () => {
      await hold;
      return { responseText: "ok", aborted: false, steered: false } as any;
    });
    const a = user("用 Crew 执行模块A，检查后停下");
    await dispatch("A1", { cooperation: "crew", work_basis: "模块A" });
    await dispatch("A2");
    expect(manager.getConcurrency("crew").active).toBe(1);
    expect(manager.listAgents().find(r => r.description === "A2")?.status).toBe("queued");
    expect((await dispatch("A1")).content[0].text).toContain("already dispatched");
    for (let i = 0; i < 3; i++) sm.appendCompaction("unrelated", null, 100);
    expect(ordinaryReminder(ctx.pi, piCtx, manager.listAgents())).toContain("检查后停下");
    const restarted = SessionManager.inMemory(piCtx.cwd, undefined, [sm.getHeader()!, ...sm.getEntries()]);
    const restored = ordinaryReminder(ctx.pi, { ...piCtx, sessionManager: restarted }, []);
    expect(restored).toContain("A1: unknown (last known: running)");
    expect(restored).toContain("A2: unknown (last known: queued)");
    expect(restored).toContain("ALL current-wave receipts");
    const b = user("用 Swarm 执行模块B");
    await dispatch("B1", { work_basis: "模块B" });
    expect(manager.getConcurrency("swarm").active).toBe(1);
    user("另外审查模块C");
    await dispatch("C");
    expect(manager.getConcurrency("agent").active).toBe(1);
    const records = manager.listAgents();
    expect(records).toHaveLength(4);
    expect(records.find(r => r.description === "C")?.cooperation).toBeUndefined();
    expect(records.find(r => r.description === "B1")?.cooperation?.workId).toBe(b);
    expect(ordinaryReminder(ctx.pi, piCtx, records)).toBeUndefined();
    piCtx.ui.confirm.mockResolvedValueOnce(false);
    const denied = await dispatch("denied");
    expect(denied.content[0].text).toContain("not approved");
    expect(manager.listAgents()).toHaveLength(4);
    manager.setSessionLimits({ maxAgentsPerSession: 4 });
    const limited = await dispatch("limited");
    expect(limited.content[0].text).toMatch(/limit/i);
    expect(manager.listAgents()).toHaveLength(4);
    manager.setSessionLimits({ maxAgentsPerSession: 0 });
    user("继续模块A");
    expect(ordinaryReminder(ctx.pi, piCtx, records)).toContain("A2: queued");
    expect(ordinaryReminder(ctx.pi, piCtx, records)).not.toContain("B1");
    release();
    await Promise.all(records.map(r => r.promise));
    expect(records.filter(r => r.cooperation?.workId === a)).toHaveLength(2);
    expect(manager.getConcurrency("crew").active).toBe(0);
    expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(4);
    user("改用 Swarm 执行模块A");
    await dispatch("A3", { cooperation: "swarm", work_basis: "模块A" });
    expect(ordinaryReminder(ctx.pi, piCtx, manager.listAgents())).toContain("Refill ready");
    const revised = manager.listAgents().find(r => r.description === "A3")!;
    expect(revised.cooperation).toMatchObject({ workId: a, method: "swarm" });
    expect(records.find(r => r.description === "A1")?.cooperation?.method).toBe("crew");
    await revised.promise;
    user("结束模块A");
    expect(ordinaryReminder(ctx.pi, piCtx, manager.listAgents())).toBeUndefined();
    sm.newSession();
    expect(ordinaryReminder(ctx.pi, piCtx, manager.listAgents())).toBeUndefined();
  });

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
    expect(loadAgentSourceCopiesSync).toHaveBeenCalledWith(agentDir, expect.objectContaining({ projectTrusted: false }));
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
