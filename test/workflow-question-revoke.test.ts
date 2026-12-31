import { it, expect, vi } from "vitest";
import { CoordinatorMessaging } from "../src/messaging/service.js";
import { canonicalClaimPath } from "../src/forge/ledger.js";

vi.mock("../src/current-trust.js", () => ({ currentTrust: (ctx: any) => ctx.isProjectTrusted() }));

it.each(["parent trust", "child trust", "cancel"])("settles %s before a racing answer without depending on a list query", async reason => {
  const service = new CoordinatorMessaging();
  let parent = true, child = true, active = ["read"];
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "parent" }, isProjectTrusted: () => parent,
    isIdle: () => false, hasPendingMessages: () => false };
  const sendMessage = vi.fn();
  const record = { id: "worker", type: "general-purpose", status: "running", startedAt: Date.now() } as any;
  const manager = { getRecord: () => record, ownsAgent: () => true, spawn: vi.fn() };
  service.attach({ ctx, manager, ledger: { reconcileMessages: vi.fn(), unresolvedMessagesForTarget: () => [] }, projectRoot: canonicalClaimPath(ctx.cwd), sessionId: "parent", runId: "run", generation: 1,
    trustedProject: true, epoch: 1, isCurrent: () => true, isReady: () => true, isDispatchAllowed: () => true, getMode: () => "normal",
    pi: { sendMessage, getActiveTools: () => active, setActiveTools: (tools: string[]) => { active = tools; } } } as any);
  service.registerSpawn(record, { origin: "agent", isBackground: true, attempt: 1 }, "task");
  const session = { sessionId: "child", subscribe: () => () => {}, sendCustomMessage: vi.fn() } as any;
  service.onSessionCreated("worker", session);
  const ask = service.createAskCoordinatorTool({ agentId: "worker", type: record.type, toolNames: ["read", "write"],
    deniedTools: [], isReadOnly: false, scopedFiles: false, toolsSpecified: false })!.tool;
  await service.onBeforePrompt("worker", session);
  const result = ask.execute("call", { question: "blocked?" }, undefined, undefined,
    { cwd: ctx.cwd, sessionManager: { getSessionId: () => "child" }, isProjectTrusted: () => child });
  await new Promise(resolve => setImmediate(resolve));
  expect(sendMessage).toHaveBeenCalledTimes(1);
  const id = sendMessage.mock.calls[0]![0].details.questionId;
  if (reason === "cancel") service.onStopping("worker");
  if (reason === "parent trust") parent = false;
  if (reason === "child trust") child = false;
  service.revalidateQuestions();
  parent = child = true;
  expect(service.answerWorkerQuestion(id, "late", ctx).accepted).toBe(false);
  expect((await result).details.status).toBe("cancelled");
  expect(active).toEqual(["read"]);
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(manager.spawn).not.toHaveBeenCalled();
});
