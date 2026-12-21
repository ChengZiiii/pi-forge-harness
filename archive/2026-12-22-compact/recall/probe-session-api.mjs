#!/usr/bin/env node
// Task 3.1/3.2 recall probe for enhance-context-compaction-and-recall.
// Read-only observation of Pi 1.10.0 SessionManager branch/id/context-edit
// behaviour using an in-memory session. No product changes, no builds, no git
// writes, no desktop/network/model calls. Writes only beside this script.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, buildSessionProjection } from "@earendil-works/pi-coding-agent";

const HERE = dirname(fileURLToPath(import.meta.url));
const base = {
  api: "openai-completions",
  provider: "probe",
  model: "probe-model",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop",
};
const ts = 1_700_000_000_000;

const session = SessionManager.inMemory("C:/probe-recall");
const report = {
  persistedBefore: session.isPersisted(),
  sessionFile: session.getSessionFile() ?? null,
  sessionId: session.getSessionId(),
  branch: [],
  entries: [],
  projection: [],
};

const u1 = session.appendMessage({ role: "user", content: [{ type: "text", text: "alpha SECRET_USER" }, { type: "image", data: "QUJD", mimeType: "image/png" }], timestamp: ts + 1 });
const a1 = session.appendMessage({
  role: "assistant",
  ...base,
  content: [
    { type: "thinking", thinking: "hidden chain alpha", thinkingSignature: "sig" },
    { type: "text", text: "visible alpha answer" },
    { type: "toolCall", id: "call-1", name: "read", arguments: { path: "secret.txt" } },
  ],
  timestamp: ts + 2,
});
const t1 = session.appendMessage({
  role: "toolResult",
  toolCallId: "call-1",
  toolName: "read",
  content: [{ type: "text", text: "tool alpha output" }, { type: "image", data: "QUJD", mimeType: "image/png" }],
  details: { secret: "DETAIL_SECRET" },
  isError: false,
  timestamp: ts + 3,
});
const s1 = session.appendMessage({ role: "system", content: "SYSTEM_SECRET", timestamp: ts + 4 });
const customHidden = session.appendCustomMessageEntry("forge-hidden", "hidden custom alpha", false, { secret: true });
const customVisible = session.appendCustomMessageEntry("forge-visible", "visible custom alpha", true);
const edit1 = session.appendContextEdit(u1, null);
const edit2 = session.appendContextEdit(t1, { content: [{ type: "text", text: "EDITED_TOOL_ALPHA" }] });
const u2 = session.appendMessage({ role: "user", content: "after edit alpha", timestamp: ts + 5 });

const beforeBranch = session.getBranch();
const beforeIds = beforeBranch.map((e) => e.id);

// Move to an earlier entry and create a sibling branch.
session.branch(a1);
const sibling = session.appendMessage({ role: "user", content: "sibling SECRET_BRANCH alpha", timestamp: ts + 6 });
const afterBranch = session.getBranch();

const raw = (e) => JSON.parse(JSON.stringify(e));
report.branchBefore = beforeBranch.map(raw);
report.branchAfter = afterBranch.map(raw);
report.leafId = session.getLeafId();
report.siblingEntry = { id: sibling, getEntryFromBranch: beforeIds.includes(sibling), getEntryDirect: !!session.getEntry(sibling), inBranch: afterBranch.some((e) => e.id === sibling), inEntries: session.getEntries().some((e) => e.id === sibling) };
report.ids = { u1, a1, t1, s1, customHidden, customVisible, edit1, edit2, u2, sibling };
report.projection = session.buildSessionProjection().entries.map((p) => ({
  id: p.sourceEntry.id,
  type: p.sourceEntry.type,
  messages: p.messages.map((m) => ({ role: m.role, content: m.content })),
}));
report.projectMessages = session.buildSessionProjection().messages.map((m) => ({ role: m.role, content: m.content }));
report.contextEditVisible = {
  u1MessageInBranch: beforeBranch.find((e) => e.id === u1)?.type === "message",
  edit1Type: beforeBranch.find((e) => e.id === edit1)?.type,
  edit2Replacement: beforeBranch.find((e) => e.id === edit2)?.replacement,
  projectionHasU1: report.projection.some((p) => p.id === u1),
  projectionHasT1: report.projection.some((p) => p.id === t1),
};
report.getBranchArg = session.getBranch(u2).map((e) => e.id);
report.branchResults = { countBefore: beforeBranch.length, countAfter: afterBranch.length, afterDoesNotContainOldLeaf: !afterBranch.some((e) => e.id === u2), afterContainsSibling: afterBranch.some((e) => e.id === sibling), siblingNotInOldBranch: !beforeIds.includes(sibling) };
report.customTypesInBranch = beforeBranch.filter((e) => e.type === "custom_message" || e.type === "custom").map((e) => ({ id: e.id, type: e.type, display: e.display, customType: e.customType }));
report.persistedAfter = session.isPersisted();
report.sessionFileAfter = session.getSessionFile() ?? null;

writeFileSync(join(HERE, "probe-session-api.json"), JSON.stringify(report, null, 2) + "\n");

// A second session must not see the first session's entries by id.
const other = SessionManager.inMemory("C:/probe-other");
other.appendMessage({ role: "user", content: "other session alpha", timestamp: ts + 7 });
report.isolation = {
  otherBranchIds: other.getBranch().map((e) => e.id),
  firstSessionEntryIdLookupInOther: other.getEntry(u1)?.type ?? null,
  otherIdsIncludeFirst: other.getEntries().some((e) => e.id === u1),
};
// Active-branch context edits: raw getBranch keeps originals plus edit entries;
// buildSessionProjection omits null-edited entries and uses replacements.
const ed = SessionManager.inMemory("C:/probe-edits");
const eUser = ed.appendMessage({ role: "user", content: "revoked alpha original", timestamp: ts + 10 });
const eAssistant = ed.appendMessage({ role: "assistant", ...base, content: [{ type: "text", text: "old alpha answer" }], timestamp: ts + 11 });
const eTool = ed.appendMessage({ role: "toolResult", toolCallId: "c2", toolName: "bash", content: [{ type: "text", text: "raw bash alpha" }], isError: false, timestamp: ts + 12 });
const eNull = ed.appendContextEdit(eUser, null);
const eReplace = ed.appendContextEdit(eAssistant, { content: [{ type: "text", text: "replacement alpha answer" }] });
// A later replacement for the same target wins.
const eReplace2 = ed.appendContextEdit(eAssistant, { content: [{ type: "text", text: "latest replacement alpha" }] });
const eProjection = ed.buildSessionProjection();
report.activeBranchEdits = {
  ids: { eUser, eAssistant, eTool, eNull, eReplace, eReplace2 },
  branch: ed.getBranch().map((e) => ({ id: e.id, type: e.type, ...(e.type === "context_edit" ? { targetId: e.targetId, replacement: e.replacement } : {}) })),
  projection: eProjection.entries.map((p) => ({ id: p.sourceEntry.id, messages: p.messages.map((m) => ({ role: m.role, content: m.content })) })),
  projectionIds: eProjection.entries.map((p) => p.sourceEntry.id),
};

// Compaction keeps the earlier message entries readable on the active branch.
const comp = SessionManager.inMemory("C:/probe-compaction");
const c1 = comp.appendMessage({ role: "user", content: "before compact alpha", timestamp: ts + 20 });
const c2 = comp.appendMessage({ role: "assistant", ...base, content: [{ type: "text", text: "before compact answer" }], timestamp: ts + 21 });
const c3 = comp.appendMessage({ role: "user", content: "after compact alpha", timestamp: ts + 22 });
const compactId = comp.appendCompaction("summary alpha", c3, 1000, { version: 1 }, true);
report.compaction = {
  ids: { c1, c2, c3, compactId },
  branch: comp.getBranch().map((e) => ({ id: e.id, type: e.type })),
  hasPreCompactionMessages: comp.getBranch().some((e) => e.id === c1) && comp.getBranch().some((e) => e.id === c2),
  contextEntries: comp.buildContextEntries().map((e) => ({ id: e.id, type: e.type })),
};

writeFileSync(join(HERE, "probe-session-api.json"), JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify({ ok: true, ids: report.ids, branchResults: report.branchResults, isolation: report.isolation, activeBranchEdits: report.activeBranchEdits, compaction: report.compaction }, null, 2));
