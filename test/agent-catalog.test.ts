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

const roleScans = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock(import("node:fs"), async original => {
  const fs = await original();
  return { ...fs, readdirSync: (...args: Parameters<typeof fs.readdirSync>) => {
    roleScans.paths.push(String(args[0]));
    return fs.readdirSync(...args);
  } };
});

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
  const event = (name: string, data = {}) => hooks[name]?.({ type: name, ...data }, ctx);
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
  it("uses task selection at dispatch and revalidation without overriding pins", async () => {
    const f = fixture();
    role("global", "Selectable");
    role("global", "Pinned", "model: test/missing");
    f.ctx.model = { ...f.ctx.model, id: "missing" };
    expect(await f.execute("Selectable")).toContain("Unknown or disabled");
    const task = { explicitModel: "test/offline", explicitThinking: "off" };
    const current = resolveDispatchRole(f.pi, f.ctx, "Selectable", task);
    expect(current.name).toBe("Selectable");
    expect(current.preStartCheck!()).toBeUndefined();
    expect(resolveDispatchRole(f.pi, f.ctx, "Pinned", task).name).toBeUndefined();
    const result = await f.tool.execute("selected", { subagent_type: "Selectable", prompt: "a", description: "a",
      model: "test/offline", thinking: "off", estimate_only: true }, undefined, undefined, f.ctx);
    expect((result.content[0] as any).text).not.toContain("Unknown or disabled");
  });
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
  it.each(["rpc", "print"])("uses the effective winning role and trust boundary for %s dispatch", async mode => {
    const f = fixture(false, mode);
    role("global", "eXplore");
    const project = role("project", "EXPLORE");
    f.manager.spawnAndWait.mockImplementation(() => { throw new Error("captured"); });
    const dispatch = () => f.tool.execute("call", { subagent_type: "Explore", description: "test", prompt: "test", run_in_background: false }, undefined, undefined, f.ctx);
    await dispatch();
    expect(f.manager.spawnAndWait).toHaveBeenCalledOnce();
    expect(f.manager.spawnAndWait.mock.calls[0][2]).toBe("EXPLORE");
    const check = f.manager.spawnAndWait.mock.calls[0][4].preStartCheck;
    expect(check()).toBeUndefined();
    role("project", "EXPLORE", "enabled: false");
    expect(check()).toMatch(/changed|unavailable/);
    expect((await dispatch()).content[0]).toMatchObject({ text: expect.stringContaining("Unknown or disabled") });
    writeFileSync(project, "---\nmodel: [bad]\n---\n");
    expect((await dispatch()).content[0]).toMatchObject({ text: expect.stringContaining("Unknown or disabled") });
    new ProjectTrustStore(agentDir).set(cwd, false);
    await dispatch();
    expect(f.manager.spawnAndWait).toHaveBeenCalledTimes(2);
    expect(f.manager.spawnAndWait.mock.calls[1][2]).toBe("eXplore");
    expect(check()).toMatch(/changed|unavailable/);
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
  it.each(["tui", "rpc", "print"])("publishes one fresh top-level directory in %s", mode => {
    const f = fixture(false, mode);
    const file = role("global", "Hot", "", "First summary");
    f.fire();
    expect(f.loadout()).toContain("First summary");
    expect(f.field.description).toBe("Canonical role name from the Agent directory, without @.");
    expect(f.loadout()).not.toMatch(/Use Explore|Use Plan|general-purpose for|BODY-SECRET|\.pi\/agents/);
    role("global", "Hot", "", "Second summary");
    f.fire("turn_end");
    expect(f.loadout()).toContain("Second summary");
    expect(f.loadout()).not.toContain("First summary");
    rmSync(file);
    f.fire();
    expect(f.loadout()).not.toContain("Second summary");
    expect(f.pi.setActiveTools).not.toHaveBeenCalled();
    expect(f.catalog.enabled(f.ctx)).toBe(mode === "tui");
  });
  it("renders twenty custom roles once and reports an empty effective catalog", () => {
    const f = fixture();
    for (let i = 0; i < 20; i++) role("global", `Custom${i}`, "", `Summary ${i}`);
    f.fire();
    const text = f.loadout()!;
    for (let i = 0; i < 20; i++) expect(text.split(`\"Custom${i}\"`)).toHaveLength(2);
    f.ctx.modelRegistry.getAvailable = () => [];
    f.fire();
    expect(f.loadout()).toContain("No roles currently available.");
    expect(f.loadout()).not.toContain("Custom0");
  });
  it("does not send a catalog after trust changes during request preparation", () => {
    const f = fixture();
    f.ctx.abort = vi.fn();
    role("project", "Private");
    f.fire();
    f.event("context_with_system", { messages: [{ role: "system", toolsAdded: [{ ...f.tool, description: f.loadout() }] }] });
    new ProjectTrustStore(agentDir).set(cwd, false);
    f.event("before_provider_request");
    expect(f.ctx.abort).toHaveBeenCalledOnce();
  });
  it("does not depend on shared parameter objects", () => {
    const f = fixture();
    role("project", "Fresh");
    const copy = f.all.map(t => t.name === "Agent" ? { ...t, parameters: structuredClone(t.parameters) } : t);
    const result = f.tool.prepareLoadout!({ registered: copy, declared: copy } as any);
    expect(result?.descriptions?.Agent).toContain("Fresh");
    expect(f.catalog.enabled(f.ctx)).toBe(true);
  });
  it("does not activate disabled tools and drops untrusted project roles", () => {
    const f = fixture();
    role("project", "Private");
    f.fire();
    expect(f.loadout()).toContain("Private");
    new ProjectTrustStore(agentDir).set(cwd, false);
    f.fire("turn_end");
    expect(f.loadout()).not.toContain("Private");
    f.active.splice(1, 1);
    f.fire();
    expect(f.loadout()).toBeUndefined();
    expect(f.active).toEqual(["read", "edit"]);
    expect(f.pi.setActiveTools).not.toHaveBeenCalled();
  });
  it("does not claim a foreign Agent declaration", () => {
    const f = fixture();
    f.all[2] = { name: "Agent", description: "foreign" };
    expect(f.catalog.roles(f.ctx)).toEqual([]);
    expect(f.catalog.enabled(f.ctx)).toBe(false);
    expect(f.all[2].description).toBe("foreign");
  });
  it("checks editor eligibility without scanning roles per key", () => {
    const f = fixture();
    f.fire();
    roleScans.paths = [];
    for (let i = 0; i < 20; i++) expect(f.catalog.enabled(f.ctx)).toBe(true);
    expect(roleScans.paths).toEqual([]);
    f.catalog.roles(f.ctx);
    expect(roleScans.paths).toContain(join(cwd, ".pi", "agents"));
  });
  it("returns a non-stale declaration and recovers when role discovery succeeds", () => {
    const f = fixture();
    const path = join(cwd, ".pi", "agents");
    rmSync(path, { recursive: true });
    writeFileSync(path, "not a directory");
    f.fire();
    expect(f.loadout()).toContain("directory unavailable");
    expect(f.ctx.ui.notify).toHaveBeenCalled();
    expect(f.catalog.enabled(f.ctx)).toBe(false);
    rmSync(path);
    mkdirSync(path);
    role("project", "Recovered");
    f.fire();
    expect(f.loadout()).toContain("Recovered");
    expect(f.catalog.enabled(f.ctx)).toBe(true);
    expect(f.catalog.roles(f.ctx).map(r => r.name)).toContain("Recovered");
  });
});
