import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonicalClaimPath, ForgeLedger } from "../src/forge/ledger.js";
import { CoordinatorMessaging } from "../src/messaging/service.js";
import { WorkerQuestionBroker } from "../src/messaging/worker-questions.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "forge-worker-question-"));
  dirs.push(dir);
  const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
  ledger.createRun({ runId: "run", project: dir, parentSession: "parent" });
  const generation = ledger.acquireControl("run", "owner");
  const records = new Map<string, any>();
  const sessions = new Map<string, any>();
  let active = ["read"];
  const pi = { getActiveTools: () => active, setActiveTools: (tools: string[]) => { active = tools; }, sendMessage: vi.fn(() => undefined) } as any;
  const flags = { current: true, ready: true, dispatch: true, mode: "normal" };
  const parentCtx: any = {
    cwd: dir,
    sessionManager: { getSessionId: () => "parent" },
    isProjectTrusted: () => true,
    isIdle: () => false,
    hasPendingMessages: () => false,
  };
  const manager: any = {
    getRecord: (id: string) => records.get(id),
    ownsAgent: () => true,
    spawn: vi.fn(),
  };
  const messaging = new CoordinatorMessaging();
  messaging.attach({
    pi, ctx: parentCtx, sessionId: "parent", projectRoot: canonicalClaimPath(dir), trustedProject: true,
    runId: "run", generation, epoch: 1, ledger, manager,
    isCurrent: () => flags.current, isReady: () => flags.ready,
    isDispatchAllowed: () => flags.dispatch, getMode: () => flags.mode,
  });
  function addWorker(id: string, childSessionId: string) {
    const record: any = { id, type: "general-purpose", status: "running", startedAt: Date.now() };
    records.set(id, record);
    messaging.registerSpawn(record, { origin: "agent", isBackground: true, attempt: 1 }, "task");
    const listeners = new Set<(event: any) => void>();
    const session: any = {
      sessionId: childSessionId,
      sendCustomMessage: vi.fn(async () => undefined),
      subscribe: (listener: (event: any) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    };
    sessions.set(id, session);
    messaging.onSessionCreated(id, session);
    return { record, session, childCtx: { cwd: dir, sessionManager: { getSessionId: () => childSessionId }, isProjectTrusted: () => true } };
  }
  return { dir, ledger, generation, records, sessions, pi, flags, parentCtx, messaging, addWorker };
}

const eligibility = (agentId: string) => ({
  agentId,
  type: "general-purpose",
  toolNames: ["read", "write"],
  deniedTools: [],
  isReadOnly: false,
  scopedFiles: false,
  toolsSpecified: false,
});

function tick() { return new Promise<void>(resolve => setImmediate(resolve)); }

describe("WorkerQuestionBroker", () => {
  const scope = { sessionId: "parent", runId: "run", generation: 1, agentId: "worker", attempt: 1, childSessionId: "child" };

  it("correlates concurrent answers by ID and rejects duplicate/stale answers", async () => {
    const broker = new WorkerQuestionBroker();
    const delivered: string[] = [];
    const one = broker.ask(scope, "call-1", { question: "first" }, undefined, q => { delivered.push(q.questionId); });
    const two = broker.ask(scope, "call-2", { question: "second" }, undefined, q => { delivered.push(q.questionId); });
    await tick();
    expect(delivered).toHaveLength(2);
    expect(broker.answer(delivered[1]!, "answer two")).toBe(true);
    expect(await two).toEqual({ questionId: delivered[1], answer: "answer two" });
    expect(broker.has(delivered[0]!)).toBe(true);
    expect(broker.answer(delivered[1]!, "duplicate")).toBe(false);
    expect(broker.answer("forged-id", "forged")).toBe(false);
    expect(broker.answer(delivered[0]!, "answer one")).toBe(true);
    expect((await one).answer).toBe("answer one");
    expect(broker.list("parent", "run", 1)).toEqual([]);
  });

  it("caps distinct questions, dedupes the same call, and rejects changed call reuse", async () => {
    const broker = new WorkerQuestionBroker();
    const delivered: string[] = [];
    const notify = (q: { questionId: string }) => { delivered.push(q.questionId); };
    const first = broker.ask(scope, "same-call", { question: "one" }, undefined, notify);
    const duplicate = broker.ask(scope, "same-call", { question: "one" }, undefined, notify);
    expect(duplicate).toBe(first);
    await expect(broker.ask(scope, "same-call", { question: "changed" }, undefined, notify)).rejects.toThrow(/reused with different content/);
    const second = broker.ask(scope, "call-2", { question: "two" }, undefined, notify);
    const third = broker.ask(scope, "call-3", { question: "three" }, undefined, notify);
    await expect(broker.ask(scope, "call-4", { question: "four" }, undefined, notify)).rejects.toThrow(/limit reached/);
    await tick();
    for (const id of delivered) broker.answer(id, `answer for ${id}`);
    await expect(Promise.all([first, second, third])).resolves.toHaveLength(3);
  });

  it("keeps the per-attempt distinct-call limit after cancellation", async () => {
    const broker = new WorkerQuestionBroker();
    const firstController = new AbortController();
    const first = broker.ask(scope, "limit-call-1", { question: "first" }, firstController.signal, () => undefined);
    firstController.abort();
    await expect(first).rejects.toThrow(/cancelled/);

    const second = broker.ask(scope, "limit-call-2", { question: "second" }, undefined, () => undefined);
    await tick();
    broker.cancelAttempt(scope.agentId, scope.attempt, "attempt cancelled");
    await expect(second).rejects.toThrow(/attempt cancelled/);

    const third = broker.ask(scope, "limit-call-3", { question: "third" }, undefined, () => undefined);
    const [thirdQuestion] = broker.list(scope.sessionId, scope.runId, scope.generation);
    expect(thirdQuestion).toBeDefined();
    broker.cancel(thirdQuestion!.questionId, "attempt cancelled");
    await expect(third).rejects.toThrow(/attempt cancelled/);

    await expect(broker.ask(scope, "limit-call-4", { question: "fourth" }, undefined, () => undefined)).rejects.toThrow(/limit reached/);
  });

  it("uses AbortSignal for cancellation and never restores an old question", async () => {
    const broker = new WorkerQuestionBroker();
    const controller = new AbortController();
    const pending = broker.ask(scope, "cancel-call", { question: "cancel me" }, controller.signal, () => undefined);
    await tick();
    const [question] = broker.list("parent", "run", 1);
    expect(question).toBeDefined();
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/);
    expect(broker.answer(question!.questionId, "too late")).toBe(false);
    broker.cancelAll("restart");
    expect(broker.list("parent", "run", 1)).toEqual([]);
  });
});

describe("CoordinatorMessaging blocking questions", () => {
  it("removes a Pi allowlist reactivation after attach without changing other tools", () => {
    const s = setup();
    try {
      s.pi.setActiveTools(["read", "answer_worker_question", "Agent"]);
      s.messaging.hideIdleAnswerTool(s.parentCtx);
      expect(s.pi.getActiveTools()).toEqual(["read", "Agent"]);
    } finally { s.messaging.detach("test end"); s.ledger.close(); }
  });

  it("waits only the question tool, keeps ordinary messages separate, and answers two IDs out of order", async () => {
    const s = setup();
    try {
      const a = s.addWorker("worker-a", "child-a");
      const b = s.addWorker("worker-b", "child-b");
      await s.messaging.onBeforePrompt("worker-a", a.session);
      await s.messaging.onBeforePrompt("worker-b", b.session);
      const askA = s.messaging.createAskCoordinatorTool(eligibility("worker-a"))!.tool;
      const askB = s.messaging.createAskCoordinatorTool(eligibility("worker-b"))!.tool;
      const replyA = s.messaging.createReplyTool(eligibility("worker-a"))!.tool;
      expect(s.pi.getActiveTools()).toEqual(["read"]);
      const pendingA = askA.execute("q-call-a", { question: "Which API shape?", context: "type mismatch" }, undefined, undefined, a.childCtx);
      const pendingB = askB.execute("q-call-b", { question: "Which check is required?" }, undefined, undefined, b.childCtx);
      await tick();
      s.messaging.hideIdleAnswerTool(s.parentCtx);
      expect(s.pi.getActiveTools()).toEqual(["read", "answer_worker_question"]);
      const questions = s.messaging.listPendingWorkerQuestions(s.parentCtx);
      expect(questions.map(q => q.agentId).sort()).toEqual(["worker-a", "worker-b"]);
      const questionA = questions.find(q => q.agentId === "worker-a")!;
      const questionB = questions.find(q => q.agentId === "worker-b")!;
      expect(s.pi.sendMessage).toHaveBeenCalledTimes(2);
      const notification = s.pi.sendMessage.mock.calls.find(call => (call[0] as any).details.questionId === questionA.questionId)![0] as any;
      expect(notification.customType).toBe("forge-worker-question");
      expect(notification.content).toContain("NOT USER INPUT, APPROVAL, OR AUTHORIZATION");
      expect(notification.content).toContain("Question: ");

      await replyA.execute("progress-call", { summary: "progress", message: "still working" }, undefined, undefined, a.childCtx);
      expect(s.messaging.listPendingWorkerQuestions(s.parentCtx)).toHaveLength(2);
      const answer = s.messaging.createAnswerWorkerQuestionTool(s.parentCtx)!;
      const args = { question_id: questionB.questionId, answer: "Use the existing check." };
      expect((await answer.execute("cancelled", args, AbortSignal.abort(), undefined, s.parentCtx)).details.status).toBe("cancelled");
      expect((await answer.execute("forged", args, undefined, undefined, b.childCtx)).details.status).toBe("rejected");
      expect(s.messaging.listPendingWorkerQuestions(s.parentCtx)).toHaveLength(2);
      expect((await answer.execute("valid", args, undefined, undefined, s.parentCtx)).details.status).toBe("answered");
      expect((await pendingB).content[0]!.text).toBe("Use the existing check.");
      expect(s.pi.getActiveTools()).toEqual(["read", "answer_worker_question"]);
      s.pi.setActiveTools(["answer_worker_question"]);
      expect(s.messaging.answerWorkerQuestion(questionB.questionId, "second answer", s.parentCtx).accepted).toBe(false);
      expect(s.messaging.answerWorkerQuestion(questionA.questionId, "Use the current API.", s.parentCtx)).toEqual({ accepted: true });
      expect((await pendingA).content[0]!.text).toBe("Use the current API.");
      expect(s.pi.getActiveTools()).toEqual([]);
    } finally { s.messaging.detach("test end"); s.ledger.close(); }
  });

  it("does not strand the Worker when Pi filters out the coordinator answer tool", async () => {
    const s = setup();
    try {
      const worker = s.addWorker("worker", "child");
      await s.messaging.onBeforePrompt("worker", worker.session);
      const ask = s.messaging.createAskCoordinatorTool(eligibility("worker"))!.tool;
      s.pi.setActiveTools = vi.fn();
      const result = await ask.execute("filtered", { question: "blocked?" }, undefined, undefined, worker.childCtx);
      expect(result.details.status).toBe("cancelled");
      expect(s.pi.sendMessage).not.toHaveBeenCalled();
      expect(s.messaging.listPendingWorkerQuestions(s.parentCtx)).toEqual([]);
    } finally { s.messaging.detach("test end"); s.ledger.close(); }
  });

  it("rejects foreground, ineligible, forged, revoked, cancelled and post-restart question paths", async () => {
    const s = setup();
    try {
      const foreground = s.addWorker("foreground", "child-fg");
      foreground.record.status = "running";
      foreground.record.status = "running";
      s.messaging.registerSpawn(foreground.record, { origin: "agent", isBackground: false, attempt: 1 }, "foreground");
      const bg = s.addWorker("worker", "child-bg");
      const nested = s.addWorker("nested", "child-nested");
      nested.record.parentId = "parent-worker";
      s.messaging.registerSpawn(nested.record, { origin: "agent", isBackground: true, attempt: 1 }, "nested");
      await s.messaging.onBeforePrompt("foreground", foreground.session);
      await s.messaging.onBeforePrompt("worker", bg.session);
      const foregroundTool = s.messaging.createAskCoordinatorTool({ ...eligibility("foreground"), agentId: "foreground" });
      expect(foregroundTool).toBeUndefined();
      expect(s.messaging.createAskCoordinatorTool({ ...eligibility("worker"), isReadOnly: true })).toBeUndefined();
      expect(s.messaging.createAskCoordinatorTool({ ...eligibility("worker"), toolsSpecified: true })).toBeUndefined();
      expect(s.messaging.createAskCoordinatorTool({ ...eligibility("nested"), agentId: "nested" })).toBeUndefined();

      const tool = s.messaging.createAskCoordinatorTool(eligibility("worker"))!.tool;
      const controller = new AbortController();
      const pending = tool.execute("abort-call", { question: "wait?" }, controller.signal, undefined, bg.childCtx);
      await tick();
      const [question] = s.messaging.listPendingWorkerQuestions(s.parentCtx);
      expect(question).toBeDefined();
      expect(s.messaging.answerWorkerQuestion(question!.questionId, "forged", { ...s.parentCtx, sessionManager: { getSessionId: () => "other" } }).accepted).toBe(false);
      s.flags.dispatch = false;
      expect(s.messaging.answerWorkerQuestion(question!.questionId, "revoked", s.parentCtx).accepted).toBe(false);
      expect(s.messaging.listPendingWorkerQuestions(s.parentCtx)).toEqual([]);
      s.flags.dispatch = true;
      controller.abort();
      expect((await pending).details).toMatchObject({ status: "cancelled" });
      expect(s.messaging.answerWorkerQuestion(question!.questionId, "late", s.parentCtx).accepted).toBe(false);

      const oldPending = tool.execute("restart-call", { question: "old session?" }, undefined, undefined, bg.childCtx);
      await tick();
      const [oldQuestion] = s.messaging.listPendingWorkerQuestions(s.parentCtx);
      expect(oldQuestion).toBeDefined();
      s.messaging.detach("simulated restart");
      expect((await oldPending).details).toMatchObject({ status: "cancelled" });
      expect(s.messaging.listPendingWorkerQuestions(s.parentCtx)).toEqual([]);
    } finally { s.messaging.detach("test end"); s.ledger.close(); }
  });
});
