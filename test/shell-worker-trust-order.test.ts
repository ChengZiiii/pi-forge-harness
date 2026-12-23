import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CreateAgentSessionOptions, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const { create, role } = vi.hoisted(() => ({
  create: vi.fn(),
  role: {
    name: "bash-worker",
    builtinToolNames: ["read", "write", "bash"],
    disallowedTools: [] as string[],
    extensions: false,
    skills: false,
  },
}));

vi.mock("@earendil-works/pi-coding-agent", async original => {
  const { createRecordingLoaderDouble } = await import("./helpers/recording-loader.js");
  const sdk = await original<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...sdk,
    createAgentSession: create,
    DefaultResourceLoader: createRecordingLoaderDouble(),
    SessionManager: { inMemory: () => ({}), create: () => ({}) },
    SettingsManager: { create: () => sdk.SettingsManager.inMemory() },
  };
});
vi.mock("../src/settings.js", () => ({ loadSettings: () => ({}) }));
vi.mock("../src/prompts.js", () => ({ buildAgentPrompt: () => "test" }));
vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(), cleanupWorktree: vi.fn(() => ({ hasChanges: false })), pruneWorktrees: vi.fn(),
}));
vi.mock("../src/agent-types.js", () => ({
  getAllTypes: () => ["bash-worker"],
  getAgentConfig: (name: string) => name === "bash-worker" ? role : undefined,
  getConfig: (name: string) => name === "bash-worker" ? role : undefined,
  isValidType: (type: string) => type === "bash-worker",
  getToolNamesForType: () => role.builtinToolNames,
  getMemoryToolNames: () => [],
  getReadOnlyMemoryToolNames: () => [],
}));

import { AgentManager } from "../src/agent-manager.js";
import { ForgeLedger } from "../src/forge/ledger.js";

function context(cwd: string): ExtensionContext {
  const model = { provider: "test", id: "test-model", name: "Test Model", reasoning: true };
  return {
    cwd, model, getSystemPrompt: () => "test",
    sessionManager: { getBranch: () => [], getSessionId: () => "main-session", getSessionFile: () => undefined },
    modelRegistry: { getAll: () => [model], getAvailable: () => [model], find: () => model },
  } as unknown as ExtensionContext;
}

function piStub(): ExtensionAPI {
  return {
    on: () => () => {},
    getAllTools: () => [],
    getActiveTools: () => ["read", "write", "bash"],
    getSettings: () => ({}),
    getThinkingLevel: () => undefined,
  } as unknown as ExtensionAPI;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.mocked(create).mockReset();
  for (const cleanup of cleanups.splice(0)) {
    try { cleanup(); } catch { /* ignore */ }
  }
});

describe("SDK event -> manager -> ledger ordering", () => {
  async function runCase(options: { emitEnd: boolean }) {
    const dir = mkdtempSync(path.join(tmpdir(), "forge-sdk-manager-"));
    const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
    ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
    const generation = ledger.acquireControl("r", "owner");
    const manager = new AgentManager();
    manager.setPersistence(ledger, "r", generation);
    cleanups.push(() => {
      manager.dispose();
      ledger.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const order: string[] = [];
    let runnerResolved = false;

    const observe = (manager as any).observeTrustedBashSettlement.bind(manager);
    (manager as any).observeTrustedBashSettlement = (id: string, d: any, evidence: any) => {
      order.push("manager:settlement");
      return observe(id, d, evidence);
    };
    const confirm = ledger.confirmStopped.bind(ledger);
    (ledger as any).confirmStopped = (...args: any[]) => {
      order.push("ledger:confirm");
      return (confirm as any)(...args);
    };

    create.mockImplementationOnce(async (opts: CreateAgentSessionOptions) => {
      const active = role.builtinToolNames;
      const listeners: Array<(event: any) => void> = [];
      const session: any = {
        sessionId: "worker-session",
        messages: [],
        subscribe: (listener: (event: any) => void) => { listeners.push(listener); return () => {}; },
        abort: vi.fn(),
        steer: vi.fn(),
        prompt: vi.fn(async () => {
          if (runnerResolved) throw new Error("tool execution must not run after runAgent resolves");
          const bash = opts.customTools?.find(tool => tool.name === "bash");
          expect(bash).toBeDefined();
          const toolCtx = {
            ...context(dir),
            sessionManager: { getBranch: () => [], getSessionId: () => "worker-session", getSessionFile: () => undefined },
          } as unknown as ExtensionContext;
          order.push("sdk:emit:start");
          for (const listener of [...listeners]) {
            listener({ type: "tool_execution_start", toolCallId: "call-order", toolName: "bash", args: { command: "printf ordered" } });
          }
          order.push("execute:begin");
          const result = await bash!.execute("call-order", { command: "printf ordered" }, undefined, undefined, toolCtx);
          order.push("execute:end");
          expect(result.isError).not.toBe(true);
          if (options.emitEnd) {
            order.push("sdk:emit:end");
            for (const listener of [...listeners]) {
              listener({ type: "tool_execution_end", toolCallId: "call-order", toolName: "bash", result, isError: false });
            }
          }
        }),
        dispose: vi.fn(),
        getAllTools: () => active.map(name => ({ name })),
        getActiveToolNames: () => active,
        getToolDefinition: (name: string) => opts.customTools?.find(tool => tool.name === name),
        setActiveToolsByName() {}, setSessionName() {}, bindExtensions: async () => {},
      };
      return { session };
    });

    const id = manager.spawn(piStub(), context(dir), "bash-worker", "work", {
      description: "work",
      onToolActivity: activity => order.push(`manager:${activity.type}:${activity.toolName}:${activity.toolCallId}`),
    });
    await manager.getRecord(id)!.promise;
    runnerResolved = true;
    order.push("test:resolved");
    return { attempt: ledger.getAttempt(id), order };
  }

  it("confirms ledger stop after complete SDK start -> execute -> end ordering when the root exit settlement is observed", async () => {
    // Root exit is observed and bound to the exact attempt/toolCallId, so the
    // attempt may settle even though arbitrary Bash claims no whole-tree proof
    // (treeProof remains "none"). The settlement is forwarded before the SDK
    // end event and only complete ordering confirms the ledger stop.
    const { attempt, order } = await runCase({ emitEnd: true });
    expect(attempt.stopped).toBe(1);
    expect(order).toEqual([
      "sdk:emit:start", "manager:start:bash:call-order",
      "execute:begin", "manager:settlement", "execute:end",
      "sdk:emit:end", "manager:end:bash:call-order",
      "ledger:confirm", "test:resolved",
    ]);
    expect(order).not.toContain("Unbounded or external tool observed: bash");
  });

  it("retains protection when the SDK end event never arrives before runAgent resolves", async () => {
    const { attempt, order } = await runCase({ emitEnd: false });
    expect(attempt.stopped).toBe(0);
    expect(String(attempt.observation_reason)).toMatch(/Tool calls still active: call-order/);
    expect(order).not.toContain("ledger:confirm");
    expect(order).not.toContain("manager:end:bash:call-order");
  });
});
