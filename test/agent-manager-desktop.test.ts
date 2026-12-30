import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentManager, activeAgentStorage } from "../src/agent-manager.js";
import { isComputerUseEnabled, setComputerUseEnabled } from "../src/agent-registry.js";
import { registerAgents, getAgentConfig, getAllTypes, getConfig, isValidType } from "../src/agent-types.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentConfig, AgentRecord } from "../src/types.js";
import { registerDesktop, type DesktopBinding, type DesktopConfirmRequest, type DesktopController, type DesktopToolDefinition, type DesktopToolSet } from "../src/forge/desktop/index.js";
import { clearSessionPermissionState, setSessionPermissionOverride } from "../src/forge/permission-mode.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(message: string, public readonly code: string, public readonly context?: Record<string, unknown>) {
      super(message);
      this.name = "AgentRunnerError";
    }
  },
}));

vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
}));

import { runAgent } from "../src/agent-runner.js";

type RunOptions = Parameters<typeof runAgent>[3] & { desktopToolsFor?: (input: any) => Array<{ name: string; tool: any }> | undefined };

function role(name: string, overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name,
    description: `${name} description`,
    builtinToolNames: ["read", "write", "bash"],
    toolsSpecified: false,
    extensions: false,
    skills: false,
    systemPrompt: "work",
    promptMode: "replace",
    enabled: true,
    ...overrides,
  };
}

function mainContext(options: { sessionId?: string; trusted?: boolean; hasUI?: boolean } = {}) {
  let sessionId = options.sessionId ?? "main-session";
  const confirmCalls: Array<{ title: string; detail: string; options: any }> = [];
  let confirmImpl: (title: string, detail: string, options: any) => Promise<boolean> =
    async () => true;
  const ctx: any = {
    cwd: "/tmp/project",
    hasUI: options.hasUI ?? true,
    isProjectTrusted: () => options.trusted ?? true,
    sessionManager: { getSessionId: () => sessionId },
    ui: {
      confirm: (title: string, detail: string, confirmOptions: any) => {
        confirmCalls.push({ title, detail, options: confirmOptions });
        return confirmImpl(title, detail, confirmOptions);
      },
    },
  };
  return {
    ctx,
    confirmCalls,
    setConfirm(fn: typeof confirmImpl) { confirmImpl = fn; },
    setSessionId(id: string) { sessionId = id; },
  };
}

class RecordingDesktopController implements DesktopController {
  stateValue = "idle" as const;
  bindings: DesktopBinding[] = [];
  released: string[] = [];
  created = 0;
  state() { return this.stateValue; }
  status() { return { state: this.stateValue, enabled: false, settingEnabled: false, reason: "", resolved: null, version: null, probed: false }; }
  async shutdown() {}
  releaseDriverSession(id: string) { this.released.push(id); }
  createToolsForBinding(binding: DesktopBinding): DesktopToolSet {
    this.bindings.push(binding);
    this.created++;
    const tool = (name: string, execute: DesktopToolDefinition["execute"]): DesktopToolDefinition => ({
      name, label: name, description: name, parameters: {} as any, execute,
    });
    const computer = tool("computer", async (_id, args, signal) => {
      const eligible = binding.checkEligible();
      if (!eligible.ok) return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: eligible.reason }) }], details: {} };
      if (args.action && args.action !== "list_windows") {
        const approved = await binding.confirm({
          kind: "path",
          permission: "driver",
          title: `Desktop driver path confirmation (${binding.label})`,
          detail: "Non-standard driver path",
          timeoutMs: 1000,
          signal,
        });
        if (!approved) return { content: [{ type: "text", text: JSON.stringify({ ok: false, error: "denied" }) }], details: {} };
      }
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, session: binding.driverSessionId }) }], details: {} };
    });
    const status = tool("computer_status", async () => ({ content: [{ type: "text", text: "{}" }], details: {} }));
    return { computer, computer_status: status };
  }
}

function pendingRunner() {
  const captured: RunOptions[] = [];
  const finishes: Array<() => void> = [];
  vi.mocked(runAgent).mockImplementation(((_ctx: any, _type: any, _prompt: any, options: any) => {
    captured.push(options);
    return new Promise((resolve) => {
      finishes.push(() => resolve({
        responseText: "done",
        session: { sessionId: `child-${options.agentId}`, dispose: vi.fn() },
        aborted: false,
        steered: false,
      }));
    });
  }) as any);
  return { captured, finishes };
}

function desktopInput(id: string, type: string, overrides: Record<string, unknown> = {}) {
  const config = getAgentConfig(type);
  return {
    agentId: id,
    type,
    agentConfig: config,
    toolNames: [...(config?.builtinToolNames ?? [])],
    isReadOnly: false,
    toolsSpecified: false,
    scopedFiles: false,
    ...overrides,
  };
}

describe("AgentManager worker desktop wiring", () => {
  let dir: string;
  let manager: AgentManager;
  let controller: RecordingDesktopController;
  let runner: ReturnType<typeof pendingRunner>;
  let main: ReturnType<typeof mainContext>;
  let getMode: (sessionId: string) => string | undefined;
  let previousComputerUse: boolean;

  beforeEach(() => {
    previousComputerUse = isComputerUseEnabled();
    setComputerUseEnabled(true);
    dir = mkdtempSync(path.join(tmpdir(), "forge-worker-desktop-"));
    vi.stubEnv("PI_CODING_AGENT_DIR", path.join(dir, "agent"));
    registerAgents(new Map([
      ["desk-worker", role("desk-worker")],
      ["desk-off", role("desk-off", { computerUse: false })],
      ["desk-disabled", role("desk-disabled", { enabled: false })],
      ["desk-deny-all", role("desk-deny-all", { disallowedTools: ["*"] })],
      ["desk-parent-off", role("desk-parent-off", { computerUse: false })],
      ["reader-worker", role("reader-worker", { builtinToolNames: ["read"] })],
      ["empty-worker", role("empty-worker", { builtinToolNames: [] })],
    ]));
    manager = new AgentManager(undefined, 5);
    controller = new RecordingDesktopController();
    getMode = () => "normal";
    manager.setDesktopController(controller, { getSessionMode: (sid) => getMode(sid) });
    runner = pendingRunner();
    main = mainContext();
  });

  afterEach(async () => {
    setComputerUseEnabled(previousComputerUse);
    for (const finish of runner.finishes) finish();
    manager.dispose();
    registerAgents(new Map());
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function spawn(type: string, ctx = main.ctx): string {
    vi.mocked(runAgent).mockClear();
    const id = manager.spawn({} as any, ctx, type, "work", { description: "test" });
    return id;
  }

  async function lastOptions(): Promise<RunOptions> {
    await vi.waitFor(() => expect(runner.captured.length).toBeGreaterThan(0));
    return runner.captured[runner.captured.length - 1];
  }

  async function start(type: string, ctx = main.ctx): Promise<{ id: string; options: RunOptions; record: AgentRecord }> {
    const before = runner.captured.length;
    const id = spawn(type, ctx);
    await vi.waitFor(() => expect(runner.captured.length).toBeGreaterThan(before));
    const options = runner.captured[runner.captured.length - 1];
    return { id, options, record: manager.getRecord(id)! };
  }

  it("injects both desktop tools by default and filters role, reader, scope, fixed-tool and denial cases", async () => {
    const { id, options } = await start("desk-worker");
    const tools = options.desktopToolsFor!(desktopInput(id, "desk-worker"));
    expect(tools?.map((entry) => entry.name)).toEqual(["computer", "computer_status"]);
    const binding = controller.bindings.at(-1)!;
    expect(binding.kind).toBe("worker");
    expect(binding.mainSessionId).toBe("main-session");
    expect(binding.driverSessionId).toContain(id);
    expect(binding.label).toContain("desk-worker");
    expect(binding.checkEligible()).toEqual({ ok: true });

    const off = await start("desk-off");
    expect(off.options.desktopToolsFor!(desktopInput(off.id, "desk-off"))).toBeUndefined();

    const laterDisabled = await start("desk-worker");
    registerAgents(new Map([["desk-worker", role("desk-worker", { enabled: false })]]));
    expect(laterDisabled.options.desktopToolsFor!(desktopInput(laterDisabled.id, "desk-worker"))).toBeUndefined();
    registerAgents(new Map([
      ["desk-worker", role("desk-worker")],
      ["desk-off", role("desk-off", { computerUse: false })],
      ["desk-deny-all", role("desk-deny-all", { disallowedTools: ["*"] })],
      ["desk-parent-off", role("desk-parent-off", { computerUse: false })],
      ["reader-worker", role("reader-worker", { builtinToolNames: ["read"] })],
      ["empty-worker", role("empty-worker", { builtinToolNames: [] })],
    ]));

    const denied = await start("desk-deny-all");
    expect(denied.options.desktopToolsFor!(desktopInput(denied.id, "desk-deny-all"))).toBeUndefined();

    const reader = await start("reader-worker");
    expect(reader.options.desktopToolsFor!(desktopInput(reader.id, "reader-worker", { isReadOnly: true }))).toBeUndefined();

    const empty = await start("empty-worker");
    expect(empty.options.desktopToolsFor!(desktopInput(empty.id, "empty-worker", { toolNames: [] }))).toBeUndefined();

    const scoped = await start("desk-worker");
    expect(scoped.options.desktopToolsFor!(desktopInput(scoped.id, "desk-worker", { scopedFiles: true }))).toBeUndefined();

    const fixed = await start("desk-worker");
    expect(fixed.options.desktopToolsFor!(desktopInput(fixed.id, "desk-worker", { toolsSpecified: true, toolNames: ["read", "write"] }))).toBeUndefined();

    const explicitDesktop = await start("desk-worker");
    expect(explicitDesktop.options.desktopToolsFor!(desktopInput(explicitDesktop.id, "desk-worker", { toolsSpecified: true, toolNames: ["read", "computer"] }))?.map((e) => e.name)).toEqual(["computer"]);

    const explicitDeny = await start("desk-worker");
    expect(explicitDeny.options.desktopToolsFor!(desktopInput(explicitDeny.id, "desk-worker", { agentConfig: { ...getAgentConfig("desk-worker")!, disallowedTools: ["computer"] } }))?.map((e) => e.name)).toEqual(["computer_status"]);
  });

  it.each([
    { extra: [] },
    { extra: ["computer", "computer_status"] },
  ])("revokes existing and pending desktop access when the same builtins become explicit (stale: $extra)", async ({ extra }) => {
    const active = await start("desk-worker");
    const stale = { toolNames: ["read", "write", "bash", ...extra] };
    active.options.desktopToolsFor!(desktopInput(active.id, "desk-worker", stale));
    const binding = controller.bindings.at(-1)!;
    expect(binding.checkEligible().ok).toBe(true);
    const pending = await start("desk-worker");
    const captured = desktopInput(pending.id, "desk-worker", stale);
    registerAgents(new Map([["desk-worker", role("desk-worker", { toolsSpecified: true })]]));
    expect(binding.checkEligible().ok).toBe(false);
    expect(pending.options.desktopToolsFor!(captured)).toBeUndefined();
  });

  it("revokes live and pending desktop access when fresh denials leave only read tools", async () => {
    const active = await start("desk-worker");
    active.options.desktopToolsFor!(desktopInput(active.id, "desk-worker"));
    const binding = controller.bindings.at(-1)!;
    const pending = await start("desk-worker");
    const captured = desktopInput(pending.id, "desk-worker");
    registerAgents(new Map([["desk-worker", role("desk-worker", { disallowedTools: ["write"] })]]));
    expect(binding.checkEligible().ok).toBe(true);
    registerAgents(new Map([["desk-worker", role("desk-worker", { disallowedTools: ["write", "bash"] })]]));
    expect(binding.checkEligible().ok).toBe(false);
    expect(pending.options.desktopToolsFor!(captured)).toBeUndefined();
  });

  it.each([true, false])("uses root trust (%s), not Worker trust, for nested project roles", async trusted => {
    registerAgents(new Map([
      ["desk-worker", role("desk-worker")],
      ["project-worker", role("project-worker", { source: "project" })],
    ]));
    const root = await start("desk-worker", mainContext({ trusted }).ctx);
    const worker = mainContext({ sessionId: "worker", trusted: !trusted });
    worker.ctx.cwd = "/tmp/worktree";
    const nested = () => activeAgentStorage.run(root.id, () => spawn("project-worker", worker.ctx));
    if (!trusted) expect(nested).toThrow(/role "project-worker" not found/);
    else expect(manager.getRecord(nested())?.roleSnapshot?.source).toBe("project");
  });

  it("respects the global computer-use switch for worker tools and eligibility", async () => {
    const { id, options, record } = await start("desk-worker");
    const tools = options.desktopToolsFor!(desktopInput(id, "desk-worker"));
    expect(tools?.map((entry) => entry.name)).toEqual(["computer", "computer_status"]);
    const binding = controller.bindings.at(-1)!;
    expect(binding.checkEligible().ok).toBe(true);

    setComputerUseEnabled(false);
    const denied = binding.checkEligible();
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.reason).toMatch(/disabled in settings/i);
    expect(options.desktopToolsFor!(desktopInput(id, "desk-worker"))?.map((entry) => entry.name)).toEqual(["computer_status"]);
    expect(record.id).toBe(id);
  });

  it("uses the root permission owner for third-level desktop scope and consent", async () => {
    const root = await start("desk-worker");
    const intermediate = mainContext({ sessionId: "intermediate", trusted: false });
    intermediate.ctx.cwd = "/tmp/intermediate";
    const parent = await activeAgentStorage.run(root.id, () => start("desk-worker", intermediate.ctx));
    const child = await activeAgentStorage.run(parent.id, () => start("desk-worker", mainContext({ sessionId: "child" }).ctx));
    child.options.desktopToolsFor!(desktopInput(child.id, "desk-worker"));
    const binding = controller.bindings.at(-1)!;
    expect(binding.mainSessionId).toBe("main-session");
    expect(binding.root).toBe(main.ctx.cwd);
    expect(await binding.confirm({ kind: "path", permission: "driver", title: "check", detail: "", timeoutMs: 5000 })).toBe(true);
    expect(main.confirmCalls).toHaveLength(1);
    expect(intermediate.confirmCalls).toHaveLength(0);
  });

  it("blocks nested workers when the parent role explicitly disables desktop tools", async () => {
    const parent = await start("desk-parent-off");
    vi.mocked(runAgent).mockClear();
    const before = runner.captured.length;
    const childId = activeAgentStorage.run(parent.id, () =>
      manager.spawn({} as any, main.ctx, "desk-worker", "nested", { description: "nested" }),
    );
    await vi.waitFor(() => expect(runner.captured.length).toBeGreaterThan(before));
    const childOptions = runner.captured[runner.captured.length - 1];
    expect(childId).toBeTruthy();
    expect(childOptions.desktopToolsFor!(desktopInput(childId, "desk-worker"))).toBeUndefined();
  });

  it("isolates driver sessions per worker and releases only the stopped worker", async () => {
    const first = await start("desk-worker");
    const second = await start("desk-worker");
    const firstTools = first.options.desktopToolsFor!(desktopInput(first.id, "desk-worker"))!;
    const secondTools = second.options.desktopToolsFor!(desktopInput(second.id, "desk-worker"))!;
    const firstBinding = controller.bindings.find((b) => b.driverSessionId.includes(first.id))!;
    const secondBinding = controller.bindings.find((b) => b.driverSessionId.includes(second.id))!;
    expect(firstTools).toHaveLength(2); expect(secondTools).toHaveLength(2);
    expect(firstBinding.driverSessionId).not.toBe(secondBinding.driverSessionId);
    expect(firstBinding.checkEligible().ok).toBe(true);
    expect(secondBinding.checkEligible().ok).toBe(true);

    // Normal tool call runs through the worker binding.
    const result = await firstTools.find((entry) => entry.name === "computer")!.tool.execute("id", { action: "list_windows" }, undefined, undefined, {});
    expect(JSON.parse(result.content[0].text)).toMatchObject({ ok: true, session: firstBinding.driverSessionId });

    expect(manager.abort(first.id)).toBe(true);
    expect(controller.released).toEqual([firstBinding.driverSessionId]);
    expect(firstBinding.checkEligible().ok).toBe(false);
    expect(secondBinding.checkEligible().ok).toBe(true);
    first.record.promise.catch(() => {});
    manager.dispose();
    expect(controller.released).toContain(secondBinding.driverSessionId);
    const unique = new Set(controller.released);
    expect(unique.size).toBe(controller.released.length);
  });

  it("blocks stale worker handles after role shutdown, mode or session changes while untrusted/no-UI sessions stay eligible", async () => {
    const { id, options } = await start("desk-worker");
    expect(options.desktopToolsFor!(desktopInput(id, "desk-worker"))).toHaveLength(2);
    const binding = controller.bindings.at(-1)!;
    expect(binding.checkEligible().ok).toBe(true);

    registerAgents(new Map([
      ["desk-worker", role("desk-worker", { computerUse: false })],
    ]));
    expect(binding.checkEligible().ok).toBe(false);

    registerAgents(new Map([["desk-worker", role("desk-worker")]]));
    expect(binding.checkEligible().ok).toBe(true);
    getMode = () => "plan";
    expect(binding.checkEligible().ok).toBe(false);
    getMode = () => "corrupt";
    expect(binding.checkEligible().ok).toBe(false);
    getMode = () => "normal";
    expect(binding.checkEligible().ok).toBe(true);
    main.ctx.isProjectTrusted = () => false;
    expect(binding.checkEligible().ok).toBe(true);
    main.ctx.isProjectTrusted = () => true;
    main.ctx.hasUI = false;
    expect(binding.checkEligible().ok).toBe(true);
    main.ctx.hasUI = true;
    main.setSessionId("other-session");
    expect(binding.checkEligible().ok).toBe(false);
    main.setSessionId("main-session");
    expect(binding.checkEligible().ok).toBe(true);
    manager.abort(id);
    expect(binding.checkEligible().ok).toBe(false);
  });

  it("never probes a nonstandard Worker driver after a canceled switch leaves the controller on standard fallback", async () => {
    const sid = main.ctx.sessionManager.getSessionId();
    const owners = new Set([sid]);
    const handlers = new Map<string, Function>();
    const getPermission = vi.fn((id: string) => ({ mode: owners.has(id) ? "yolo" : "standard", legacy: false }));
    const probe = vi.fn(async () => { throw new Error("unexpected driver probe"); });
    const desktop = registerDesktop({
      on: (event: string, handler: Function) => handlers.set(event, handler), registerTool: vi.fn(),
    } as any, { getPermission, probe, resolveInput: { env: { OPENCODE_CUA_DRIVER_CMD: process.execPath }, cwd: dir } });
    manager.setDesktopController(desktop, { getSessionMode: getMode });
    setSessionPermissionOverride(sid, "yolo");
    try {
      const { id, options } = await start("desk-worker");
      const tools = options.desktopToolsFor!(desktopInput(id, "desk-worker"));
      // The extension removes its owner before the switch is canceled; no new session_start follows.
      owners.delete(sid);
      await handlers.get("session_before_switch")!({}, main.ctx);
      const result = await tools!.find(t => t.name === "computer")!.tool.execute("id", { action: "list_windows" });
      expect(getPermission).toHaveBeenCalledWith(sid, main.ctx.cwd);
      expect(probe).not.toHaveBeenCalled();
      expect(result.content[0].text).toContain("not confirmed; not probed");
      expect(main.confirmCalls).toHaveLength(0);
    } finally {
      clearSessionPermissionState(sid);
      await desktop.shutdown();
    }
  });

  it("auto-approves only operation permissions under full YOLO", async () => {
    const sid = main.ctx.sessionManager.getSessionId();
    setSessionPermissionOverride(sid, "yolo");
    try {
      const { id, options } = await start("desk-worker");
      options.desktopToolsFor!(desktopInput(id, "desk-worker"));
      const request = { kind: "permission" as const, permission: "computer", title: "check", detail: "", timeoutMs: 5000 };
      const binding = controller.bindings.at(-1)!;
      expect(await binding.confirm(request)).toBe(true);
      expect(await binding.confirm({ ...request, kind: "path" })).toBe(false);
      expect(await binding.confirm({ ...request, permission: "desktop:driver-path" })).toBe(false);
      expect(main.confirmCalls).toHaveLength(0);
    } finally { clearSessionPermissionState(sid); }
  });

  it("routes driver path confirmations to the owning main UI, serializes concurrent prompts and matches answers", async () => {
    const first = await start("desk-worker");
    const second = await start("desk-worker");
    first.options.desktopToolsFor!(desktopInput(first.id, "desk-worker"));
    second.options.desktopToolsFor!(desktopInput(second.id, "desk-worker"));
    const firstBinding = controller.bindings.find((b) => b.driverSessionId.includes(first.id))!;
    const secondBinding = controller.bindings.find((b) => b.driverSessionId.includes(second.id))!;

    const resolvers: Array<(value: boolean) => void> = [];
    main.setConfirm((title) => new Promise<boolean>((resolve) => { resolvers.push(resolve); }));
    const request = (binding: DesktopBinding, title: string): DesktopConfirmRequest => ({
      kind: "path", permission: "driver", title, detail: `detail for ${title}`, timeoutMs: 5000,
    });
    const p1 = firstBinding.confirm(request(firstBinding, "worker one"));
    await vi.waitFor(() => expect(main.confirmCalls).toHaveLength(1));
    const p2 = secondBinding.confirm(request(secondBinding, "worker two"));
    await new Promise((r) => setTimeout(r, 10));
    expect(main.confirmCalls).toHaveLength(1);
    expect(main.confirmCalls[0]!.title).toBe("worker one");
    expect(main.confirmCalls[0]!.detail).toBe("detail for worker one");
    expect(main.confirmCalls[0]!.options.timeout).toBeGreaterThan(0);
    expect(main.confirmCalls[0]!.options.signal).toBeInstanceOf(AbortSignal);

    resolvers[0]!(false);
    expect(await p1).toBe(false);
    await vi.waitFor(() => expect(main.confirmCalls).toHaveLength(2));
    expect(main.confirmCalls[1]!.title).toBe("worker two");
    resolvers[1]!(true);
    expect(await p2).toBe(true);
  });

  it("creates bindings in untrusted or no-UI sessions but refuses path confirmation without UI and expires or cancels", async () => {
    const noUi = mainContext({ hasUI: false });
    const noUiResult = await start("desk-worker", noUi.ctx as any);
    expect(noUiResult.options.desktopToolsFor!(desktopInput(noUiResult.id, "desk-worker"))).toHaveLength(2);
    const noUiBinding = controller.bindings.find((b) => b.driverSessionId.includes(noUiResult.id))!;
    expect(noUiBinding.checkEligible().ok).toBe(true);
    expect(await noUiBinding.confirm({ kind: "path", permission: "driver", title: "path", detail: "", timeoutMs: 25 })).toBe(false);

    const { id, options } = await start("desk-worker");
    options.desktopToolsFor!(desktopInput(id, "desk-worker"));
    const binding = controller.bindings.at(-1)!;
    main.setConfirm(() => new Promise(() => {}));
    const expired = await binding.confirm({
      kind: "path", permission: "driver", title: "expire", detail: "", timeoutMs: 25,
    });
    expect(expired).toBe(false);

    const ac = new AbortController();
    const pending = binding.confirm({
      kind: "path", permission: "driver", title: "cancel", detail: "", timeoutMs: 5000, signal: ac.signal,
    });
    ac.abort();
    expect(await pending).toBe(false);

    const untrusted = mainContext({ trusted: false });
    const untrustedWorker = await start("desk-worker", untrusted.ctx as any);
    expect(untrustedWorker.options.desktopToolsFor!(desktopInput(untrustedWorker.id, "desk-worker"))).toHaveLength(2);
    const untrustedBinding = controller.bindings.find((b) => b.driverSessionId.includes(untrustedWorker.id))!;
    expect(untrustedBinding.checkEligible().ok).toBe(true);
  });

  it("cancels a stopped worker prompt, releases the confirmation queue for siblings and rejects late answers", async () => {
    const first = await start("desk-worker");
    const second = await start("desk-worker");
    first.options.desktopToolsFor!(desktopInput(first.id, "desk-worker"));
    second.options.desktopToolsFor!(desktopInput(second.id, "desk-worker"));
    const firstBinding = controller.bindings.find((b) => b.driverSessionId.includes(first.id))!;
    const secondBinding = controller.bindings.find((b) => b.driverSessionId.includes(second.id))!;

    const resolvers: Array<(value: boolean) => void> = [];
    let secondSignalAborted = false;
    main.setConfirm((title, _detail, options) => new Promise<boolean>((resolve) => {
      if (title === "second") options.signal?.addEventListener("abort", () => { secondSignalAborted = true; });
      resolvers.push(resolve);
    }));
    const p1 = firstBinding.confirm({ kind: "path", permission: "driver", title: "first", detail: "", timeoutMs: 5000 });
    await vi.waitFor(() => expect(main.confirmCalls).toHaveLength(1));
    const p2 = secondBinding.confirm({ kind: "path", permission: "driver", title: "second", detail: "", timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 10));
    expect(main.confirmCalls).toHaveLength(1);

    manager.abort(first.id);
    expect(await p1).toBe(false);
    await vi.waitFor(() => expect(main.confirmCalls).toHaveLength(2));
    expect(main.confirmCalls[1]!.title).toBe("second");

    // Late answer for the stopped worker cannot become approval or dispatch.
    resolvers[0]!(true);
    await new Promise((r) => setTimeout(r, 5));
    expect(firstBinding.checkEligible().ok).toBe(false);
    expect(await firstBinding.confirm({ kind: "path", permission: "driver", title: "late", detail: "", timeoutMs: 100 })).toBe(false);

    manager.abortAll();
    expect(await p2).toBe(false);
    expect(secondSignalAborted || main.confirmCalls[1]!.options.signal.aborted).toBe(true);
  });

  it("rejects confirmations after the owning session or truth changes while waiting", async () => {
    const { id, options } = await start("desk-worker");
    options.desktopToolsFor!(desktopInput(id, "desk-worker"));
    const binding = controller.bindings.at(-1)!;
    let release!: (value: boolean) => void;
    main.setConfirm(() => new Promise<boolean>((resolve) => { release = resolve; }));
    const pending = binding.confirm({ kind: "permission", permission: "computer", title: "check", detail: "", timeoutMs: 5000 });
    await vi.waitFor(() => expect(main.confirmCalls).toHaveLength(1));
    main.setSessionId("changed-during-prompt");
    release(true);
    expect(await pending).toBe(false);
  });
});
