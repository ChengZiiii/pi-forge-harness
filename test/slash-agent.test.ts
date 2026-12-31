import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadAgentSourceCopies, loadAgentSourceCopiesSync } from "../src/custom-agents.js";
import { buildRoleTargetSnapshot, formatRoleTargetPreview, roleTargetsForCompletion } from "../src/role-targets.js";
import { createAgentCommand, registerAgentCommand, type AgentCommandDeps } from "../src/commands/agent.js";
import { clearSessionPermissionState, setSessionPermissionOverride } from "../src/forge/permission-mode.js";
import { saveGlobalPermissionMode } from "../src/forge/permission-settings.js";
import { canonicalClaimPath } from "../src/forge/ledger.js";
import { AgentManager } from "../src/agent-manager.js";
import { BUILTIN_TOOL_NAMES, registerAgents } from "../src/agent-types.js";
import { resolveRole } from "../src/forge/role-resolution.js";

const roots: string[] = [];
let permissionDir = "";
let originalAgentDirEnv: string | undefined;
beforeEach(() => {
  permissionDir = mkdtempSync(path.join(tmpdir(), "forge-slash-perm-"));
  roots.push(permissionDir);
  originalAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = permissionDir;
});
afterEach(() => {
  clearSessionPermissionState("s-slash-yolo");
  clearSessionPermissionState("s-slash-inherited-epoch");
  clearSessionPermissionState("s-slash-roundtrip");
  if (originalAgentDirEnv == null) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalAgentDirEnv;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function roleFile(dir: string, name: string, fields: Record<string, string> = {}, body = "Secret prompt body marker-ROLE-BODY"): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  const front = ["---", `name: ${name}`, `description: ${fields.description ?? `Description for ${name}`}`, ...Object.entries(fields).filter(([k]) => k !== "description").map(([k, v]) => `${k}: ${v}`), "---", "", body, ""].join("\n");
  writeFileSync(file, front, "utf8");
  return file;
}

function setupRoles() {
  const root = mkdtempSync(path.join(tmpdir(), "forge-slash-agent-"));
  roots.push(root);
  const project = path.join(root, "project");
  const agentDir = path.join(root, "agent");
  const globalAgents = path.join(agentDir, "agents");
  const projectAgents = path.join(project, ".pi", "agents");
  mkdirSync(projectAgents, { recursive: true });
  mkdirSync(globalAgents, { recursive: true });
  // Same name in all three sources; project wins.
  roleFile(projectAgents, "shared", { description: "Project shared role", model: "provider/shared" });
  roleFile(globalAgents, "shared", { description: "Global shared role" });
  roleFile(projectAgents, "only-project", { description: "Project only role" });
  roleFile(globalAgents, "only-global", { description: "Global only role", model: "provider/good" });
  roleFile(globalAgents, "alpha-disabled", { enabled: "false" });
  roleFile(projectAgents, "explicit-disabled", { enabled: "false" });
  roleFile(globalAgents, "explicit-disabled", { enabled: "true" });
  // Invalid project override shadows builtin Explore (wildcard on built-in is rejected).
  roleFile(projectAgents, "Explore", { tools: '"*"' });
  const longName = "long-中文-role-name-" + "x".repeat(70);
  roleFile(projectAgents, longName, { description: "Long role description" });
  roleFile(globalAgents, "bad-model", { model: "provider/missing" });
  roleFile(globalAgents, "with-denied", { tools: "read, write", disallowed_tools: "write", extensions: "false", skills: "true", max_turns: "7" });
  const files = [...[projectAgents, globalAgents].flatMap(dir => [dir])];
  return { root, project, agentDir, globalAgents, projectAgents, longName, files };
}

function dirDigest(dirs: string[]): string {
  const hash = createHash("sha256");
  const walk = (dir: string) => {
    // deterministic order for the fixture's small flat directory set
    for (const file of ["shared.md", "only-project.md", "only-global.md", "alpha-disabled.md", "explicit-disabled.md", "Explore.md", "bad-model.md", "with-denied.md"]) {
      const p = path.join(dir, file);
      try { hash.update(file); hash.update(readFileSync(p)); } catch { /* absent */ }
    }
  };
  for (const dir of dirs) walk(dir);
  return hash.digest("hex");
}

const MODEL_CATALOG = [
  { provider: "host", id: "host-model", name: "Host Model", reasoning: true },
  { provider: "provider", id: "good", name: "Good Model", reasoning: true },
  { provider: "provider", id: "shared", name: "Shared Model", reasoning: true },
];

function makeCtx(options: { cwd: string; sessionId?: string; trusted?: boolean; hasUI?: boolean; ui?: any } = { cwd: "" }) {
  let sessionId = options.sessionId ?? "session-1";
  let trusted = options.trusted ?? true;
  const ui = options.ui ?? {};
  const ctx: any = {
    cwd: options.cwd,
    hasUI: options.hasUI ?? true,
    mode: "tui",
    ui: {
      select: vi.fn(async () => undefined),
      input: vi.fn(async () => undefined),
      confirm: vi.fn(async () => false),
      notify: vi.fn(),
      ...ui,
    },
    sessionManager: { getSessionId: () => sessionId },
    isProjectTrusted: () => trusted,
    model: { provider: "host", id: "host-model", name: "Host Model", reasoning: true },
    modelRegistry: {
      getAvailable: () => MODEL_CATALOG,
      getAll: () => MODEL_CATALOG,
      find: (provider: string, id: string) => MODEL_CATALOG.find(m => m.provider === provider && m.id === id),
    },
    isIdle: () => true,
    signal: undefined,
  };
  return { ctx, setSessionId: (id: string) => { sessionId = id; }, setTrusted: (v: boolean) => { trusted = v; }, ui: ctx.ui };
}

function makeDeps(fixture: ReturnType<typeof setupRoles>, overrides: Partial<AgentCommandDeps> = {}) {
  const spawns: any[] = [];
  const pi: any = { registerCommand: vi.fn(), events: { emit: vi.fn() }, sendMessage: vi.fn(), on: vi.fn() };
  const manager: any = {
    spawn: vi.fn((_pi: any, _ctx: any, type: string, prompt: string, opts: any) => {
      spawns.push({ type, prompt, opts });
      return "agent-id-1";
    }),
    getRecord: vi.fn(() => ({ id: "agent-id-1", status: "running", toolUses: 0, lifetimeUsage: {} })),
    getMaxConcurrent: () => 4,
  };
  const batchOrchestrator: any = { addToBatch: vi.fn(), flush: vi.fn(async () => undefined) };
  const liveWidgets: any = { ensureTimer: vi.fn(), debouncedUpdate: vi.fn() };
  const deps: AgentCommandDeps = {
    pi,
    manager,
    liveWidgets,
    agentActivity: new Map(),
    batchOrchestrator,
    loadCopies: (cwd, opts) => loadAgentSourceCopies(cwd, { ...opts, agentDir: fixture.agentDir }),
    loadCopiesSync: (cwd, opts) => loadAgentSourceCopiesSync(cwd, { ...opts, agentDir: fixture.agentDir }),
    resolveModelFn: vi.fn((input: string) => input === "provider/missing" ? "Model not found: provider/missing" : ({ provider: input?.split("/")[0] ?? "host", id: input?.split("/")[1] ?? "host-model", name: input }) as any),
    getSessionMode: vi.fn(() => "normal"),
    newSubmissionKey: (() => { let n = 0; return () => `submission-${++n}`; })(),
    getDefaultMaxTurnsFn: () => 30,
    ...overrides,
  };
  return { deps, pi, manager, spawns, batchOrchestrator, liveWidgets };
}

describe("Batch B role target projection (/agent)", () => {
  it("builds a minimal read-only projection with project/global/builtin copies, statuses, reasons, and no paths or bodies in completion values", async () => {
    const f = setupRoles();
    const before = dirDigest([f.projectAgents, f.globalAgents]);
    const copies = await loadAgentSourceCopies(f.project, { projectTrusted: true, agentDir: f.agentDir });
    const snapshot = buildRoleTargetSnapshot(copies, "nonce-1");
    const by = (source: string, name: string) => snapshot.targets.find(t => t.source === source && t.name === name);

    expect(by("project", "shared")?.status).toBe("effective");
    expect(by("project", "shared")?.selectable).toBe(true);
    expect(by("global", "shared")?.status).toBe("shadowed");
    expect(by("global", "shared")?.selectable).toBe(false);
    expect(by("global", "shared")?.reason).toContain("Project");
    expect(by("global", "alpha-disabled")?.status).toBe("disabled");
    expect(by("project", "explicit-disabled")?.status).toBe("disabled");
    // A disabled higher-precedence copy must not silently swap to the enabled global copy.
    expect(by("global", "explicit-disabled")?.status).toBe("shadowed");
    expect(by("project", "Explore")?.status).toBe("invalid");
    expect(by("project", "Explore")?.reason).toBeTruthy();
    expect(by("builtin", "Explore")?.status).toBe("shadowed");
    expect(by("builtin", "Explore")?.selectable).toBe(false);
    expect(by("project", "only-project")?.status).toBe("effective");
    expect(by("global", "only-global")?.status).toBe("effective");
    expect(by("project", f.longName)?.status).toBe("effective");

    const completion = roleTargetsForCompletion(snapshot, "");
    expect(completion.map(item => item.value)).not.toContain(by("global", "shared")!.id);
    expect(completion.map(item => item.value)).toContain(by("project", "shared")!.id);
    expect(completion.map(item => item.label)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^Project · shared/),
      expect.stringMatching(/^Global · only-global/),
      expect.stringMatching(/^Built-in · general-purpose/),
    ]));
    // Project rows sort before Global, and Global before Built-in.
    const order = completion.map(item => item.label.split(" ")[0]);
    const firstGlobal = order.indexOf("Global");
    const lastProject = order.lastIndexOf("Project");
    const firstBuiltin = order.indexOf("Built-in");
    expect(lastProject).toBeLessThan(firstGlobal);
    expect(firstGlobal).toBeLessThan(firstBuiltin);
    expect(completion.find(item => item.label.startsWith("Global · only-global"))?.description).toContain("provider/good");
    const serialized = JSON.stringify(completion);
    expect(serialized).not.toContain(f.project);
    expect(serialized).not.toContain(f.agentDir);
    expect(serialized).not.toContain("marker-ROLE-BODY");
    // Prefix filtering is exact prefix, not fuzzy.
    expect(roleTargetsForCompletion(snapshot, "sha").map(i => i.label)).toEqual([expect.stringMatching(/^Project · shared/)]);
    expect(roleTargetsForCompletion(snapshot, "ha").length).toBe(0);
    expect(dirDigest([f.projectAgents, f.globalAgents])).toBe(before);
  });

  it("does not enumerate or leak project roles when the project is untrusted", async () => {
    const f = setupRoles();
    const copies = await loadAgentSourceCopies(f.project, { projectTrusted: false, agentDir: f.agentDir });
    expect(copies.project).toHaveLength(0);
    const snapshot = buildRoleTargetSnapshot(copies, "nonce-untrusted");
    expect(snapshot.targets.some(t => t.source === "project")).toBe(false);
    expect(snapshot.targets.some(t => t.name === "only-project")).toBe(false);
    expect(snapshot.targets.find(t => t.source === "global" && t.name === "shared")?.status).toBe("effective");
    expect(snapshot.targets.find(t => t.source === "builtin" && t.name === "Explore")?.status).toBe("effective");
  });

  it("formats a complete preview with role, source, model, effective tools, limits, task, background mode and session", async () => {
    const f = setupRoles();
    const copies = await loadAgentSourceCopies(f.project, { projectTrusted: true, agentDir: f.agentDir });
    const snapshot = buildRoleTargetSnapshot(copies, "nonce-preview");
    const target = snapshot.targets.find(t => t.source === "global" && t.name === "with-denied")!;
    expect(target.status).toBe("effective");
    const preview = formatRoleTargetPreview(target, { task: "fix the bug", sessionId: "session-9", cwd: f.project, agentDir: f.agentDir, hostModel: "host/host-model" });
    expect(preview).toContain("Role: with-denied");
    expect(preview).toContain("Source: Global");
    expect(preview).toContain("Tools");
    expect(preview).toContain("Denied tools: write");
    expect(preview).toContain("External extensions: saved none (disabled); preflight effective none (re-verified at dispatch) · Forge core management remains active");
    expect(preview).toContain("External extension restriction: External extensions are disabled for this role.");
    expect(preview).toContain("Max turns: 7");
    expect(preview).toContain("Task: fix the bug");
    expect(preview).toContain("Mode: background single agent (no Crew or Swarm)");
    expect(preview).toContain("Session: session-9");
    expect(preview).not.toContain("marker-ROLE-BODY");
  });
});

describe("Batch B /agent command completion, selection, confirmation and single dispatch", () => {
  it("registers exactly one native /agent command and never per-role top-level commands", () => {
    const f = setupRoles();
    const { deps, pi } = makeDeps(f);
    registerAgentCommand(pi, deps);
    expect(pi.registerCommand).toHaveBeenCalledTimes(1);
    expect(pi.registerCommand.mock.calls.map((call: any[]) => call[0])).toEqual(["agent"]);
    const [name, options] = pi.registerCommand.mock.calls[0];
    expect(name).toBe("agent");
    expect(typeof options.handler).toBe("function");
    expect(typeof options.getArgumentCompletions).toBe("function");
    expect(options.description).toMatch(/agent/i);
  });

  it("keeps completions on cancelled transitions and rebinds after tree navigation", async () => {
    const f = setupRoles();
    const { deps, pi } = makeDeps(f);
    const controller = registerAgentCommand(pi, deps);
    const handlers = new Map(pi.on.mock.calls.map((call: any[]) => [call[0], call[1]]));
    const a = makeCtx({ cwd: f.project, sessionId: "session-A" });
    const b = makeCtx({ cwd: f.project, sessionId: "session-B" });
    (handlers.get("session_start") as Function)({}, a.ctx);
    const before = await controller.getArgumentCompletions("shared");
    expect(before.length).toBeGreaterThan(0);
    expect(handlers.has("session_before_switch")).toBe(false);
    expect(handlers.has("session_before_fork")).toBe(false);
    expect(await controller.getArgumentCompletions("shared")).toEqual(before);
    (handlers.get("session_tree") as Function)({}, b.ctx);
    const after = await controller.getArgumentCompletions("shared");
    expect(after.length).toBeGreaterThan(0);
    expect(after[0].value).not.toBe(before[0].value);
  });

  it("completion is bound to the current session, refreshes additions/deletions, and drops stale async results", async () => {
    const f = setupRoles();
    let releaseFirst: (() => void) | undefined;
    let calls = 0;
    const baseLoad = (cwd: string, opts: any) => loadAgentSourceCopies(cwd, { ...opts, agentDir: f.agentDir });
    const { deps } = makeDeps(f, {
      loadCopies: async (cwd, opts) => {
        calls++;
        if (calls === 1) await new Promise<void>(resolve => { releaseFirst = resolve; });
        return baseLoad(cwd, opts);
      },
    });
    const controller = createAgentCommand(deps);
    const a = makeCtx({ cwd: f.project, sessionId: "session-A" });
    controller.bindSession(a.ctx);
    // Empty when no session is bound (cannot prove scope).
    expect(await createAgentCommand(deps).getArgumentCompletions("")).toEqual([]);

    // Stale async result: bind a different session before load resolves.
    const pending = controller.getArgumentCompletions("shared");
    const b = makeCtx({ cwd: f.project, sessionId: "session-B" });
    controller.bindSession(b.ctx);
    releaseFirst?.();
    expect(await pending).toEqual([]);

    // Fresh load after rebind reflects new session; add a role and see it appear.
    let items = await controller.getArgumentCompletions("shared");
    expect(items.map(i => i.value).join(" ")).toMatch(/project:shared@/);
    roleFile(f.projectAgents, "added-later");
    items = await controller.getArgumentCompletions("added");
    expect(items.map(i => i.value).join(" ")).toMatch(/project:added-later@/);
    rmSync(path.join(f.projectAgents, "added-later.md"));
    items = await controller.getArgumentCompletions("added");
    expect(items).toEqual([]);
    // Invalidate on session switch/shutdown clears binding.
    controller.invalidate("switch");
    expect(await controller.getArgumentCompletions("")).toEqual([]);
  });

  it("selector lists all copies with enabled/disabled/effective/shadowed reasons and refuses non-selectable rows without dispatch", async () => {
    const f = setupRoles();
    const { deps, spawns, pi } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const selected: any = {};
    const c = makeCtx({ cwd: f.project, sessionId: "s-select" });
    c.ui.select.mockImplementation(async (_title: string, options: string[]) => {
      selected.options = options;
      return options.find(o => o.includes("alpha-disabled")) ?? options[0];
    });
    controller.bindSession(c.ctx);
    await controller.handler("", c.ctx);
    expect(selected.options.join("\n")).toContain("[Project] shared — effective");
    expect(selected.options.join("\n")).toContain("[Global] shared — shadowed");
    expect(selected.options.join("\n")).toContain("[Global] alpha-disabled — disabled");
    expect(selected.options.join("\n")).toContain("[Project] Explore — invalid");
    expect(selected.options.join("\n")).toContain("[Built-in] Explore — shadowed");
    expect(c.ui.input).not.toHaveBeenCalled();
    expect(spawns).toHaveLength(0);
    expect(c.ui.notify).toHaveBeenCalledWith(expect.stringContaining("disabled"), expect.anything());
    expect(pi.sendMessage).not.toHaveBeenCalled();
  });

  it("cancels at selector, blank task, and confirm; forged/stale/bare/manual values never dispatch", async () => {
    const f = setupRoles();
    const before = dirDigest([f.projectAgents, f.globalAgents]);
    const { deps, spawns, pi } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-cancel" });
    controller.bindSession(c.ctx);

    // Selector cancel.
    c.ui.select.mockResolvedValueOnce(undefined);
    await controller.handler("", c.ctx);
    expect(spawns).toHaveLength(0);

    // Bare role name (manual, ambiguous across sources) is not dispatched.
    await controller.handler("shared", c.ctx);
    expect(spawns).toHaveLength(0);
    expect(c.ui.notify).toHaveBeenCalledWith(expect.stringMatching(/completion|selector/i), expect.anything());

    // Forged value.
    await controller.handler("project:shared@deadbeef", c.ctx);
    expect(spawns).toHaveLength(0);

    // Valid completion value, blank task.
    const items = await controller.getArgumentCompletions("only-project");
    expect(items).toHaveLength(1);
    c.ui.input.mockResolvedValueOnce("   ");
    await controller.handler(items[0].value, c.ctx);
    expect(spawns).toHaveLength(0);
    expect(c.ui.select).not.toHaveBeenCalledWith(expect.stringMatching(/Dispatch/), expect.anything());

    // Valid value + task, confirm cancel (default first option is Cancel).
    c.ui.input.mockResolvedValueOnce("do the thing");
    let confirmOptions: string[] = [];
    c.ui.select.mockImplementationOnce(async (_title: string, options: string[]) => {
      confirmOptions = options;
      return options[0];
    });
    await controller.handler(items[0].value, c.ctx);
    expect(confirmOptions[0]).toBe("Cancel");
    expect(spawns).toHaveLength(0);
    expect(pi.sendMessage).not.toHaveBeenCalled();
    expect(dirDigest([f.projectAgents, f.globalAgents])).toBe(before);
  });

  it("requires interactive UI, blocks plan mode, invalid models, and blocks when unavailable", async () => {
    const f = setupRoles();
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const items = await (async () => {
      const c = makeCtx({ cwd: f.project, sessionId: "s-block" });
      controller.bindSession(c.ctx);
      return controller.getArgumentCompletions("only-project");
    })();

    // No UI.
    const noUi = makeCtx({ cwd: f.project, sessionId: "s-block", hasUI: false });
    noUi.ctx.ui.select = undefined;
    await controller.handler(items[0].value, noUi.ctx);
    expect(spawns).toHaveLength(0);

    // Plan mode blocks before any dispatch.
    const planDeps = makeDeps(f, { getSessionMode: () => "plan" });
    const planController = createAgentCommand(planDeps.deps);
    const planCtx = makeCtx({ cwd: f.project, sessionId: "s-plan" });
    planController.bindSession(planCtx.ctx);
    const planItems = await planController.getArgumentCompletions("only-project");
    planCtx.ui.input.mockResolvedValue("task");
    await planController.handler(planItems[0].value, planCtx.ctx);
    expect(planDeps.spawns).toHaveLength(0);

    // Invalid/stale model blocks (bad-model is selectable at projection level, fails at preview/dispatch validation).
    const modelController = createAgentCommand(deps);
    const modelCtx = makeCtx({ cwd: f.project, sessionId: "s-model" });
    modelController.bindSession(modelCtx.ctx);
    const modelItems = await modelController.getArgumentCompletions("bad-model");
    expect(modelItems).toHaveLength(1);
    modelCtx.ui.input.mockResolvedValue("task");
    await modelController.handler(modelItems[0].value, modelCtx.ctx);
    expect(spawns).toHaveLength(0);
    const modelNotifications = modelCtx.ui.notify.mock.calls.map(call => String(call[0])).join("\n");
    expect(modelNotifications).toMatch(/unavailable|not available|missing/i);
  });

  it("dispatches exactly one ordinary background single agent with the confirmed role, task, model and no workflow fan-out", async () => {
    const f = setupRoles();
    const { deps, spawns, pi, batchOrchestrator, manager } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-dispatch" });
    controller.bindSession(c.ctx);
    const items = await controller.getArgumentCompletions("only-global");
    expect(items).toHaveLength(1);
    c.ui.input.mockResolvedValueOnce("run the global task");
    c.ui.select.mockImplementationOnce(async (_title: string, options: string[]) => options.find(o => o === "Confirm background dispatch"));
    await controller.handler(items[0].value, c.ctx);

    expect(spawns).toHaveLength(1);
    const spawn = spawns[0];
    expect(spawn.type).toBe("only-global");
    expect(spawn.prompt).toBe("run the global task");
    expect(spawn.opts).toMatchObject({ isBackground: true, origin: "agent" });
    expect(spawn.opts.model).toMatchObject({ id: "good" });
    expect(spawn.opts.description).toBeTruthy();
    expect(typeof spawn.opts.preStartCheck).toBe("function");
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    expect(batchOrchestrator.addToBatch).not.toHaveBeenCalled();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    // Explicit full preview shown before the confirm dialog.
    const notifications = c.ui.notify.mock.calls.map(call => String(call[0]));
    expect(notifications.join("\n")).toContain("Role: only-global");
    expect(notifications.join("\n")).toContain("Task: run the global task");
    expect(notifications.join("\n")).toContain("background single agent");
    expect(notifications.join("\n")).toContain("agent-id-1");
    expect(c.ui.select).toHaveBeenCalledWith(expect.stringMatching(/Dispatch/), expect.anything());
  });

  it("revalidates identity, trust, session, role content and mode after selection/confirm; drift never dispatches", async () => {
    const f = setupRoles();
    const cases: Array<{ label: string; when: "input" | "confirm"; mutate: (c: ReturnType<typeof makeCtx>, f: ReturnType<typeof setupRoles>) => void }> = [
      { label: "roster content change during input", when: "input", mutate: (_c, fixture) => roleFile(fixture.projectAgents, "only-project", { description: "Edited", model: "provider/shared" }, "Changed body") },
      { label: "trust loss during confirm", when: "confirm", mutate: (c) => c.setTrusted(false) },
      { label: "session switch during confirm", when: "confirm", mutate: (c) => c.setSessionId("session-other") },
    ];
    for (const item of cases) {
      const fixture = setupRoles();
      const { deps, spawns } = makeDeps(fixture);
      const controller = createAgentCommand(deps);
      const c = makeCtx({ cwd: fixture.project, sessionId: "s-drift" });
      controller.bindSession(c.ctx);
      const items = await controller.getArgumentCompletions("only-project");
      expect(items).toHaveLength(1);
      let confirmReturned = false;
      c.ui.input.mockImplementationOnce(async () => {
        if (item.when === "input") item.mutate(c, fixture);
        return "task after drift";
      });
      c.ui.select.mockImplementationOnce(async (_title: string, options: string[]) => {
        confirmReturned = true;
        if (item.when === "confirm") item.mutate(c, fixture);
        return options.find(o => o === "Confirm background dispatch");
      });
      await controller.handler(items[0].value, c.ctx);
      expect(confirmReturned).toBe(item.when === "confirm");
      expect(spawns).toHaveLength(0);
      expect(c.ui.notify.mock.calls.map(call => String(call[0])).join("\n")).toMatch(/changed|stale|trust|session/i);
    }
  });

  it("never dispatches twice for one confirmation, including a repeated handler invocation without a new confirmation", async () => {
    const f = setupRoles();
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-once" });
    controller.bindSession(c.ctx);
    const items = await controller.getArgumentCompletions("only-project");
    c.ui.input.mockResolvedValue("one task");
    c.ui.select.mockResolvedValueOnce("Confirm background dispatch");
    await controller.handler(items[0].value, c.ctx);
    expect(spawns).toHaveLength(1);
    // A second Enter hitting an empty command line is not a new request.
    c.ui.select.mockResolvedValueOnce(undefined);
    await controller.handler("", c.ctx);
    expect(spawns).toHaveLength(1);
    // Same value again needs a fresh explicit confirmation.
    c.ui.input.mockResolvedValue("another task");
    c.ui.select.mockResolvedValueOnce("Cancel");
    await controller.handler(items[0].value, c.ctx);
    expect(spawns).toHaveLength(1);
  });

  it("untrusted projects are not enumerated or leaked; long labels stay complete in selector and preview", async () => {
    const f = setupRoles();
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-untrusted", trusted: false });
    controller.bindSession(c.ctx);
    const items = await controller.getArgumentCompletions("");
    expect(items.map(i => i.label).join("\n")).not.toContain("only-project");
    expect(items.map(i => i.value).join(" ")).not.toContain("project:");
    expect(items.map(i => i.label).join("\n")).toContain("Global · shared");
    let options: string[] = [];
    c.ui.select.mockImplementationOnce(async (_title: string, rows: string[]) => {
      options = rows;
      return rows.find(r => r.includes(" only-global ")) ?? rows[0];
    });
    c.ui.input.mockResolvedValueOnce("untrusted task");
    c.ui.select.mockResolvedValueOnce("Cancel");
    await controller.handler("", c.ctx);
    expect(options.join("\n")).not.toContain("only-project");
    expect(options.join("\n")).not.toContain(f.project);
    expect(spawns).toHaveLength(0);

    const trusted = makeCtx({ cwd: f.project, sessionId: "s-long" });
    controller.bindSession(trusted.ctx);
    const longItems = await controller.getArgumentCompletions(f.longName.toLowerCase());
    expect(longItems.map(i => i.label)).toContain("Project · " + f.longName);
    let longOptions: string[] = [];
    trusted.ui.select.mockImplementationOnce(async (_title: string, rows: string[]) => {
      longOptions = rows;
      return rows.find(r => r.includes(f.longName)) ?? rows[0];
    });
    trusted.ui.input.mockResolvedValueOnce("long task");
    trusted.ui.select.mockResolvedValueOnce("Cancel");
    await controller.handler("", trusted.ctx);
    expect(longOptions.join("\n")).toContain(f.longName);
    expect(trusted.ui.notify.mock.calls.map(call => String(call[0])).join("\n")).toContain(f.longName);
  });

  it("preStartCheck revalidates role files, trust, session and mode at the start/dequeue boundary", async () => {
    const cases: Array<{ label: string; mutate: (c: ReturnType<typeof makeCtx>, fixture: ReturnType<typeof setupRoles>, setMode: (m: string) => void) => void; expect: RegExp }> = [
      { label: "file content change", mutate: (_c, fixture) => { roleFile(fixture.projectAgents, "only-project", { description: "Changed" }, "Changed body"); }, expect: /role (changed|snapshot)/i },
      { label: "trust loss", mutate: (c) => c.setTrusted(false), expect: /trust/i },
      { label: "session switch", mutate: (c) => c.setSessionId("session-queued-other"), expect: /session/i },
      { label: "plan mode", mutate: (_c, _fixture, setMode) => setMode("plan"), expect: /mode/i },
    ];
    for (const item of cases) {
      const fixture = setupRoles();
      let mode = "normal";
      const { deps, spawns } = makeDeps(fixture, { getSessionMode: () => mode as any });
      const controller = createAgentCommand(deps);
      const c = makeCtx({ cwd: fixture.project, sessionId: "s-precheck" });
      controller.bindSession(c.ctx);
      const items = await controller.getArgumentCompletions("only-project");
      expect(items).toHaveLength(1);
      c.ui.input.mockResolvedValueOnce("queued task");
      c.ui.select.mockResolvedValueOnce("Confirm background dispatch");
      await controller.handler(items[0].value, c.ctx);
      expect(spawns).toHaveLength(1);
      const guard = spawns[0].opts.preStartCheck as () => string | void;
      expect(guard()).toBeUndefined();
      item.mutate(c, fixture, (m) => { mode = m; });
      expect(String(guard())).toMatch(item.expect);
    }
  });
});

describe("slash /agent permission-mode approval selection", () => {
  const writePermission = (value: unknown) =>
    writeFileSync(path.join(permissionDir, "forgeharness.json"), JSON.stringify(value));

  it.each(["unchanged", "prompt", "tools", "source", "tools omitted"])("binds manager admission to the selection across a registry reload (%s)", async (change) => {
    writePermission({ permission: { version: 2, global: "yolo" } });
    const f = setupRoles();
    const loadGlobal = () => loadAgentSourceCopiesSync(f.project, { projectTrusted: true, agentDir: f.agentDir })
      .global.find(copy => copy.name === "only-global")!.config;
    const inherited = loadGlobal();
    roleFile(f.globalAgents, inherited.name, { description: "Global only role", model: "provider/good", tools: BUILTIN_TOOL_NAMES.join(", ") });
    const original = loadGlobal();
    expect(original.toolsSpecified).toBe(true);
    expect(inherited.toolsSpecified).toBe(false);
    expect(original.builtinToolNames).toEqual(BUILTIN_TOOL_NAMES);
    expect(inherited.builtinToolNames).toEqual(original.builtinToolNames);
    if (change === "tools omitted") {
      const snapshot = (config: typeof original) => resolveRole({ role: config.name, sources: { global: [config] } });
      const explicit = snapshot(original);
      const omitted = snapshot(inherited);
      expect(explicit.tools).toEqual(omitted.tools);
      expect(explicit.toolsSpecified).toBe(true);
      expect(omitted.toolsSpecified).toBe(false);
      expect(explicit.digest).not.toEqual(omitted.digest);
      expect(explicit.configDigest).not.toEqual(omitted.configDigest);
    }
    const manager = new AgentManager();
    const start = vi.spyOn(manager as any, "startAgent").mockResolvedValue(undefined);
    const spawn = manager.spawn.bind(manager);
    const interleave = vi.spyOn(manager, "spawn").mockImplementation((...args) => {
      // A competing reload changes only the shared registry, not this project's files.
      const replacement = change === "prompt" ? { systemPrompt: "unconfirmed instructions" }
        : change === "tools" ? { builtinToolNames: ["bash"] }
        : change === "tools omitted" ? inherited
        : change === "source" ? { source: "project" as const } : {};
      registerAgents(new Map([[original.name, { ...original, ...replacement }]]));
      return spawn(...args);
    });
    try {
      registerAgents(new Map([[original.name, original]]));
      const { deps } = makeDeps(f, { manager });
      const controller = createAgentCommand(deps);
      const c = makeCtx({ cwd: f.project });
      controller.bindSession(c.ctx);
      const [item] = await controller.getArgumentCompletions("only-global");
      c.ui.input.mockResolvedValueOnce("run selected role");
      await controller.handler(item.value, c.ctx);
      expect(interleave).toHaveBeenCalledOnce();
      if (change === "unchanged") {
        expect(start).toHaveBeenCalledOnce();
      } else {
        expect(start).not.toHaveBeenCalled();
        expect(c.ui.notify.mock.calls.flat().join(" ")).toContain("role identity changed");
      }
    } finally {
      manager.dispose();
      registerAgents(new Map());
    }
  });

  it("skips only the redundant approval prompt under new-scope full YOLO", async () => {
    writePermission({ permission: { version: 2, global: "yolo" } });
    const f = setupRoles();
    const { deps, spawns, batchOrchestrator, pi, manager } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-slash-yolo" });
    controller.bindSession(c.ctx);
    const items = await controller.getArgumentCompletions("only-global");
    expect(items).toHaveLength(1);
    c.ui.input.mockResolvedValueOnce("run under yolo");
    await controller.handler(items[0].value, c.ctx);

    expect(c.ui.select).not.toHaveBeenCalled();
    expect(spawns).toHaveLength(1);
    expect(spawns[0].type).toBe("only-global");
    expect(spawns[0].prompt).toBe("run under yolo");
    expect(spawns[0].opts).toMatchObject({ isBackground: true, origin: "agent" });
    expect(manager.spawn).toHaveBeenCalledTimes(1);
    // Dispatch stays one ordinary background agent; workflows are untouched.
    expect(batchOrchestrator.addToBatch).not.toHaveBeenCalled();
    expect(pi.sendMessage).not.toHaveBeenCalled();
    const notifications = c.ui.notify.mock.calls.map(call => String(call[0])).join("\n");
    expect(notifications).toContain("Role: only-global");
    expect(notifications).toContain("Task: run under yolo");
    expect(notifications).toContain("agent-id-1");
  });

  it("captures the permission epoch before task-entry awaits and blocks a delayed policy change", async () => {
    writePermission({ permission: { version: 2, global: "yolo" } });
    const f = setupRoles();
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-slash-late-epoch" });
    controller.bindSession(c.ctx);
    const items = await controller.getArgumentCompletions("only-global");
    let answer!: (value: string) => void;
    c.ui.input.mockImplementationOnce(() => new Promise<string>(resolve => { answer = resolve; }));
    const pending = controller.handler(items[0].value, c.ctx);
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    expect(saveGlobalPermissionMode("standard")).toBe(true);
    answer("late task");
    await pending;
    expect(spawns).toHaveLength(0);
  });

  it("blocks a queued YOLO dispatch when the inherited permission mode changes", async () => {
    writePermission({ permission: { version: 2, global: "yolo" } });
    const f = setupRoles();
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-slash-inherited-epoch" });
    controller.bindSession(c.ctx);
    const items = await controller.getArgumentCompletions("only-global");
    c.ui.input.mockResolvedValueOnce("queue under yolo");
    await controller.handler(items[0].value, c.ctx);
    expect(spawns).toHaveLength(1);
    const guard = spawns[0].opts.preStartCheck as () => string | void;
    expect(guard()).toBeUndefined();

    expect(saveGlobalPermissionMode("standard")).toBe(true);
    expect(String(guard())).toMatch(/permission authorization changed/i);
  });

  it("rejects a YOLO-to-standard-to-YOLO round trip before a queued dispatch starts", async () => {
    writePermission({ permission: { version: 2, global: "standard" } });
    setSessionPermissionOverride("s-slash-roundtrip", "yolo");
    const f = setupRoles();
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-slash-roundtrip" });
    controller.bindSession(c.ctx);
    const items = await controller.getArgumentCompletions("only-global");
    c.ui.input.mockResolvedValueOnce("queue under session yolo");
    await controller.handler(items[0].value, c.ctx);
    expect(spawns).toHaveLength(1);
    const guard = spawns[0].opts.preStartCheck as () => string | void;
    expect(guard()).toBeUndefined();

    setSessionPermissionOverride("s-slash-roundtrip", "standard");
    setSessionPermissionOverride("s-slash-roundtrip", "yolo");
    expect(String(guard())).toMatch(/permission authorization changed/i);
  });

  it("keeps explicit role selection and task entry when YOLO skips approval", async () => {
    writePermission({ permission: { version: 2, global: "yolo" } });
    const f = setupRoles();
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-slash-yolo" });
    controller.bindSession(c.ctx);
    const selectTitles: string[] = [];
    c.ui.select.mockImplementationOnce(async (title: string, rows: string[]) => {
      selectTitles.push(title);
      return rows.find(row => row.includes(" only-project ")) ?? rows[0];
    });
    c.ui.input.mockResolvedValueOnce("task via picker");
    await controller.handler("", c.ctx);

    expect(selectTitles).toHaveLength(1);
    expect(selectTitles[0]).toMatch(/choose an agent role/i);
    expect(c.ui.select).toHaveBeenCalledTimes(1);
    expect(c.ui.input).toHaveBeenCalledTimes(1);
    expect(spawns).toHaveLength(1);
    expect(spawns[0].type).toBe("only-project");
    expect(spawns[0].prompt).toBe("task via picker");
  });

  it.each([
    ["new-scope standard", { permission: { version: 2, global: "standard" } }],
    ["new-scope read-only", { permission: { version: 2, global: "readOnly" } }],
    ["legacy session", { permissionMode: "session" }],
    ["legacy read-only", { permissionMode: "readOnly" }],
    ["legacy narrow yolo", { permissionMode: "yolo" }],
  ])("still requires the approval prompt under %s", async (label, config) => {
    writePermission(config);
    const f = setupRoles();
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: `s-slash-${label.replace(/\W+/g, "-")}` });
    controller.bindSession(c.ctx);
    const items = await controller.getArgumentCompletions("only-project");
    expect(items).toHaveLength(1);
    c.ui.input.mockResolvedValueOnce("task needs confirm");
    c.ui.select.mockResolvedValueOnce("Confirm background dispatch");
    await controller.handler(items[0].value, c.ctx);

    expect(c.ui.select).toHaveBeenCalledTimes(1);
    expect(c.ui.select).toHaveBeenCalledWith(
      expect.stringMatching(/Dispatch .* in background\?/),
      ["Cancel", "Confirm background dispatch"],
    );
    expect(spawns).toHaveLength(1);
  });

  it("session override YOLO skips approval without leaking to another session", async () => {
    writePermission({ permission: { version: 2, global: "standard" } });
    const f = setupRoles();
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    setSessionPermissionOverride("s-slash-yolo", "yolo");
    const yolo = makeCtx({ cwd: f.project, sessionId: "s-slash-yolo" });
    controller.bindSession(yolo.ctx);
    const items = await controller.getArgumentCompletions("only-project");
    yolo.ui.input.mockResolvedValueOnce("session yolo task");
    await controller.handler(items[0].value, yolo.ctx);
    expect(yolo.ui.select).not.toHaveBeenCalled();
    expect(spawns).toHaveLength(1);

    const other = makeCtx({ cwd: f.project, sessionId: "s-slash-other" });
    controller.bindSession(other.ctx);
    const otherItems = await controller.getArgumentCompletions("only-project");
    other.ui.input.mockResolvedValueOnce("other session task");
    other.ui.select.mockResolvedValueOnce("Cancel");
    await controller.handler(otherItems[0].value, other.ctx);
    expect(other.ui.select).toHaveBeenCalledWith(expect.stringMatching(/Dispatch/), expect.anything());
    expect(spawns).toHaveLength(1);
  });

  it.each(["before binding", "before completion", "during task entry", "before start"])("honors persisted denial %s despite cached host trust", async stage => {
    const f = setupRoles();
    writePermission({ permission: { version: 2, global: "standard", projects: { [canonicalClaimPath(f.project)]: { mode: "yolo" } } } });
    const deny = () => new ProjectTrustStore(permissionDir).set(f.project, false);
    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project });
    if (stage === "before binding") deny();
    controller.bindSession(c.ctx);
    if (stage === "before completion") deny();
    if (stage === "before binding" || stage === "before completion") {
      expect(await controller.getArgumentCompletions("only-project")).toHaveLength(0);
      controller.bindSession(c.ctx);
    }
    const items = await controller.getArgumentCompletions("only-global");
    c.ui.input.mockImplementationOnce(async () => {
      if (stage === "during task entry") deny();
      return "task";
    });
    c.ui.select.mockResolvedValueOnce("Cancel");
    await controller.handler(items[0].value, c.ctx);
    if (stage === "before start") {
      expect(spawns).toHaveLength(1);
      expect(spawns[0].opts.preStartCheck()).toBeUndefined();
      deny();
      expect(spawns[0].opts.preStartCheck()).toMatch(/trust changed/);
    } else {
      expect(spawns).toHaveLength(0);
      if (stage !== "during task entry") expect(c.ui.select).toHaveBeenCalledWith(expect.stringMatching(/Dispatch/), expect.anything());
    }
    expect(c.ctx.isProjectTrusted()).toBe(true);
  });

  it("trusted-project YOLO override skips approval while untrusted projects keep it", async () => {
    const f = setupRoles();
    writePermission({
      permission: {
        version: 2,
        global: "standard",
        projects: { [canonicalClaimPath(f.project)]: { mode: "yolo" } },
      },
    });
    const { deps, spawns } = makeDeps(f);

    const untrustedController = createAgentCommand(deps);
    const untrusted = makeCtx({ cwd: f.project, sessionId: "s-slash-untrusted", trusted: false });
    untrustedController.bindSession(untrusted.ctx);
    const untrustedItems = await untrustedController.getArgumentCompletions("only-global");
    untrusted.ui.input.mockResolvedValueOnce("untrusted task");
    untrusted.ui.select.mockResolvedValueOnce("Cancel");
    await untrustedController.handler(untrustedItems[0].value, untrusted.ctx);
    expect(untrusted.ui.select).toHaveBeenCalledWith(expect.stringMatching(/Dispatch/), expect.anything());
    expect(spawns).toHaveLength(0);

    const trustedController = createAgentCommand(deps);
    const trusted = makeCtx({ cwd: f.project, sessionId: "s-slash-trusted", trusted: true });
    trustedController.bindSession(trusted.ctx);
    const trustedItems = await trustedController.getArgumentCompletions("only-project");
    trusted.ui.input.mockResolvedValueOnce("trusted task");
    await trustedController.handler(trustedItems[0].value, trusted.ctx);
    expect(trusted.ui.select).not.toHaveBeenCalled();
    expect(spawns).toHaveLength(1);
  });

  it("keeps plan-mode blocking and task-stage role revalidation under YOLO", async () => {
    writePermission({ permission: { version: 2, global: "yolo" } });
    const f = setupRoles();
    const plan = makeDeps(f, { getSessionMode: () => "plan" });
    const planController = createAgentCommand(plan.deps);
    const planCtx = makeCtx({ cwd: f.project, sessionId: "s-slash-yolo" });
    planController.bindSession(planCtx.ctx);
    const planItems = await planController.getArgumentCompletions("only-project");
    planCtx.ui.input.mockResolvedValueOnce("plan task");
    await planController.handler(planItems[0].value, planCtx.ctx);
    expect(planCtx.ui.select).not.toHaveBeenCalled();
    expect(plan.spawns).toHaveLength(0);

    const { deps, spawns } = makeDeps(f);
    const controller = createAgentCommand(deps);
    const c = makeCtx({ cwd: f.project, sessionId: "s-slash-drift" });
    controller.bindSession(c.ctx);
    const items = await controller.getArgumentCompletions("only-project");
    c.ui.input.mockImplementationOnce(async () => {
      roleFile(f.projectAgents, "only-project", { description: "Changed" }, "Changed body");
      return "task after drift";
    });
    await controller.handler(items[0].value, c.ctx);
    expect(c.ui.select).not.toHaveBeenCalled();
    expect(spawns).toHaveLength(0);
    expect(c.ui.notify.mock.calls.map(call => String(call[0])).join("\n")).toMatch(/changed|stale|unavailable/i);
  });
});
