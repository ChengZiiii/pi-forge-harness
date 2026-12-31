import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ForgeLedger } from "../src/forge/ledger.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "forge-msg-ledger-"));
  dirs.push(dir);
  const ledger = new ForgeLedger(path.join(dir, "ledger.sqlite"));
  ledger.createRun({ runId: "r", project: dir, parentSession: "p" });
  const generation = ledger.acquireControl("r", "owner");
  return { dir, ledger, generation };
}

function create(ledger: ForgeLedger, generation: number, input: Partial<Parameters<ForgeLedger["createMessage"]>[2]> & { sender?: string; key?: string; hash?: string; agent?: string; attempt?: number } = {}) {
  const agent = input.agent ?? "a1";
  const attempt = input.attempt ?? 1;
  const sender = input.sender ?? "coord:p";
  const key = input.key ?? `k-${Math.random()}`;
  const hash = input.hash ?? `h-${key}-${input.messageId ?? ""}`;
  return ledger.createMessage("r", generation, {
    messageId: input.messageId ?? `m-${Math.random()}`,
    parentSession: "p",
    direction: input.direction ?? "down",
    senderInstance: sender,
    callKey: key,
    payloadHash: hash,
    agentId: agent,
    attempt,
    ...input,
  });
}

describe("message audit ledger", () => {
  it("isolates unavailable inventory counts", () => {
    const { dir, ledger } = setup();
    try {
      const db = new DatabaseSync(path.join(dir, "ledger.sqlite"));
      try { db.exec("DROP TABLE messages"); } finally { db.close(); }
      expect(ledger.stats()).toMatchObject({ messages: null, runs: 1, attempts: 0 });
    } finally { ledger.close(); }
  });

  it("dedupes calls, rejects payload conflicts, and allocates directional sequences", () => {
    const { ledger, generation } = setup();
    try {
      const first = create(ledger, generation, { messageId: "m1", key: "call-1", hash: "hash-a" });
      expect(first.created).toBe(true);
      expect(first.seq).toBe(1);
      const replay = create(ledger, generation, { messageId: "m-other", key: "call-1", hash: "hash-a" });
      expect(replay.created).toBe(false);
      expect(replay.message_id).toBe("m1");
      expect(replay.seq).toBe(1);
      expect(() => create(ledger, generation, { messageId: "m2", key: "call-1", hash: "hash-b" })).toThrow(/call key payload conflict/);
      const second = create(ledger, generation, { messageId: "m2", key: "call-2", hash: "hash-a" });
      expect(second.message_id).toBe("m2");
      expect(second.seq).toBe(2);
      const up = create(ledger, generation, { messageId: "u1", direction: "up", sender: "child-1", key: "tool-1", hash: "hash-u" });
      expect(up.seq).toBe(1);
      const nextAttempt = create(ledger, generation, { messageId: "m3", attempt: 2, key: "call-3", hash: "hash-c" });
      expect(nextAttempt.seq).toBe(1);
    } finally { ledger.close(); }
  });

  it("enforces 32 pending per direction/attempt and 256 per parent session without dropping", () => {
    const { ledger, generation } = setup();
    try {
      const ids: string[] = [];
      for (let i = 0; i < 32; i++) {
        const row = create(ledger, generation, { messageId: `m-${i}`, key: `k-${i}`, hash: `h-${i}` });
        ids.push(String(row.message_id));
      }
      expect(() => create(ledger, generation, { messageId: "m-over", key: "k-over", hash: "h-over" })).toThrow(/queue full/);
      expect(ledger.messagesForRun("r").every(r => ids.includes(String(r.message_id)))).toBe(true);
      // Verified terminal/unknown phases release pending capacity only when reconciled.
      ledger.transitionMessage("m-0", "r", generation, "submitting");
      ledger.transitionMessage("m-0", "r", generation, "observed");
      const extra = create(ledger, generation, { messageId: "m-next", key: "k-next", hash: "h-next" });
      expect(extra.seq).toBe(33);
      // Session total across agents/attempts/directions.
      let total = ledger.messagesForRun("r").filter(r => ["pending", "submitting", "submitted", "queued", "unknown"].includes(String(r.phase))).length;
      let a = 2;
      while (total < 256) {
        const perAgent = ledger.messagesForRun("r").filter(r => r.agent_id === `a${a}`).length;
        if (perAgent >= 32) { a++; continue; }
        create(ledger, generation, { messageId: `fill-${total}`, key: `fill-${total}`, hash: `fill-${total}`, agent: `a${a}` });
        total++;
      }
      expect(total).toBe(256);
      expect(() => create(ledger, generation, { messageId: "over-session", key: "over-session", hash: "x", agent: "a99" })).toThrow(/queue full/);
      expect(ledger.messagesForRun("r").filter(r => String(r.phase) === "pending").length).toBe(256);
    } finally { ledger.close(); }
  });

  it("transitions are one-way, stale observations cannot regress, and reconcile separates pending from host-touched", () => {
    const { ledger, generation } = setup();
    try {
      create(ledger, generation, { messageId: "pending", key: "k1", hash: "h1" });
      create(ledger, generation, { messageId: "submitting", key: "k2", hash: "h2" });
      create(ledger, generation, { messageId: "submitted", key: "k3", hash: "h3" });
      create(ledger, generation, { messageId: "queued", key: "k4", hash: "h4" });
      ledger.transitionMessage("submitting", "r", generation, "submitting");
      ledger.transitionMessage("submitted", "r", generation, "submitting");
      ledger.transitionMessage("submitted", "r", generation, "submitted");
      ledger.transitionMessage("queued", "r", generation, "queued");
      const observed = ledger.transitionMessage("queued", "r", generation, "observed");
      expect(observed?.phase).toBe("observed");
      expect(ledger.transitionMessage("queued", "r", generation, "cancelled")?.phase).toBe("observed");
      expect(() => ledger.transitionMessage("pending", "r", generation, "observed")).toThrow(/invalid message transition/);
      const reconciled = ledger.reconcileMessages("r", generation);
      expect(reconciled.cancelled).toBe(1);
      expect(reconciled.unknown).toBe(2);
      expect(ledger.getMessage("r", "pending")?.phase).toBe("cancelled");
      for (const id of ["submitting", "submitted"]) expect(ledger.getMessage("r", id)?.phase).toBe("unknown");
      expect(ledger.getMessage("r", "queued")?.phase).toBe("observed");
    } finally { ledger.close(); }
  });

  it("claims continuation uniquely per predecessor and supports release", () => {
    const { ledger, generation } = setup();
    try {
      expect(ledger.claimContinuation("r", generation, "old", "new1", "message")).toBe(true);
      expect(ledger.claimContinuation("r", generation, "old", "new1", "message")).toBe(false);
      expect(() => ledger.claimContinuation("r", generation, "old", "new2", "agent-resume")).toThrow(/continuation claim already held/);
      expect(ledger.getContinuationClaim("r", "old")?.successor_id).toBe("new1");
      ledger.releaseContinuationClaim("r", generation, "old", "new1");
      expect(ledger.getContinuationClaim("r", "old")).toBeUndefined();
      expect(ledger.stats().messages).toBe(0);
    } finally { ledger.close(); }
  });
});
