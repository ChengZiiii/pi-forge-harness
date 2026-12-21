import { beforeEach, describe, expect, it, vi } from "vitest";

const { createAgentSession, loaderOptions, getConfigMock, getAgentConfigMock, getToolNamesMock, settingsManagerMock, createBashToolDefinition } = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  loaderOptions: [] as any[],
  getConfigMock: vi.fn(),
  getAgentConfigMock: vi.fn(),
  getToolNamesMock: vi.fn(),
  // Worker Bash inherits the same shell settings Pi's native Bash resolves.
  // Defaults mirror SettingsManager defaults (no override), tests may retarget.
  settingsManagerMock: { getShellPath: vi.fn(() => undefined), getShellCommandPrefix: vi.fn(() => undefined) },
  // Minimal native Bash definition: boundedBash spreads and wraps it, it is
  // never executed here. Keep the same shape Pi exports (execute + description).
  createBashToolDefinition: vi.fn((_cwd: string, _options?: unknown) => ({
    name: "bash",
    label: "Bash",
    description: "Runs a shell command",
    execute: vi.fn(),
  })),
}));

vi.mock("@earendil-works/pi-coding-agent", async () => {
  // vi.mock factories are hoisted above imports: load the shared helper here.
  const { createRecordingLoaderDouble } = await import("./helpers/recording-loader.js");
  return {
    createAgentSession,
    createBashToolDefinition,
    DefaultResourceLoader: createRecordingLoaderDouble((options) => loaderOptions.push(options)),
    getAgentDir: vi.fn(() => "/mock/agent-dir"),
    SessionManager: { inMemory: vi.fn(() => ({ kind: "memory" })), create: vi.fn(() => ({ kind: "disk" })), forkFrom: vi.fn(() => ({ kind: "fork" })) },
    SettingsManager: { create: vi.fn(() => settingsManagerMock) },
  };
});

vi.mock("../src/settings.js", () => ({ loadSettings: vi.fn(() => ({})) }));
vi.mock("../src/agent-types.js", () => ({
  getConfig: getConfigMock,
  getAgentConfig: getAgentConfigMock,
  getMemoryToolNames: vi.fn(() => []),
  getReadOnlyMemoryToolNames: vi.fn(() => []),
  getToolNamesForType: getToolNamesMock,
}));
vi.mock("../src/prompts.js", () => ({ buildAgentPrompt: vi.fn(() => "base prompt") }));
vi.mock("../src/memory.js", () => ({ buildMemoryBlock: vi.fn(() => ""), buildReadOnlyMemoryBlock: vi.fn(() => "") }));
vi.mock("../src/skill-loader.js", () => ({ preloadSkills: vi.fn(() => []) }));

import { getAgentConversation, runAgent } from "../src/agent-runner.js";

function fixture() {
  const tools = ["read", "write", "bash"];
  getConfigMock.mockReturnValue({ displayName: "w", description: "w", builtinToolNames: tools, extensions: false, skills: false, promptMode: "replace" });
  getAgentConfigMock.mockReturnValue({
    name: "w",
    description: "w",
    builtinToolNames: tools,
    toolsSpecified: false,
    extensions: false,
    skills: false,
    systemPrompt: "Work.",
    promptMode: "replace",
    inheritContext: false,
    runInBackground: false,
    isolated: false,
  });
  getToolNamesMock.mockReturnValue([...tools]);
}

function sessionFor(opts: any) {
  const customTools = opts.customTools ?? [];
  const session: any = {
    messages: [],
    subscribe: vi.fn(() => () => {}),
    prompt: vi.fn(async () => {
      session.messages.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
    }),
    abort: vi.fn(),
    steer: vi.fn(),
    dispose: vi.fn(),
    setSessionName: vi.fn(),
    bindExtensions: vi.fn(async () => {}),
    getActiveToolNames: vi.fn(() => opts.tools.filter((t: string) => !opts.excludeTools.includes(t))),
    setActiveToolsByName: vi.fn((names: string[]) => { session.active = names; }),
    getToolDefinition: vi.fn((name: string) => customTools.find((t: any) => t.name === name)),
    getAllTools: vi.fn(() => [
      ...opts.tools.map((name: string) => ({ name })),
      ...customTools.map((t: any) => ({ name: t.name })),
    ]),
  };
  return { session };
}

const ctx = {
  cwd: "/tmp",
  model: { provider: "test", id: "m", name: "M", reasoning: true },
  modelRegistry: { find: vi.fn(), getAll: vi.fn(() => []), getAvailable: vi.fn(() => [{ provider: "test", id: "m", name: "M", reasoning: true }]) },
  getSystemPrompt: vi.fn(() => "parent"),
  sessionManager: { getBranch: vi.fn(() => []) },
} as any;
const pi = { getThinkingLevel: vi.fn(() => undefined) } as any;

beforeEach(() => {
  createAgentSession.mockReset();
  loaderOptions.length = 0;
  getConfigMock.mockReset();
  getAgentConfigMock.mockReset();
  getToolNamesMock.mockReset();
  settingsManagerMock.getShellPath.mockReset().mockReturnValue(undefined);
  settingsManagerMock.getShellCommandPrefix.mockReset().mockReturnValue(undefined);
  createBashToolDefinition.mockClear();
  fixture();
});

describe("child reply port injection", () => {
  it("injects the reply tool into session tools/customTools/active set and prompt, and calls onBeforePrompt first", async () => {
    let captured: any;
    const replyTool = { name: "respond_to_coordinator", label: "Reply", execute: vi.fn() };
    const createReplyTool = vi.fn((input: any) => {
      captured = input;
      return { name: "respond_to_coordinator", tool: replyTool };
    });
    const order: string[] = [];
    createAgentSession.mockImplementation(async (opts: any) => {
      const { session } = sessionFor(opts);
      session.prompt.mockImplementation(async () => {
        order.push("prompt");
        session.messages.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
      });
      return { session };
    });

    await runAgent(ctx, "w", "work", {
      pi,
      agentId: "agent-1",
      messaging: { createReplyTool },
      onBeforePrompt: async () => { order.push("before"); },
    });

    expect(createReplyTool).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "agent-1",
      type: "w",
      toolNames: ["read", "write", "bash"],
      isReadOnly: false,
      toolsSpecified: false,
    }));
    const opts = createAgentSession.mock.calls[0][0];
    expect(opts.tools).toContain("respond_to_coordinator");
    expect(opts.customTools.some((t: any) => t === replyTool)).toBe(true);
    // Worker Bash budget: a role with "bash" gets exactly one bounded Bash
    // custom tool (never a second native registration), inheriting shell
    // settings through the same SettingsManager accessors Pi uses.
    const bashTools = opts.customTools.filter((t: any) => t.name === "bash");
    expect(bashTools).toHaveLength(1);
    expect(bashTools[0].execute).toBeTypeOf("function");
    expect(settingsManagerMock.getShellPath).toHaveBeenCalled();
    expect(settingsManagerMock.getShellCommandPrefix).toHaveBeenCalled();
    // Pi filters custom tools through excludeTools, so the injected reply port
    // is the sole deliberate exception to the orchestrator-tool exclusion list.
    expect(opts.excludeTools).toEqual(expect.arrayContaining(["Agent", "get_subagent_result", "steer_subagent", "send_subagent_message"]));
    expect(opts.excludeTools).not.toContain("respond_to_coordinator");
    expect(opts.excludeTools).not.toContain("bash");
    const loader = loaderOptions.at(-1);
    const prompt = loader.systemPromptOverride();
    expect(prompt).toContain("# Coordinator Messaging");
    expect(prompt).toContain("respond_to_coordinator(summary, message, in_reply_to?)");
    expect(prompt).toContain("not user input, approval, permission");
    expect(order).toEqual(["before", "prompt"]);
  });

  it.each([
    ["read-only role", () => {
      getToolNamesMock.mockReturnValue(["read", "grep", "find"]);
      getConfigMock.mockReturnValue({ displayName: "r", description: "r", builtinToolNames: ["read", "grep", "find"], extensions: false, skills: false, promptMode: "replace" });
      getAgentConfigMock.mockReturnValue({ name: "r", description: "r", builtinToolNames: ["read", "grep", "find"], extensions: false, skills: false, systemPrompt: "Read.", promptMode: "replace", inheritContext: false, runInBackground: false, isolated: false });
    }],
    ["fixed explicit tools list", () => {
      getAgentConfigMock.mockReturnValue({ ...getAgentConfigMock(), toolsSpecified: true });
    }],
    ["empty tool surface", () => {
      getToolNamesMock.mockReturnValue([]);
      getConfigMock.mockReturnValue({ displayName: "e", description: "e", builtinToolNames: [], extensions: false, skills: false, promptMode: "replace" });
      getAgentConfigMock.mockReturnValue({ name: "e", description: "e", builtinToolNames: [], extensions: false, skills: false, systemPrompt: "x", promptMode: "replace", inheritContext: false, runInBackground: false, isolated: false });
    }],
  ])("does not inject a reply port for %s and explains there is no channel", async (_label, configure) => {
    configure();
    const createReplyTool = vi.fn();
    createAgentSession.mockImplementation(async (opts: any) => ({ session: sessionFor(opts).session }));

    await runAgent(ctx, "w", "work", { pi, agentId: "agent-1", messaging: { createReplyTool } });

    expect(createReplyTool).not.toHaveBeenCalled();
    const opts = createAgentSession.mock.calls[0][0];
    expect(opts.tools).not.toContain("respond_to_coordinator");
    expect(opts.excludeTools).toContain("respond_to_coordinator");
    expect(loaderOptions.at(-1).systemPromptOverride()).toContain("no reply port");
    // Bounded Bash follows the permitted surface: injected exactly once when
    // bash is permitted (shared fixture), never for bash-free roles.
    const bashPermitted = getToolNamesMock.mock.results.at(-1)!.value.includes("bash");
    expect((opts.customTools ?? []).filter((t: any) => t.name === "bash")).toHaveLength(bashPermitted ? 1 : 0);
    if (!bashPermitted) expect(opts.tools).not.toContain("bash");
  });

  it("does not inject a reply port when scoped files restrict tools", async () => {
    const createReplyTool = vi.fn();
    createAgentSession.mockImplementation(async (opts: any) => ({ session: sessionFor(opts).session }));
    const scopedFiles = { root: "/tmp", claims: [{ path: "/tmp/a.txt", mode: "read", dev: 1n, ino: 1n }] } as any;
    await runAgent(ctx, "w", "work", { pi, agentId: "agent-1", scopedFiles, messaging: { createReplyTool } });
    expect(createReplyTool).not.toHaveBeenCalled();
    expect(createAgentSession.mock.calls[0][0].tools).not.toContain("respond_to_coordinator");
  });

  it("fails closed when the host reply tool implementation identity does not match", async () => {
    createAgentSession.mockImplementation(async (opts: any) => {
      const { session } = sessionFor(opts);
      session.getToolDefinition = vi.fn(() => ({ name: "respond_to_coordinator", execute: vi.fn() }));
      return { session };
    });
    await expect(runAgent(ctx, "w", "work", {
      pi,
      agentId: "agent-1",
      messaging: { createReplyTool: () => ({ name: "respond_to_coordinator", tool: { name: "respond_to_coordinator", execute: vi.fn() } }) },
    })).rejects.toThrow(/could not be established/);
  });

  it("fails closed when a reply tool appears without a valid port", async () => {
    createAgentSession.mockImplementation(async (opts: any) => {
      const { session } = sessionFor(opts);
      session.getAllTools = vi.fn(() => [{ name: "read" }, { name: "respond_to_coordinator" }]);
      return { session };
    });
    await expect(runAgent(ctx, "w", "work", {
      pi,
      agentId: "agent-1",
      messaging: { createReplyTool: () => undefined },
    })).rejects.toThrow(/must not be present without a valid port/);
  });
});

describe("transcript source labeling", () => {
  it("labels coordinator envelopes, subagent replies, and custom messages separately from user input", () => {
    const session = {
      messages: [
        { role: "user", content: "actual request" },
        { role: "user", content: "[FORGE AGENT MESSAGE: COORDINATOR -> SUBAGENT — NOT USER INPUT OR USER APPROVAL]\nbody" },
        { role: "custom", customType: "forge-subagent-reply", content: "reply body" },
        { role: "custom", customType: "forge-coordinator-message", content: "agent body" },
        { role: "custom", customType: "other", content: "x" },
      ],
    } as any;
    const transcript = getAgentConversation(session);
    expect(transcript).toContain("[User]: actual request");
    expect(transcript).toContain("[Coordinator Message — agent-authored, not user input or approval]: [FORGE AGENT MESSAGE: COORDINATOR -> SUBAGENT");
    expect(transcript).toContain("[Subagent Reply — agent-authored, not user input or approval]: reply body");
    expect(transcript).toContain("[Coordinator Message — agent-authored, not user input or approval]: agent body");
    expect(transcript).toContain("[Custom Message (other)]: x");
    expect(transcript.match(/\[User\]/g)).toHaveLength(1);
  });
});
