import { createHash } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowBasis } from "./launch-control.js";

type SessionBasis = Extract<WorkflowBasis, { kind: "session" }>;

/** Compaction changes model visibility, not ancestry. Never resolve through getEntry or summaries. */
export function sessionSource(ctx: ExtensionContext | undefined, expected?: SessionBasis) {
  const manager = ctx?.sessionManager;
  const sessionId = manager?.getSessionId();
  if (!manager || !sessionId || expected && expected.sessionId !== sessionId) throw Error("Rebind the current user agreement");
  const entries = manager.getBranch();
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (!entry.id || expected && entry.id !== expected.messageId || entry.type !== "message" || entry.message.role !== "user") continue;
    const blocks = entry.message.content;
    const content = typeof blocks === "string" ? blocks : blocks.flatMap(b => b.type === "text" ? [b.text] : []).join("\n");
    if (!content.trim()) continue;
    const summaryDigest = createHash("sha256").update(content).digest("hex");
    if (expected && summaryDigest !== expected.summaryDigest) throw Error("Session agreement changed; rebind");
    const basis: SessionBasis = { kind: "session", sessionId, messageId: entry.id, summaryDigest };
    return { basis, content };
  }
  throw Error("No readable same-session user message; rebind the current user agreement");
}
