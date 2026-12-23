import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createWorktree } from "../src/worktree.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ProjectTrustStore, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { CreateAgentSessionOptions, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runAgent, resumeAgent, type RunOptions } from "../src/agent-runner.js";
import { bindBash } from "../src/forge/shell/tool.js";

const { create, role } = vi.hoisted(() => ({
  create: vi.fn(),
  role: { name: "test-worker", builtinToolNames: ["read", "bash", "grep", "find"], disallowedTools: [] as string[], isolated: true, skills: false },
}));
vi.mock("@earendil-works/pi-coding-agent", async original => {
  const { createRecordingLoaderDouble } = await import("./helpers/recording-loader.js");
  const sdk = await original<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...sdk, createAgentSession: create, DefaultResourceLoader: createRecordingLoaderDouble(),
    SessionManager: { inMemory: () => ({}), create: () => ({}) },
    SettingsManager: { create: vi.fn(() => sdk.SettingsManager.inMemory()) },
  };
});
vi.mock("../src/settings.js", () => ({ loadSettings: () => ({}) }));
vi.mock("../src/prompts.js", () => ({ buildAgentPrompt: () => "test" }));
vi.mock("../src/agent-types.js", () => ({
  getAgentConfig: () => role, getConfig: () => role, getToolNamesForType: () => role.builtinToolNames,
}));

function context() {
  const model = { provider: "test", id: "test-model", name: "Test Model", reasoning: true };
  const ctx = {
    cwd: process.cwd(), model, getSystemPrompt: () => "test", sessionManager: { getBranch: () => [] },
    modelRegistry: { getAll: () => [model], getAvailable: () => [model], find: () => model },
  } as unknown as ExtensionContext;
  return ctx;
}

it.each([false, true])("enforces the silent Worker deadline and respects deny lists (denied=%s)", async denied => {
  const ctx = context();
  role.disallowedTools = denied ? ["bash", "grep", "find"] : [];
  let finish: () => void;
  const abort = vi.fn(() => finish());
  const prompt = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const active = denied ? ["read"] : role.builtinToolNames;
  create.mockImplementationOnce(async (opts: CreateAgentSessionOptions) => ({ session: {
    messages: [], subscribe: () => () => {}, abort, prompt,
    getAllTools: () => active.map(name => ({ name })), getActiveToolNames: () => active,
    getToolDefinition: (name: string) => opts.customTools?.find(tool => tool.name === name),
    setActiveToolsByName() {}, setSessionName() {}, bindExtensions: async () => {}, dispose() {},
  } }));
  const result = await runAgent(ctx, "test-worker", "work", {
    pi: {} as ExtensionAPI, agentId: "worker", quotas: { maxDurationMs: 180 },
  });
  expect(prompt).toHaveBeenCalledOnce();
  expect(abort).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ aborted: true, timedOut: true, abortReason: { kind: "duration_quota" } });
  const opts = create.mock.calls.at(-1)![0] as CreateAgentSessionOptions;
  expect(opts.tools).toEqual(active);
  expect(opts.customTools?.map(tool => tool.name).sort() ?? []).toEqual(denied ? [] : ["bash", "find", "grep"]);
  await expect(resumeAgent(result.session, "again")).rejects.toThrow(/duration quota/);
  expect(abort).toHaveBeenCalledTimes(2);
});

it.each(["subagent:start", "subagent:end", "onBeforePrompt", "create"])("bounds a stalled %s without starting extra work", async phase => {
  role.disallowedTools = ["*"];
  const never = () => new Promise<void>(() => {});
  const desktopToolsFor = vi.fn();
  const prompt = vi.fn(async () => {});
  const dispose = vi.fn();
  const session = {
    messages: [], subscribe: () => () => {}, abort() {}, prompt, dispose,
    getAllTools: () => [], getActiveToolNames: () => [], setActiveToolsByName() {}, setSessionName() {}, bindExtensions: async () => {},
  };
  let release: () => void = () => {};
  if (phase !== "subagent:start") create.mockImplementationOnce(async () => {
    if (phase === "create") await new Promise<void>(resolve => { release = resolve; });
    return { session };
  });
  const run = runAgent(context(), "test-worker", "work", {
    pi: {} as ExtensionAPI, agentId: "worker", quotas: { maxDurationMs: 120 }, desktopToolsFor,
    hooks: { dispatch: async (event: string) => event === phase ? never() : undefined } as unknown as RunOptions["hooks"],
    onBeforePrompt: phase === "onBeforePrompt" ? never : undefined,
  });
  if (phase === "subagent:start" || phase === "create") await expect(run).rejects.toThrow(/duration quota/);
  else expect(await run).toMatchObject({ aborted: true, timedOut: true });
  expect(desktopToolsFor).not.toHaveBeenCalled();
  expect(prompt).toHaveBeenCalledTimes(phase === "subagent:end" ? 1 : 0);
  if (phase === "create") {
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(dispose).toHaveBeenCalledOnce();
  }
});

function fakeHostApi(sourceInfo: { source: string; path: string }): ExtensionAPI {
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const active = ["read", "bash"];
  const pi = {
    on(event: string, handler: (...args: any[]) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    getAllTools: () => [{
      name: "bash",
      parameters: { type: "object", properties: { command: { type: "string" }, timeout: { type: "number" } } },
      sourceInfo,
    }],
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => { active.length = 0; active.push(...names); },
    registerTool: vi.fn(),
  } as unknown as ExtensionAPI;
  bindBash(pi);
  for (const handler of handlers.get("session_start") ?? []) {
    handler({ type: "session_start", reason: "startup" }, { cwd: process.cwd(), ui: { notify: vi.fn() } });
  }
  return pi;
}

it.each([
  ["Pi Web", { source: "inline", path: "<inline:pi-web-project-command-environment>" }, true],
  ["native/TUI", { source: "builtin", path: "builtin:bash" }, false],
])("Worker Bash applies Web project-environment cleanup only for %s hosts", async (_label, sourceInfo, strip) => {
  role.disallowedTools = [];
  const names = ["PORT", "NODE_ENV", "NEXT_RUNTIME", "NEXT_PRIVATE_WORKER", "PI_WEB_PASSWORD", "PI_USER_SETTING"];
  const original = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, {
    PORT: "30141", NODE_ENV: "production", NEXT_RUNTIME: "nodejs", NEXT_PRIVATE_WORKER: "1",
    PI_WEB_PASSWORD: "web-login-password", PI_USER_SETTING: "preserved",
  });
  try {
    const pi = fakeHostApi(sourceInfo);
    let captured: CreateAgentSessionOptions | undefined;
    create.mockImplementationOnce(async (opts: CreateAgentSessionOptions) => {
      captured = opts;
      const active = role.builtinToolNames;
      return { session: {
        messages: [], subscribe: () => () => {}, abort: vi.fn(), prompt: vi.fn(async () => {}), dispose: vi.fn(),
        getAllTools: () => active.map(name => ({ name })), getActiveToolNames: () => active,
        getToolDefinition: (name: string) => opts.customTools?.find(tool => tool.name === name),
        setActiveToolsByName() {}, setSessionName() {}, bindExtensions: async () => {},
      } };
    });
    await runAgent(context(), "test-worker", "work", {
      pi, agentId: "worker-env", quotas: { maxDurationMs: 30_000 },
    });
    const bash = captured!.customTools!.find(tool => tool.name === "bash")!;
    const toolCtx = {
      ...context(),
      sessionManager: { getBranch: () => [], getSessionId: () => "worker-env-session", getSessionFile: () => undefined },
    } as unknown as ExtensionContext;
    const probe = `node -e 'console.log(JSON.stringify({PORT:process.env.PORT,NODE_ENV:process.env.NODE_ENV,NEXT_RUNTIME:process.env.NEXT_RUNTIME,NEXT_PRIVATE_WORKER:process.env.NEXT_PRIVATE_WORKER,PI_WEB_PASSWORD:process.env.PI_WEB_PASSWORD,PI_USER_SETTING:process.env.PI_USER_SETTING}))'`;
    const result = await bash.execute("call", { command: probe }, undefined, undefined, toolCtx);
    const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
    const env = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    expect(env.PI_USER_SETTING).toBe("preserved");
    for (const key of ["PORT", "NODE_ENV", "NEXT_RUNTIME", "NEXT_PRIVATE_WORKER", "PI_WEB_PASSWORD"]) {
      if (strip) expect(env[key], key).toBeUndefined();
      else expect(env[key], key).toBeDefined();
    }
  } finally {
    for (const name of names) {
      if (original[name] === undefined) delete process.env[name];
      else process.env[name] = original[name];
    }
  }
});

it.each([false, true])("limits live Worker Bash trust to the worktree source root (nested owner=%s)", async nested => {
  // Real git worktree + real SettingsManager file I/O can exceed Vitest's 5s
  // default under full-suite load. Bound both mocks to this attempt's unique
  // worktree cwd so late/stray create() calls cannot consume a once-queued
  // implementation or displace this attempt's captured options.
  const root = mkdtempSync(join(tmpdir(), "forge-worker-trust-"));
  const agentDir = join(root, "agent"), repo = join(root, "main");
  const project = nested ? join(repo, "nested") : repo;
  let worktreePath: string | undefined;
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  try {
    for (const dir of [agentDir, project, join(repo, ".pi")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(repo, ".pi", "settings.json"), JSON.stringify({ shellPath: "missing-project-shell", shellCommandPrefix: "printf denied" }));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
    git("init");
    git("add", "-f", ".pi/settings.json");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "settings");
    const { path: cwd, sourceRoot } = await createWorktree(project, "worker-trust");
    worktreePath = cwd;
    const settings = join(cwd, ".pi", "settings.json");
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellCommandPrefix: "printf global" }));
    const store = new ProjectTrustStore(agentDir);
    store.set(repo, false);
    if (nested) store.set(project, true);
    store.set(cwd, !nested);
    const sdk = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>("@earendil-works/pi-coding-agent");
    vi.mocked(SettingsManager.create).mockReset().mockImplementation((settingsCwd: string, settingsAgentDir?: string, settingsOptions?: any) =>
      settingsCwd === cwd
        ? sdk.SettingsManager.create(settingsCwd, settingsAgentDir, settingsOptions)
        : sdk.SettingsManager.inMemory(),
    );
    role.disallowedTools = [];
    const active = role.builtinToolNames;
    let captured: CreateAgentSessionOptions | undefined;
    const fakeSession = (opts: CreateAgentSessionOptions) => ({ session: {
      messages: [], subscribe: () => () => {}, abort() {}, prompt: async () => {}, dispose() {},
      getAllTools: () => active.map(name => ({ name })), getActiveToolNames: () => active,
      getToolDefinition: (name: string) => opts.customTools?.find(tool => tool.name === name),
      setActiveToolsByName() {}, setSessionName() {}, bindExtensions: async () => {},
    } });
    create.mockReset().mockImplementation(async (opts: CreateAgentSessionOptions) => {
      if (opts.cwd === cwd) captured = opts;
      return fakeSession(opts);
    });
    const main = { ...context(), cwd: project, isProjectTrusted: () => true };
    await runAgent(main, "test-worker", "work", {
      cwd, isolation: "worktree", worktreeSourceRoot: sourceRoot, pi: {} as ExtensionAPI, agentId: "trust-worker",
    });
    expect(captured).toBeDefined();
    const opts = captured!;
    expect(opts.settingsManager!.getShellPath()).toBeUndefined();
    expect(opts.settingsManager!.getShellCommandPrefix()).toBe("printf global");
    const bash = opts.customTools!.find(tool => tool.name === "bash")!;
    const worker = { ...main, cwd, sessionManager: { getSessionId: () => "worker", getSessionFile: () => undefined } } as ExtensionContext;
    writeFileSync(settings, JSON.stringify({ shellCommandPrefix: "printf project" }));
    for (const trusted of [false, true, false, true]) {
      store.set(project, trusted);
      const result = await bash.execute("probe", { command: "printf done" }, undefined, undefined, worker);
      expect(result.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining(!nested && trusted ? "projectdone" : "globaldone") }));
    }
  } finally {
    if (worktreePath) rmSync(worktreePath, { recursive: true, force: true });
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

it("forwards the trusted root-exit Bash settlement before SDK end and runAgent resolves", async () => {
  role.disallowedTools = [];
  const pi = fakeHostApi({ source: "builtin", path: "builtin:bash" });
  let captured: CreateAgentSessionOptions | undefined;
  const order: string[] = [];
  const settlements: any[] = [];
  let runnerResolved = false;
  create.mockImplementationOnce(async (opts: CreateAgentSessionOptions) => {
    captured = opts;
    const active = role.builtinToolNames;
    const listeners: Array<(event: any) => void> = [];
    const session: any = {
      messages: [],
      subscribe: (listener: (event: any) => void) => { listeners.push(listener); return () => {}; },
      abort: vi.fn(),
      prompt: vi.fn(async () => {
        const bash = opts.customTools?.find(tool => tool.name === "bash");
        expect(bash).toBeDefined();
        const toolCtx = {
          ...context(),
          sessionManager: { getBranch: () => [], getSessionId: () => "worker-trust-session", getSessionFile: () => undefined },
        } as unknown as ExtensionContext;
        if (runnerResolved) throw new Error("tool execution must not run after runAgent resolves");
        order.push("sdk:start");
        for (const listener of [...listeners]) {
          listener({ type: "tool_execution_start", toolCallId: "call-trust", toolName: "bash", args: { command: "printf trusted" } });
        }
        const result = await bash!.execute("call-trust", { command: "printf trusted" }, undefined, undefined, toolCtx);
        order.push("sdk:end");
        for (const listener of [...listeners]) {
          listener({ type: "tool_execution_end", toolCallId: "call-trust", toolName: "bash", result, isError: false });
        }
      }),
      dispose: vi.fn(),
      getAllTools: () => active.map(name => ({ name })), getActiveToolNames: () => active,
      getToolDefinition: (name: string) => opts.customTools?.find(tool => tool.name === name),
      setActiveToolsByName() {}, setSessionName() {}, bindExtensions: async () => {},
    };
    return { session };
  });
  await runAgent(context(), "test-worker", "work", {
    pi, agentId: "worker-trust", quotas: { maxDurationMs: 30_000 },
    trustedBash: {
      attemptId: "attempt-42",
      onSettlement: evidence => {
        settlements.push(evidence);
        order.push(`settlement:${evidence.exitCode}:${evidence.toolError}:${evidence.terminal}`);
      },
    },
  });
  runnerResolved = true;
  expect(captured).toBeDefined();
  // Normal root exit is exact trusted foreground settlement with truthful
  // treeProof "none"; it is delivered inside execute before SDK end resolves.
  expect(order).toEqual(["sdk:start", "settlement:0:false:settled", "sdk:end"]);
  expect(settlements).toHaveLength(1);
  expect(settlements[0]).toMatchObject({
    attemptId: "attempt-42",
    toolCallId: "call-trust",
    owner: "forge",
    foreground: true,
    bounded: true,
    terminal: "settled",
    unknown: false,
    treeProof: "none",
    treeReclaimed: false,
    rootExitObserved: true,
    exitCode: 0,
    toolError: false,
  });
});
