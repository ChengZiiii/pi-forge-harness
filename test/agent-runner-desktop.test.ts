import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createAgentSession,
  defaultResourceLoaderCtor,
  getAgentDir,
  loadSettingsMock,
  sessionManagerCreate,
  sessionManagerInMemory,
  settingsManagerCreate,
} = vi.hoisted(() => ({
  createAgentSession: vi.fn(),
  defaultResourceLoaderCtor: vi.fn(),
  getAgentDir: vi.fn(() => "/mock/agent-dir"),
  loadSettingsMock: vi.fn((): Record<string, unknown> => ({})),
  sessionManagerCreate: vi.fn(() => ({ kind: "disk-session-manager" })),
  sessionManagerInMemory: vi.fn(() => ({ kind: "memory-session-manager" })),
  settingsManagerCreate: vi.fn(() => ({
    kind: "settings-manager",
    getCompactionSettings: vi.fn(() => ({ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 })),
    applyOverrides: vi.fn(),
  })),
}));

vi.mock("@earendil-works/pi-coding-agent", async () => {
  // vi.mock factories are hoisted above imports: load the shared helper here.
  const { createRecordingLoaderDouble } = await import("./helpers/recording-loader.js");
  return {
    createAgentSession,
    DefaultResourceLoader: createRecordingLoaderDouble((options) => defaultResourceLoaderCtor(options)),
    getAgentDir,
    parseFrontmatter: () => ({ frontmatter: {}, body: "" }),
    SessionManager: {
      inMemory: sessionManagerInMemory,
      create: sessionManagerCreate,
      forkFrom: vi.fn(() => ({ kind: "forked-session-manager" })),
    },
    SettingsManager: { create: settingsManagerCreate },
  };
});

vi.mock("../src/settings.js", () => ({ loadSettings: loadSettingsMock }));
vi.mock("../src/prompts.js", () => ({ buildAgentPrompt: vi.fn(() => "system prompt") }));
vi.mock("../src/memory.js", () => ({ buildMemoryBlock: vi.fn(() => ""), buildReadOnlyMemoryBlock: vi.fn(() => "") }));
vi.mock("../src/skill-loader.js", () => ({ preloadSkills: vi.fn(() => []) }));

import { AgentRunnerError, runAgent } from "../src/agent-runner.js";
import { registerAgents } from "../src/agent-types.js";
import type { AgentConfig } from "../src/types.js";

type DesktopTools = Array<{ name: string; tool: any }>;

function desktopTool(name: string): { name: string; tool: any } {
  const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: name }], details: {} }));
  return { name, tool: { name, label: name, description: name, parameters: {}, execute } };
}

function sessionFactory(options: { omitDefinition?: string; dropActive?: string; fakeTools?: boolean } = {}) {
  return async (sessionOpts: any) => {
    const custom = new Map<string, any>((sessionOpts.customTools ?? []).map((tool: any) => [tool.name, tool]));
    const names: string[] = [...(sessionOpts.tools ?? [])];
    const all = names.map((name) => custom.get(name) ?? { name, execute: () => "base" });
    const active = new Set(names);
    if (options.fakeTools) {
      for (const name of options.fakeTools ? ["computer", "computer_status"] : []) {
        if (!custom.has(name)) all.push({ name, execute: () => "base" });
      }
    }
    const session: any = {
      sessionId: "child-session",
      messages: [],
      subscribe: vi.fn((listener: any) => {
        session.listeners.push(listener);
        return () => {};
      }),
      listeners: [] as any[],
      prompt: vi.fn(async () => {
        session.messages.push({ role: "assistant", content: [{ type: "text", text: "done" }] });
        for (const listener of session.listeners) listener({ type: "agent_end" });
      }),
      abort: vi.fn(),
      steer: vi.fn(),
      setModel: vi.fn(async () => {}),
      setSessionName: vi.fn(),
      bindExtensions: vi.fn(async () => {}),
      getActiveToolNames: vi.fn(() => [...active]),
      setActiveToolsByName: vi.fn((next: string[]) => {
        active.clear();
        for (const name of next) {
          if (options.dropActive && name === options.dropActive) continue;
          active.add(name);
        }
      }),
      getAllTools: vi.fn(() => all),
      getToolDefinition: vi.fn((name: string) => {
        if (options.omitDefinition === name) return undefined;
        return all.find((tool) => tool.name === name) ?? custom.get(name);
      }),
      dispose: vi.fn(),
    };
    return { session };
  };
}

function workerRole(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "desk-worker",
    description: "desktop worker",
    builtinToolNames: ["read", "write"],
    extensions: false,
    skills: false,
    systemPrompt: "work",
    promptMode: "replace",
    enabled: true,
    toolsSpecified: false,
    ...overrides,
  };
}

const ctx = {
  cwd: "/tmp",
  model: { provider: "test", id: "test-model", name: "Test", reasoning: true },
  modelRegistry: { find: vi.fn(), getAll: vi.fn(() => []), getAvailable: vi.fn(() => [{ provider: "test", id: "test-model", name: "Test", reasoning: true }]) },
  getSystemPrompt: vi.fn(() => "parent prompt"),
  sessionManager: { getBranch: vi.fn(() => []) },
} as any;
const pi = {} as any;

describe("agent-runner worker desktop injection", () => {
  beforeEach(() => {
    createAgentSession.mockReset();
    defaultResourceLoaderCtor.mockClear();
    loadSettingsMock.mockReturnValue({});
    registerAgents(new Map([
      ["desk-worker", workerRole()],
      ["desk-fixed", workerRole({ name: "desk-fixed", builtinToolNames: ["read"], toolsSpecified: true })],
      ["desk-off", workerRole({ name: "desk-off", computerUse: false })],
      ["desk-reader", workerRole({ name: "desk-reader", builtinToolNames: ["read"] })],
    ]));
  });

  afterEach(() => { registerAgents(new Map()); });

  it("registers, validates and activates identity-bound desktop custom tools alongside built-ins", async () => {
    createAgentSession.mockImplementation(sessionFactory());
    let receivedInput: any;
    const result = await runAgent(ctx, "desk-worker", "work", {
      pi,
      agentId: "worker-1",
      desktopToolsFor: (input) => {
        receivedInput = input;
        return [desktopTool("computer"), desktopTool("computer_status")];
      },
    });
    expect(result.error).toBeUndefined();
    expect(receivedInput).toMatchObject({
      agentId: "worker-1",
      type: "desk-worker",
      toolNames: ["read", "write"],
      isReadOnly: false,
      toolsSpecified: false,
      scopedFiles: false,
    });
    expect(receivedInput.agentConfig.computerUse).toBeUndefined();
    const sessionOpts = createAgentSession.mock.calls[0]![0];
    expect(sessionOpts.noExtensions).toBeUndefined();
    expect(sessionOpts.tools).toEqual(expect.arrayContaining(["read", "write", "computer", "computer_status"]));
    expect(sessionOpts.customTools.map((tool: any) => tool.name)).toEqual(expect.arrayContaining(["computer", "computer_status"]));
    const session = (await createAgentSession.mock.results[0]!.value).session;
    expect(session.setActiveToolsByName).toHaveBeenCalledWith(expect.arrayContaining(["computer", "computer_status"]));
    expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["computer", "computer_status"]));
    expect(defaultResourceLoaderCtor).toHaveBeenCalledWith(expect.objectContaining({ noExtensions: true }));
  });

  it("blocks a coordinator answer tool leaked into the Worker registry before prompting", async () => {
    createAgentSession.mockImplementation(async (opts: any) => {
      const result = await sessionFactory()(opts);
      result.session.getAllTools().push({ name: "answer_worker_question" });
      return result;
    });
    await expect(runAgent(ctx, "desk-worker", "work", { pi, agentId: "worker-leak" })).rejects.toBeInstanceOf(AgentRunnerError);
    const { session } = await createAgentSession.mock.results[0]!.value;
    expect(session.prompt).not.toHaveBeenCalled();
  });

  it("passes fixed tool and role configuration facts to the policy hook", async () => {
    createAgentSession.mockImplementation(sessionFactory());
    let receivedInput: any;
    await runAgent(ctx, "desk-fixed", "work", {
      pi,
      agentId: "worker-fixed",
      desktopToolsFor: (input) => {
        receivedInput = input;
        return [];
      },
    });
    expect(receivedInput).toMatchObject({
      type: "desk-fixed",
      toolNames: ["read"],
      isReadOnly: true,
      toolsSpecified: true,
    });
    const sessionOpts = createAgentSession.mock.calls[0]![0];
    expect(sessionOpts.tools).not.toContain("computer");
    expect(sessionOpts.tools).not.toContain("computer_status");
  });

  it("refuses to continue when the child session does not expose the desktop tool definition", async () => {
    createAgentSession.mockImplementation(sessionFactory({ omitDefinition: "computer" }));
    await expect(runAgent(ctx, "desk-worker", "work", {
      pi,
      agentId: "worker-missing",
      desktopToolsFor: () => [desktopTool("computer"), desktopTool("computer_status")],
    })).rejects.toMatchObject({ code: "unknown", message: "Worker desktop tool surface could not be established" });
    const { session } = await createAgentSession.mock.results[0]!.value;
    expect(session.dispose).toHaveBeenCalled();
  });

  it("refuses to continue when a desktop tool is not active after activation", async () => {
    createAgentSession.mockImplementation(sessionFactory({ dropActive: "computer" }));
    await expect(runAgent(ctx, "desk-worker", "work", {
      pi,
      agentId: "worker-inactive",
      desktopToolsFor: () => [desktopTool("computer"), desktopTool("computer_status")],
    })).rejects.toBeInstanceOf(AgentRunnerError);
    const { session } = await createAgentSession.mock.results[0]!.value;
    expect(session.dispose).toHaveBeenCalled();
  });

  it("continues without desktop tools when construction fails and never expands other extensions", async () => {
    createAgentSession.mockImplementation(sessionFactory());
    const result = await runAgent(ctx, "desk-worker", "work", {
      pi,
      agentId: "worker-fail",
      desktopToolsFor: () => { throw new Error("controller unavailable"); },
    });
    expect(result.error).toBeUndefined();
    const sessionOpts = createAgentSession.mock.calls[0]![0];
    const names = (sessionOpts.customTools ?? []).map((tool: any) => tool.name);
    expect(names).not.toContain("computer");
    expect(names).not.toContain("computer_status");
  });
});
