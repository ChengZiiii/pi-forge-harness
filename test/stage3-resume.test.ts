import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AgentManager } from "../src/agent-manager.js";
import { ForgeLedger } from "../src/forge/ledger.js";
import { registerAgents } from "../src/agent-types.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
  AgentRunnerError: class AgentRunnerError extends Error {
    constructor(message: string, public readonly code: string, public readonly context?: Record<string, unknown>) {
      super(message); this.name = "AgentRunnerError";
    }
  },
}));
vi.mock("../src/worktree.js", () => ({
  createWorktree: vi.fn(),
  cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
  pruneWorktrees: vi.fn(),
}));
import { runAgent } from "../src/agent-runner.js";

const dirs: string[] = [];
afterEach(() => {
  vi.mocked(runAgent).mockReset();
  registerAgents(new Map());
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "forge-stage3-resume-"));
  dirs.push(dir);
  const transcript = path.join(dir, "child-session.jsonl");
  writeFileSync(transcript, '{"type":"session"}\n');
  const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
  ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
  const generation = ledger.acquireControl("r", "owner");
  const manager = new AgentManager();
  manager.setPersistence(ledger, "r", generation);
  registerAgents(new Map([
    ["resume-worker", { name: "resume-worker", builtinToolNames: ["read", "write"], extensions: false, skills: false, systemPrompt: "resume prompt" } as any],
  ]));
  const pi = {} as any, ctx = { cwd: dir } as any;
  return { dir, transcript, ledger, manager, pi, ctx };
}

describe("stage3 durable resume", () => {
  it("creates a new attempt/execution identity, forks the persisted transcript, and keeps old receipt/record queryable", async () => {
    const { transcript, ledger, manager, pi, ctx } = setup();
    let call = 0;
    const seen: any[] = [];
    vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, prompt: any, options: any) => {
      call++;
      seen.push({ prompt, resumeSessionFile: options.resumeSessionFile, agentId: options.agentId });
      const session = { sessionId: options.agentId, sessionFile: transcript, dispose: vi.fn() } as any;
      options.onBeforePrompt?.(session);
      options.onSessionCreated?.(session);
      options.onToolActivity?.({ type: "start", toolName: "read", toolCallId: "c1" });
      options.onToolActivity?.({ type: "end", toolName: "read", toolCallId: "c1" });
      return { responseText: `result-${call}`, session, aborted: false, steered: false } as any;
    });
    try {
      const oldId = manager.spawn(pi, ctx, "resume-worker", "first", { description: "first", isBackground: true });
      await manager.getRecord(oldId)!.promise;
      const oldRow = ledger.getAttempt(oldId);
      expect(oldRow.stopped).toBe(1);
      expect(oldRow.state).toBe("reported");
      const oldReceipt = ledger.receiptForDispatch("r", oldId);
      expect(oldReceipt).toBeTruthy();
      expect(manager.getRecord(oldId)!.status).toBe("completed");
      expect(manager.getRecord(oldId)!.result).toBe("result-1");

      const fresh = await manager.resume(oldId, "replacement prompt");
      expect(fresh).toBeTruthy();
      expect(fresh!.id).not.toBe(oldId);
      expect(fresh!.result).toBe("result-2");
      expect(fresh!.roleSnapshot?.roleName).toBe("resume-worker");
      expect(seen).toHaveLength(2);
      expect(seen[1].prompt).toBe("replacement prompt");
      expect(seen[1].resumeSessionFile).toBe(transcript);
      expect(seen[1].agentId).toBe(fresh!.id);

      // Old attempt/receipt and record remain queryable and unchanged.
      expect(ledger.getAttempt(oldId).state).toBe("reported");
      expect(ledger.receiptForDispatch("r", oldId)).toBe(oldReceipt);
      expect(manager.getRecord(oldId)!.result).toBe("result-1");
      const attempts = ledger.attemptsForRun("r");
      expect(attempts.map(a => a.dispatch_id)).toEqual(expect.arrayContaining([oldId, fresh!.id]));
      expect(attempts.find(a => a.dispatch_id === fresh!.id)?.task_id).toBe(fresh!.id);
      expect(ledger.receiptForDispatch("r", fresh!.id)).toBeTruthy();
    } finally { manager.dispose(); ledger.close(); }
  });

  it("refuses unsafe reuse with explicit reasons: active attempt, unconfirmed stop, missing transcript", async () => {
    const { dir, transcript, ledger, manager, pi, ctx } = setup();
    let release!: () => void;
    let second = false;
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, _prompt: any, options: any) => {
      if (!second) {
        second = true;
        const session = { sessionId: options.agentId, sessionFile: transcript, dispose: vi.fn() } as any;
        options.onBeforePrompt?.(session);
      options.onSessionCreated?.(session);
        return new Promise(resolve => {
          release = () => resolve({ responseText: "first", session, aborted: false, steered: false } as any);
        });
      }
      const session = { sessionId: options.agentId, dispose: vi.fn() } as any;
      options.onBeforePrompt?.(session);
      options.onSessionCreated?.(session);
      return Promise.resolve({ responseText: "second", session, aborted: false, steered: false } as any);
    });
    try {
      const active = manager.spawn(pi, ctx, "resume-worker", "first", { description: "first", isBackground: true });
      await expect(manager.resume(active, "again")).rejects.toThrow(/still active/);
      release();
      await manager.getRecord(active)!.promise;

      // Missing transcript on disk blocks reuse.
      rmSync(transcript);
      await expect(manager.resume(active, "again")).rejects.toThrow(/transcript is unavailable/);
      writeFileSync(transcript, '{"type":"session"}\n');

      // Unconfirmed stop (external tool started and never ended) blocks reuse.
      vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, options: any) => {
        const session = { sessionId: options.agentId, sessionFile: transcript, dispose: vi.fn() } as any;
        options.onBeforePrompt?.(session);
      options.onSessionCreated?.(session);
        options.onToolActivity?.({ type: "start", toolName: "bash", toolCallId: "c9" });
        return { responseText: "done", session, aborted: false, steered: false } as any;
      });
      const unconfirmed = manager.spawn(pi, ctx, "resume-worker", "unfinished", { description: "unfinished", isBackground: true });
      await manager.getRecord(unconfirmed)!.promise;
      expect(manager.getRecord(unconfirmed)!.status).toBe("completed");
      await expect(manager.resume(unconfirmed, "retry")).rejects.toThrow(/stop is not confirmed/);
      void dir;
    } finally { manager.dispose(); ledger.close(); }
  });
});
