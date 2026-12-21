import { expect, it, vi } from "vitest";
import type { CreateAgentSessionOptions, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { runAgent, resumeAgent, type RunOptions } from "../src/agent-runner.js";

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
    SettingsManager: { create: () => sdk.SettingsManager.inMemory() },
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
