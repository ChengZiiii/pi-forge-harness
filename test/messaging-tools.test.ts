import { describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-coding-agent", () => ({ defineTool: (def: any) => def }));
vi.mock("@sinclair/typebox", () => ({
  Type: {
    Object: (schema: any) => schema,
    String: (opts?: any) => ({ type: "string", ...opts }),
    Boolean: (opts?: any) => ({ type: "boolean", ...opts }),
    Optional: (type: any) => ({ ...type, optional: true }),
  },
}));
vi.mock("../src/agent-runner.js", () => ({ getAgentConversation: vi.fn() }));
vi.mock("../src/tool-result-helpers.js", () => ({
  formatLifetimeTokens: vi.fn(() => ""),
  textResult: (msg: string, details?: any) => ({ content: [{ type: "text" as const, text: msg }], details }),
}));
vi.mock("../src/ui/agent-format.js", () => ({ formatDuration: vi.fn(() => "1s"), getDisplayName: vi.fn(() => "x") }));
vi.mock("../src/usage.js", () => ({ getSessionContextPercent: vi.fn(() => 0) }));

import { createSendMessageTool } from "../src/tools/send-message.js";
import { createGetResultTool } from "../src/tools/get-result.js";

function baseCtx(overrides: any = {}) {
  return {
    pi: { events: { emit: vi.fn() } },
    manager: {
      getRecord: vi.fn(),
      recoveredResult: vi.fn(() => undefined),
      delivery: vi.fn(() => undefined),
      getMaxConcurrent: vi.fn(() => 4),
      getSessionUsage: vi.fn(() => ({ spawnedAgents: 0, totalTurns: 0 })),
      getSessionMaxSpawns: vi.fn(() => 0),
      getSessionMaxTurns: vi.fn(() => 0),
      ownsAgent: vi.fn(() => true),
    },
    liveWidgets: { setUICtx: vi.fn(), ensureTimer: vi.fn(), debouncedUpdate: vi.fn(), update: vi.fn(), markFinished: vi.fn(), onTurnStart: vi.fn(), bind: vi.fn(), dispose: vi.fn() },
    agentActivity: new Map(),
    batchOrchestrator: {} as any,
    scheduler: {} as any,
    swarmJoin: {} as any,
    hookRegistry: { dispatch: vi.fn().mockResolvedValue(undefined) },
    sendIndividualNudge: vi.fn(),
    cancelNudge: vi.fn(),
    scheduleNudge: vi.fn(),
    ...overrides,
  } as any;
}

const receipt = {
  status: "accepted" as const,
  messageId: "m1",
  agentId: "a1",
  direction: "down" as const,
  seq: 2,
  delivery: "steered" as const,
  phase: "submitted" as const,
};

describe("createSendMessageTool", () => {
  it("exposes the exact four-parameter contract and a non-user warning", () => {
    const tool = createSendMessageTool(baseCtx());
    expect(tool.name).toBe("send_subagent_message");
    expect(Object.keys(tool.parameters).sort()).toEqual(["agent_id", "message", "resume_if_ended", "summary"]);
    expect(tool.description).toContain("NOT user input");
    expect(tool.description).toContain("resume_if_ended");
    expect(tool.description).toContain("get_subagent_result(agent_id, message_id)");
  });

  it("returns a structured rejected receipt without messaging service", async () => {
    const tool = createSendMessageTool(baseCtx());
    const result = await tool.execute("call-1", { agent_id: "a1", summary: "s", message: "m" }, undefined, undefined, {} as any);
    expect(result.details).toMatchObject({ status: "rejected", forgeMessageReceipt: true, direction: "down" });
    expect(result.content[0].text).toContain("Message rejected");
  });

  it("delegates to the coordinator service with trusted identities and returns its receipt", async () => {
    const sendTool = vi.fn(async () => receipt);
    const ctx = baseCtx({ messaging: { sendTool } });
    const tool = createSendMessageTool(ctx);
    const hostCtx = { cwd: "/w", sessionManager: { getSessionId: () => "p" } };
    const result = await tool.execute("call-1", { agent_id: "a1", summary: "s", message: "m", resume_if_ended: false }, undefined, undefined, hostCtx as any);
    expect(sendTool).toHaveBeenCalledWith({ agent_id: "a1", summary: "s", message: "m", resume_if_ended: false }, "call-1", hostCtx);
    expect(result.details).toEqual({ ...receipt, forgeMessageReceipt: true });
    expect(result.content[0].text).toContain("Message accepted: m1");
    expect(result.content[0].text).toContain("delivery=steered (route, not read confirmation)");
  });
});

describe("get_subagent_result message receipt branch", () => {
  it("rejects mixing message_id with wait or verbose, including explicit false", async () => {
    const queryMessage = vi.fn();
    const tool = createGetResultTool(baseCtx({ messaging: { queryMessage } }));
    for (const extra of [{ wait: true }, { wait: false }, { verbose: true }, { verbose: false }]) {
      const result = await tool.execute("call-1", { agent_id: "a1", message_id: "m1", ...extra }, undefined, undefined, {} as any);
      expect(result.content[0].text).toContain("mutually exclusive");
    }
    expect(queryMessage).not.toHaveBeenCalled();
  });

  it("rejects blank ids without querying", async () => {
    const queryMessage = vi.fn();
    const tool = createGetResultTool(baseCtx({ messaging: { queryMessage } }));
    for (const params of [{ agent_id: " ", message_id: "m1" }, { agent_id: "a1", message_id: "" }]) {
      const result = await tool.execute("call-1", params, undefined, undefined, {} as any);
      expect(result.content[0].text).toContain("non-empty");
    }
    expect(queryMessage).not.toHaveBeenCalled();
  });

  it("queries read-only without touching wait/consumption/nudges/result delivery", async () => {
    const queryMessage = vi.fn(() => ({ ...receipt, successorAgentId: "a2" }));
    const ctx = baseCtx({ messaging: { queryMessage } });
    const hostCtx = { sessionManager: { getSessionId: () => "p" } };
    const tool = createGetResultTool(ctx);
    const result = await tool.execute("call-2", { agent_id: "a1", message_id: "m1" }, undefined, undefined, hostCtx as any);
    expect(queryMessage).toHaveBeenCalledWith("a1", "m1", hostCtx);
    expect(result.details).toMatchObject({ status: "accepted", messageId: "m1", successorAgentId: "a2", forgeMessageReceipt: true });
    expect(result.details.forgeReceipt).toBeUndefined();
    expect(result.content[0].text).toContain("successor=a2");
    expect(ctx.manager.getRecord).not.toHaveBeenCalled();
    expect(ctx.manager.recoveredResult).not.toHaveBeenCalled();
    expect(ctx.manager.delivery).not.toHaveBeenCalled();
    expect(ctx.cancelNudge).not.toHaveBeenCalled();
    expect(ctx.sendIndividualNudge).not.toHaveBeenCalled();
    expect(ctx.scheduleNudge).not.toHaveBeenCalled();
  });

  it("uses the same unavailable response for missing or unauthorized receipts", async () => {
    const tool = createGetResultTool(baseCtx({ messaging: { queryMessage: vi.fn(() => undefined) } }));
    const result = await tool.execute("call-3", { agent_id: "other", message_id: "m1" }, undefined, undefined, {} as any);
    expect(result.content[0].text).toBe("Message not found or unavailable for this session.");
    expect(result.details).toBeUndefined();
  });

  it("denies ordinary result reads when the current host context does not own the agent", async () => {
    const ctx = baseCtx();
    ctx.manager.getRecord.mockReturnValue({ id: "a1", status: "completed", result: "secret sibling result" });
    ctx.manager.ownsAgent.mockReturnValue(false);
    const tool = createGetResultTool(ctx);
    const result = await tool.execute("call-4", { agent_id: "a1" }, undefined, undefined, { sessionManager: { getSessionId: () => "other" } } as any);
    expect(result.content[0].text).toMatch(/Agent not found/);
    expect(result.content[0].text).not.toContain("secret sibling result");
  });
});
