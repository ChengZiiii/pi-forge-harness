import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { isSchedulingEnabled, setSchedulingEnabled } from "../src/agent-registry.js";
import { getAgentConfig, registerAgents } from "../src/agent-types.js";
import { loadAgentSourceCopiesSync } from "../src/custom-agents.js";
import { projectEffectiveRoles, resolveDispatchRole } from "../src/effective-roles.js";
import { clearTrustedProjectRoot, isProjectRootTrusted } from "../src/project-trust.js";
import { resolveRole } from "../src/forge/role-resolution.js";
import { createAgentTool } from "../src/tools/agent.js";
import { bindAgentCatalog } from "../src/tools/agent-catalog.js";
import { resetLanguage, setLanguage } from "../src/i18n.js";

let root: string, agentDir: string, cwd: string;
const initialScheduling = isSchedulingEnabled();
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "forge-catalog-"));
  agentDir = join(root, "agent");
  cwd = join(root, "project");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
});
afterEach(() => {
  resetLanguage();
  clearTrustedProjectRoot();
  registerAgents(new Map());
  setSchedulingEnabled(initialScheduling);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
function role(source: "global" | "project", name: string, extra = "", summary = `${source} summary`) {
  const path = join(source === "global" ? agentDir : join(cwd, ".pi"), "agents", `${name}.md`);
  writeFileSync(path, `---\ndescription: ${JSON.stringify(summary)}\n${extra}\n---\nBODY-SECRET-${source}`);
  return path;
}
function fixture(schedule = false, mode = "tui") {
  setSchedulingEnabled(schedule);
  const model = { provider: "test", id: "offline", name: "Offline", reasoning: true };
  const ctx: any = { cwd, mode, hasUI: true, isProjectTrusted: () => true, ui: { notify: vi.fn() },
    model, modelRegistry: { getAvailable: () => [model] }, sessionManager: { getSessionId: () => "test" } };
  const hooks: Record<string, Function> = {};
  const active = ["read", "Agent", "edit"];
  const pi: any = {
    on: (name: string, fn: Function) => { hooks[name] = fn; },
    getActiveTools: () => [...active], setActiveTools: vi.fn(), registerTool: vi.fn(),
    getAllTools: () => all.map(t => ({ ...t, exposure: "direct" })),
  };
  const manager = { spawn: vi.fn(), spawnAndWait: vi.fn() };
  const tool = createAgentTool({ pi, manager, liveWidgets: { setUICtx: vi.fn() } } as any);
  const all: any[] = [{ name: "read" }, { name: "bash" }, tool, { name: "edit" }];
  const field = tool.parameters.properties.subagent_type;
  const catalog = bindAgentCatalog(pi, tool, () => true);
  let top: string | undefined;
  const loadout = () => top;
  const prepare = () => {
    top = active.includes("Agent") ? tool.prepareLoadout!({ registered: all, declared: all.filter(t => active.includes(t.name)) } as any)?.descriptions?.Agent : undefined;
  };
  const event = (name: string, data = {}) => hooks[name]({ type: name, ...data }, ctx);
  const fire = (name = "before_agent_start") => {
    event(name);
    if (name === "before_agent_start" || name === "turn_end") prepare();
  };
  const execute = async (subagent_type: string) => {
    const result = await tool.execute("call", { prompt: "test", description: "test", subagent_type, estimate_only: true }, undefined, undefined, ctx);
    return (result.content[0] as any).text;
  };
  fire("session_start");
  return { ctx, pi, tool, all, active, hooks, fire, event, prepare, loadout, field, catalog, execute, manager };
}

describe("live effective roles", () => {
  it("groups case variants before validating the winner; ordinary Agent and its error list use the same result", async () => {
    const f = fixture();
    const global = role("global", "eXplore");
    const project = role("project", "EXPLORE");
    const names = () => f.catalog.roles(f.ctx).map(r => r.name);
    expect(names()).toContain("EXPLORE");
    expect(names()).not.toContain("Explore");
    expect(resolveDispatchRole(f.pi, f.ctx, "Explore").name).toBe("EXPLORE");
    expect(getAgentConfig("EXPLORE")?.systemPrompt).toContain("BODY-SECRET-project");
    role("project", "EXPLORE", "enabled: false");
    expect(names().some(n => n.toLowerCase() === "explore")).toBe(false);
    expect((await f.execute("Explore")).split("Available roles: ")[1]).toBe(names().join(", "));
    role("project", "EXPLORE", "model: test/missing");
    f.fire();
    expect(`${f.loadout()} ${f.field.description}`).not.toMatch(/explore/i);
    expect(await f.execute("EXPLORE")).toContain("Unknown or disabled");
    rmSync(project);
    expect(names()).toContain("eXplore");
    rmSync(global);
    expect(names()).toContain("Explore");
    expect(await f.execute("Explore")).not.toContain("Unknown or disabled");
    expect(f.manager.spawn).not.toHaveBeenCalled();
    expect(f.manager.spawnAndWait).not.toHaveBeenCalled();
  });
  it.each(["---\nenabled: true", "---\n- Plan\n---", "---\nmodel: [foo]\n---", "---\nthinking: turbo\n---", "---\ntools: {bad: true}\n---", "---\nenabled: null\n---", "---\nmax_turns: -5\n---"])("invalid project override %s does not reveal a lower role", async content => {
    const f = fixture();
    const path = role("project", "PLAN");
    writeFileSync(path, content);
    f.fire();
    expect(f.field.description).not.toContain('"Plan"');
    expect(f.field.description).not.toContain('"PLAN"');
    expect(await f.execute("Plan")).toContain("Unknown or disabled");
    expect(f.catalog.roles(f.ctx).some(r => r.name === "Explore")).toBe(true);
  });
  it.each(["disabled", "removed", "revoked", "other session", "renamed"])("revalidates queued role when %s", change => {
    const f = fixture();
    const file = role("project", "Plan");
    const { preStartCheck } = resolveDispatchRole(f.pi, f.ctx, "plan");
    expect(preStartCheck!()).toBeUndefined();
    if (change === "disabled") role("project", "Plan", "enabled: false");
    if (change === "removed") rmSync(file);
    if (change === "revoked") new ProjectTrustStore(agentDir).set(cwd, false);
    if (change === "other session") f.ctx.sessionManager.getSessionId = () => "changed";
    if (change === "renamed") { rmSync(file); role("project", "PLAN"); }
    expect(preStartCheck!()).toMatch(/changed|unavailable/);
  });
  it.each([true, false])("forwards a fresh role guard to the actual spawn boundary (background=%s)", async background => {
    const f = fixture();
    role("project", "Guarded");
    f.ctx.ui.confirm = vi.fn(async () => true);
    const spawn = background ? f.manager.spawn : f.manager.spawnAndWait;
    spawn.mockImplementation(() => { throw new Error("captured"); });
    await f.tool.execute("call", { subagent_type: "Guarded", description: "test", prompt: "test", run_in_background: background }, undefined, undefined, f.ctx);
    expect(spawn).toHaveBeenCalledOnce();
    const options = spawn.mock.calls[0][4];
    expect(options.preStartCheck()).toBeUndefined();
    role("project", "Guarded", "enabled: false");
    expect(options.preStartCheck()).toMatch(/changed|unavailable/);
  });
  it.each(["rpc", "tui"])("asks once and rejects a role edit during background approval in %s", async mode => {
    const f = fixture(false, mode);
    role("project", "Guarded", "run_in_background: true");
    f.ctx.ui.confirm = vi.fn(async () => {
      role("project", "Guarded", "enabled: false");
      return true;
    });
    await f.tool.execute("call", { subagent_type: "Guarded", description: "test", prompt: "test" }, undefined, undefined, f.ctx);
    expect(f.ctx.ui.confirm).toHaveBeenCalledOnce();
    expect(f.manager.spawn).not.toHaveBeenCalled();
    expect(f.manager.spawnAndWait).not.toHaveBeenCalled();
  });
  it("does not resume a session under a different winning role or a changed source", async () => {
    const f = fixture();
    role("global", "PLAN");
    const { canResume } = resolveDispatchRole(f.pi, f.ctx, "Plan");
    const roleSnapshot = resolveRole({ role: "PLAN", sources: { global: [getAgentConfig("PLAN")!] } });
    const record = { type: "PLAN", roleSnapshot, session: {} } as any;
    expect(canResume!(record)).toBe(true);
    expect(canResume!({ ...record, type: "Plan" })).toBe(false);
    role("project", "PLAN");
    const resume = vi.fn();
    Object.assign(f.manager, { getRecord: () => record, resume });
    const result = await f.tool.execute("resume", { subagent_type: "PLAN", description: "resume", prompt: "test", resume: "old" }, undefined, undefined, f.ctx);
    expect((result.content[0] as any).text).toContain("Cannot safely resume");
    expect(resume).not.toHaveBeenCalled();
  });
  it("excludes invisible role names and path-bearing summaries even without ASCII word boundaries", async () => {
    const f = fixture();
    const names = ["ab\u200bcd", "ab\u202ecd", "ab\u00a0cd", "ab\ufe0fcd", "ab\u2028cd"];
    names.forEach(name => role("project", name));
    ["见：/private/hidden", "[/private/hidden]", "项目.pi/agents/private", "【.pi】hidden", "（～／private）"].forEach((summary, i) => role("global", `Summary${i}`, "", summary));
    f.fire();
    const roles = f.catalog.roles(f.ctx);
    expect(roles.filter(r => r.name.startsWith("Summary")).map(r => r.description)).toEqual(Array(5).fill(""));
    for (const name of names) {
      expect(roles.some(r => r.name === name)).toBe(false);
      expect(await f.execute(name)).toContain("Unknown or disabled");
    }
    expect(`${f.loadout()} ${f.field.description}`).not.toMatch(/private|hidden|\.pi/);
  });
  it("rejects same-source duplicates even on case-insensitive filesystems, without hiding unrelated roles", () => {
    const f = fixture();
    role("project", "Explore");
    const copies = loadAgentSourceCopiesSync(cwd, { agentDir, projectTrusted: true });
    const copy = copies.project[0];
    copies.project.push({ ...copy, name: "EXPLORE", config: { ...copy.config, name: "EXPLORE" } });
    const roles = projectEffectiveRoles(copies, { parentModel: f.ctx.model, registry: f.ctx.modelRegistry });
    expect(roles.map(r => r.name)).toContain("Plan");
    expect(roles.some(r => /explore/i.test(r.name))).toBe(false);
  });
  it("honors current trust including persisted denial before a stale session updates; never publishes paths, bodies or invalid models", async () => {
    const f = fixture();
    const file = role("project", "SecretRole");
    role("global", "Safe", "", "see C:\\private\\project.md");
    role("global", "Gone", "model: test/missing");
    const before = readFileSync(file);
    f.fire();
    expect(f.loadout()).toContain("SecretRole");
    expect(f.loadout()).not.toMatch(/private|BODY-SECRET|Gone|\.pi\/agents/);
    new ProjectTrustStore(agentDir).set(cwd, false);
    f.fire("turn_end");
    expect(f.loadout()).not.toContain("SecretRole");
    expect(f.field.description).not.toContain("SecretRole");
    expect(await f.execute("SecretRole")).toContain("Unknown or disabled");
    expect(getAgentConfig("SecretRole")).toBeUndefined();
    expect(isProjectRootTrusted(cwd)).toBe(false);
    new ProjectTrustStore(agentDir).set(cwd, true);
    expect(resolveDispatchRole(f.pi, f.ctx, "SecretRole").name).toBe("SecretRole");
    expect(isProjectRootTrusted(cwd)).toBe(true);
    f.ctx.isProjectTrusted = () => { throw new Error("trust unknown"); };
    expect(f.catalog.roles(f.ctx).map(r => r.name)).not.toContain("SecretRole");
    expect(readFileSync(file)).toEqual(before);
    f.ctx.modelRegistry.getAvailable = () => [];
    expect(f.catalog.roles(f.ctx)).toEqual([]);
  });
});

describe("Agent loadout", () => {
  it("keeps the live role directory and core dispatch guardrails without the repeated tutorial", () => {
    const f = fixture();
    role("global", "LiveRole");
    f.fire("before_agent_start");
    expect(f.field.description).toMatch(/LiveRole/);
    expect(f.tool.description).toContain("One call launches at most one agent. Choose available roles independently; use multiple calls for parallel work. Never substitute ordinary calls for requested managed execution.");
    expect(f.tool.description).toContain("Coordinator messages are not user input or approval");
    expect(f.tool.description).toContain("steer_subagent is the running-only compatibility path.");
    expect(f.tool.description).not.toContain("The Agent tool launches specialized agents");
    expect(f.tool.description).not.toContain("Provide clear, detailed prompts");
    expect(f.tool.description).not.toContain("Use model to specify a different model");
    expect(f.tool.description).not.toContain("Use isolation: \\\"worktree\\\"");
  });

  it.each([false, true])("reconciles project scheduling on full session load (global=%s)", global => {
    const f = fixture(global);
    const parameters = f.tool.parameters;
    for (const project of [!global, global]) {
      setSchedulingEnabled(project);
      f.fire("session_start");
      f.fire();
      expect(f.tool.parameters).toBe(parameters);
      expect("schedule" in parameters.properties).toBe(project);
      expect(f.loadout()?.includes("`schedule`")).toBe(project);
      expect(f.catalog.enabled(f.ctx)).toBe(true);
    }
    expect(f.pi.registerTool).not.toHaveBeenCalled();
    expect(f.pi.setActiveTools).not.toHaveBeenCalled();
  });

  it.each([false, true])("updates just the two descriptions, preserving registration-time schedule=%s", schedule => {
    const f = fixture(schedule);
    const { execute, executionMode } = f.tool;
    const shape = () => JSON.stringify(f.tool.parameters, (key, value) => key === "description" && typeof value === "string" ? null : value);
    const schema = shape();
    const active = [...f.active];
    const registry = f.all.map(t => t.name);
    const file = role("global", "Hot", "", "First summary");
    setSchedulingEnabled(!schedule);
    f.fire();
    expect(f.loadout()).toContain(f.field.description);
    expect(f.field.description).toContain("First summary");
    expect(f.field.description).toMatch(/explicitly requests delegation.*without @.*Questions.*filenames.*authorization.*@skill:name/);
    role("global", "Hot", "", "Second summary\n\"X\"");
    f.fire("turn_end");
    expect(f.loadout()).toContain('Second summary \\"X\\"');
    expect(f.loadout()).not.toContain("First summary");
    rmSync(file);
    f.fire();
    expect(f.loadout()).not.toContain("Second summary");
    expect(f.field.description).not.toContain("Hot");
    expect(f.loadout()?.includes("`schedule`")).toBe(schedule);
    expect("schedule" in f.tool.parameters.properties).toBe(schedule);
    expect(shape()).toBe(schema);
    expect(f.tool.execute).toBe(execute);
    expect(f.tool.executionMode).toBe(executionMode);
    expect(f.active).toEqual(active);
    expect(f.all.map(t => t.name)).toEqual(registry);
    expect(f.pi.registerTool).not.toHaveBeenCalled();
    expect(f.pi.setActiveTools).not.toHaveBeenCalled();
  });
  it.each(["before_agent_start", "turn_end"])("rechecks trust after a later %s handler", phase => {
    const f = fixture();
    role("project", "OnlyHere");
    f.fire();
    f.event(phase);
    new ProjectTrustStore(agentDir).set(cwd, false);
    f.prepare();
    expect(f.loadout()).not.toContain("OnlyHere");
    expect(f.field.description).not.toContain("OnlyHere");
  });
  it("keeps both declarations untouched until loadout; aborts stale unprepared continuation", () => {
    const f = fixture();
    f.ctx.abort = vi.fn();
    role("project", "OnlyHere");
    f.fire();
    f.event("turn_start");
    expect(f.ctx.abort).not.toHaveBeenCalled();
    f.ctx.isProjectTrusted = () => false;
    f.event("turn_end");
    expect(f.loadout()).toContain(f.field.description);
    expect(f.field.description).toContain("OnlyHere");
    f.event("turn_start");
    expect(f.ctx.abort).toHaveBeenCalledOnce();
    expect(f.catalog.enabled(f.ctx)).toBe(false);
    f.fire();
    expect(f.loadout()).not.toContain("OnlyHere");
    expect(f.field.description).not.toContain("OnlyHere");
  });
  it("does not activate disabled Agent or bash; clears session data on shutdown and switch", () => {
    const f = fixture();
    role("project", "OnlyHere");
    f.fire();
    expect(f.loadout()).toContain("OnlyHere");
    f.active.splice(1, 1);
    f.fire();
    expect(f.active).toEqual(["read", "edit"]);
    expect(f.catalog.roles(f.ctx)).toEqual([]);
    expect(f.catalog.enabled(f.ctx)).toBe(true);
    expect(f.field.description).not.toContain("OnlyHere");
    f.active.push("Agent");
    f.fire();
    f.fire("session_shutdown");
    expect(f.field.description).not.toContain("OnlyHere");
    f.ctx.cwd = join(root, "elsewhere");
    f.fire("session_start");
    f.fire();
    expect(f.loadout()).not.toContain("OnlyHere");
    expect(f.pi.setActiveTools).not.toHaveBeenCalled();
  });
  it.each(["clone", "conflict", "readback", "shape", "readonly", "loadout"])("closes once on %s and withdraws both own descriptions until reload", fault => {
    const f = fixture();
    setLanguage("zh");
    role("project", "OldPrivate");
    if (fault !== "readonly") f.fire();
    const original = f.pi.getAllTools;
    let reads = 0;
    const foreign = { name: "Agent", description: "not ours" };
    f.pi.getAllTools = () => {
      const tools = original();
      if (fault === "clone") tools[2].parameters = structuredClone(tools[2].parameters);
      if (fault === "readback" && ++reads === 2) tools[2].description = "not updated";
      if (fault === "conflict") tools.push(foreign);
      return tools;
    };
    if (fault === "shape") f.tool.parameters.required.push("model");
    if (fault === "readonly") Object.freeze(f.field);
    if (fault === "loadout") f.tool.prepareLoadout!({ registered: [{ name: "Agent", parameters: {} }], declared: f.all } as any);
    f.fire();
    expect(f.catalog.enabled(f.ctx)).toBe(false);
    expect(f.catalog.roles(f.ctx)).toEqual([]);
    expect(`${f.loadout()} ${f.field.description}`).not.toMatch(/OldPrivate|Explore|\.pi\/agents/);
    expect(foreign.description).toBe("not ours");
    f.pi.getAllTools = original;
    f.fire("turn_end");
    expect(f.ctx.ui.notify).toHaveBeenCalledTimes(1);
    expect(f.ctx.ui.notify.mock.calls[0][0]).toContain("Forge：");
    expect(f.field.description).not.toContain("OldPrivate");
    if (fault === "clone") {
      f.fire("session_shutdown");
      f.fire("session_start");
      f.fire();
      expect(f.loadout()).toContain("OldPrivate");
    }
  });
  it.each(["frozen", "detached"])('pauses on unrecoverable %s stale parameters rather than repairing a foreign schema', fault => {
    const f = fixture();
    f.ctx.abort = vi.fn();
    role("project", "OldPrivate");
    f.fire();
    const stale = structuredClone(f.tool.parameters);
    if (fault === "frozen") Object.freeze(f.field);
    else {
      const read = f.pi.getAllTools;
      f.pi.getAllTools = () => read().map((t: any) => t.name === "Agent" ? { ...t, parameters: stale } : t);
    }
    f.ctx.isProjectTrusted = () => false;
    f.fire();
    expect(f.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Pause"), "error");
    expect(f.catalog.enabled(f.ctx)).toBe(false);
    expect(f.loadout()).not.toContain("OldPrivate");
    expect(stale.properties.subagent_type.description).toContain("OldPrivate");
    f.fire();
    expect(f.ctx.abort).toHaveBeenCalledTimes(2);
  });
  it("leaves the first request alone when another extension owns the only active Agent", () => {
    const f = fixture();
    f.ctx.abort = vi.fn();
    const foreign = { name: "Agent", description: "another extension", parameters: { type: "object", properties: {} } };
    f.all[2] = foreign;
    f.event("before_agent_start");
    // Only the winning extension's loadout callback runs.
    f.event("turn_start");
    expect(f.catalog.enabled(f.ctx)).toBe(false);
    expect(f.catalog.roles(f.ctx)).toEqual([]);
    expect(f.ctx.abort).not.toHaveBeenCalled();
    expect(f.ctx.ui.notify).toHaveBeenCalledOnce();
    expect(foreign.description).toBe("another extension");
    expect(f.pi.registerTool).not.toHaveBeenCalled();
    expect(f.pi.setActiveTools).not.toHaveBeenCalled();
  });
  it("disables dynamic declarations in codemode only before a directory can be copied into system sections", () => {
    const f = fixture();
    f.active.push("codemode");
    f.all.push({ name: "codemode" });
    f.pi.getSettings = () => ({ codemode: { mode: "only" } });
    role("project", "Private");
    f.fire();
    expect(f.catalog.enabled(f.ctx)).toBe(false);
    expect(f.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("codemode only"), "warning");
    expect(`${f.loadout()} ${f.field.description}`).not.toMatch(/Private|Explore|\.pi\/agents/);
    expect(f.active).toEqual(["read", "Agent", "edit", "codemode"]);
  });
  it("escalates a prior warning to abort if the executable loadout still carries a detached stale catalog", () => {
    const f = fixture();
    f.ctx.abort = vi.fn();
    role("project", "Private");
    f.fire();
    const stale = structuredClone(f.tool.parameters);
    const original = f.pi.getAllTools;
    f.pi.getAllTools = () => original().map((t: any) => t.name === "Agent" ? { ...t, parameters: structuredClone(t.parameters) } : t);
    f.fire();
    expect(f.ctx.ui.notify.mock.calls[0][1]).toBe("warning");
    f.tool.prepareLoadout!({ registered: [{ name: "Agent", parameters: stale }], declared: f.all } as any);
    expect(f.ctx.ui.notify.mock.calls[1][1]).toBe("error");
    expect(f.ctx.abort).toHaveBeenCalledOnce();
  });
  it("rechecks roles without inspecting payloads or controlling cache warming", () => {
    const f = fixture();
    role("project", "OnlyHere");
    f.ctx.abort = vi.fn();
    f.fire();
    f.event("context_with_system", { messages: [{ role: "system", toolsAdded: [f.tool] }] });
    expect(f.hooks.cache_warming_decision).toBeUndefined();
    const read = vi.fn();
    const event = Object.defineProperty({}, "payload", { get: read });
    expect(f.hooks.before_provider_request(event, f.ctx)).toBeUndefined();
    expect(f.ctx.abort).not.toHaveBeenCalled();
    new ProjectTrustStore(agentDir).set(cwd, false);
    f.hooks.before_provider_request(event, f.ctx);
    expect(read).not.toHaveBeenCalled();
    expect(f.ctx.abort).toHaveBeenCalledOnce();
    expect(f.catalog.enabled(f.ctx)).toBe(false);
  });
  it("does not install a directory in RPC mode", () => {
    const f = fixture(false, "rpc");
    const original = f.field.description;
    role("project", "Private");
    f.fire();
    expect(f.loadout()).toBe(f.tool.description);
    expect(f.loadout()).not.toContain("@skill:name");
    expect(f.hooks.cache_warming_decision).toBeUndefined();
    expect(f.field.description).toBe(original);
    expect(f.catalog.enabled(f.ctx)).toBe(false);
  });
});
