import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  SESSION_SEARCH_DEFAULT_LIMIT,
  SESSION_SEARCH_MAX_BYTES,
  SESSION_SEARCH_MAX_LIMIT,
  SESSION_SEARCH_MAX_NEIGHBORS,
  SESSION_SEARCH_TOOL_NAME,
  SessionSearchInputError,
  createSessionSearchTool,
  parseSessionSearchInput,
  searchSession,
} from "../src/forge/session-search.js";

const usage = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistantBase = { api: "openai-completions", provider: "test", model: "test-model", usage, stopReason: "stop" };

function newSession() {
  return SessionManager.inMemory(join(tmpdir(), `pi-session-search-${process.pid}`));
}
function addUser(session: SessionManager, text: string): string {
  return session.appendMessage({ role: "user", content: text, timestamp: 1_700_000_000_000 } as any);
}
function addAssistant(session: SessionManager, content: unknown[]): string {
  return session.appendMessage({ role: "assistant", ...assistantBase, content, timestamp: 1_700_000_000_001 } as any);
}
function addToolResult(session: SessionManager, toolName: string, text: string, details?: unknown): string {
  return session.appendMessage({
    role: "toolResult", toolCallId: "call-1", toolName,
    content: [{ type: "text", text }], ...(details !== undefined ? { details } : {}),
    isError: false, timestamp: 1_700_000_000_002,
  } as any);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("session_search input validation", () => {
  it("accepts the two mutually exclusive modes with defaults and bounds", () => {
    expect(parseSessionSearchInput({ query: " alpha " })).toEqual({ mode: "query", query: "alpha", limit: SESSION_SEARCH_DEFAULT_LIMIT });
    expect(parseSessionSearchInput({ query: "alpha", role: "user", limit: 20 })).toEqual({ mode: "query", query: "alpha", role: "user", limit: 20 });
    expect(parseSessionSearchInput({ entryId: "abc" })).toEqual({ mode: "entry", entryId: "abc", before: 2, after: 2 });
    expect(parseSessionSearchInput({ entryId: "abc", before: 0, after: 10 })).toEqual({ mode: "entry", entryId: "abc", before: 0, after: 10 });
  });

  it("rejects mixing modes, missing modes and out-of-range values", () => {
    const bad = [
      {}, { query: "" }, { query: "a", entryId: "b" }, { query: "a", before: 1 },
      { entryId: "a", role: "user" }, { entryId: "a", limit: 2 }, { query: "a", limit: 0 },
      { query: "a", limit: 21 }, { query: "a", role: "system" }, { entryId: "a", before: 11 },
      { entryId: "a", after: -1 }, { query: "a", extra: true }, { entryId: "   " },
    ];
    for (const input of bad) expect(() => parseSessionSearchInput(input)).toThrow(SessionSearchInputError);
  });
});

describe("session_search query mode", () => {
  it("matches visible text case-insensitively, filters roles and caps limit", async () => {
    const session = newSession();
    const user1 = addUser(session, "Alpha first");
    const assistant1 = addAssistant(session, [{ type: "text", text: "beta ALPHA answer" }]);
    const tool1 = addToolResult(session, "read", "gamma alpha tool");
    const user2 = addUser(session, "delta alpha");
    const assistant2 = addAssistant(session, [{ type: "text", text: "alpha fifth" }]);
    const bash1 = addToolResult(session, "bash", "bash alpha hidden");

    const all = await searchSession({ query: "AlPhA" }, session, { allowedTools: ["read"] });
    expect(all.status).toBe("ok");
    expect(all.mode).toBe("query");
    expect(all.totalMatches).toBe(5);
    expect(all.items.map((item) => item.entryId)).toEqual([user1, assistant1, tool1, user2, assistant2]);
    expect(all.items[0]!.role).toBe("user");
    expect(all.items[1]!.role).toBe("assistant");
    expect(all.items[2]!.role).toBe("tool");
    expect(all.items[2]!.toolName).toBe("read");
    expect(all.text).toContain(`entryId=${user1}`);
    expect(all.text).not.toContain(bash1);
    expect(all.text).not.toContain("bash alpha hidden");

    const usersOnly = await searchSession({ query: "alpha", role: "user" }, session, { allowedTools: ["read"] });
    expect(usersOnly.items.map((item) => item.entryId)).toEqual([user1, user2]);

    const toolsOnly = await searchSession({ query: "alpha", role: "tool" }, session, { allowedTools: ["read"] });
    expect(toolsOnly.items.map((item) => item.entryId)).toEqual([tool1]);

    const noToolPermission = await searchSession({ query: "alpha", role: "tool" }, session);
    expect(noToolPermission.items).toEqual([]);

    const limited = await searchSession({ query: "alpha", limit: 2 }, session, { allowedTools: ["read"] });
    expect(limited.totalMatches).toBe(5);
    expect(limited.items.map((item) => item.entryId)).toEqual([user2, assistant2]);

    const fromNewest = await searchSession({ query: "alpha", role: "user", limit: 1 }, session);
    expect(fromNewest.items.map((item) => item.entryId)).toEqual([user2]);
    expect(SESSION_SEARCH_MAX_LIMIT).toBe(20);
  });

  it("defaults to five latest matches and caps anchor neighborhoods at twenty entries", async () => {
    const session = newSession();
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push(addUser(session, `item-${String(i).padStart(2, "0")} DEFAULT_LIMIT_NEEDLE`));

    const query = await searchSession({ query: "DEFAULT_LIMIT_NEEDLE" }, session);
    expect(query.status).toBe("ok");
    expect(query.totalMatches).toBe(25);
    expect(query.items).toHaveLength(5);
    expect(query.items.map((item) => item.entryId)).toEqual(ids.slice(20));

    const anchor = await searchSession({ entryId: ids[12]!, before: 10, after: 10 }, session);
    expect(anchor.status).toBe("ok");
    expect(anchor.items).toHaveLength(20);
    expect(anchor.items.some((item) => item.offset === 0 && item.entryId === ids[12])).toBe(true);
    expect(anchor.items.every((item) => item.offset !== undefined && Math.abs(item.offset) <= 10)).toBe(true);
  });

  it("reports no matches without error and keeps pre-compaction originals on the branch", async () => {
    const session = newSession();
    const original = addUser(session, "before compaction CONSTRAINT-42");
    addAssistant(session, [{ type: "text", text: "answer before" }]);
    const kept = addUser(session, "kept after boundary");
    session.appendCompaction("summary only has SUMMARY-SENTINEL", kept, 1000, undefined, true);
    addUser(session, "after compaction");

    const originalMatch = await searchSession({ query: "CONSTRAINT-42" }, session);
    expect(originalMatch.status).toBe("ok");
    expect(originalMatch.items.map((item) => item.entryId)).toEqual([original]);

    const none = await searchSession({ query: "does-not-exist" }, session);
    expect(none.status).toBe("ok");
    expect(none.items).toEqual([]);
    expect(none.text).toContain("results: none");
  });
});

describe("session_search entry/anchor mode", () => {
  it("returns the target and bounded neighboring visible entries with offsets", async () => {
    const session = newSession();
    const ids = [
      addUser(session, "zero"), addAssistant(session, [{ type: "text", text: "one" }]),
      addUser(session, "two"), addToolResult(session, "read", "three"),
      addUser(session, "four"), addAssistant(session, [{ type: "text", text: "five" }]),
    ];
    const result = await searchSession({ entryId: ids[3]!, before: 2, after: 1 }, session, { allowedTools: ["read"] });
    expect(result.status).toBe("ok");
    expect(result.mode).toBe("entry");
    expect(result.items.map((item) => [item.entryId, item.offset])).toEqual([
      [ids[1], -2], [ids[2], -1], [ids[3], 0], [ids[4], 1],
    ]);
    expect(result.items[2]!.text).toContain("three");
    expect(result.text).toContain("offset=0");

    const defaults = await searchSession({ entryId: ids[3]! }, session, { allowedTools: ["read"] });
    expect(defaults.items.map((item) => item.offset)).toEqual([-2, -1, 0, 1, 2]);

    const clipped = await searchSession({ entryId: ids[3]!, before: 10, after: 10 }, session, { allowedTools: ["read"] });
    expect(clipped.items.every((item) => item.offset !== undefined && Math.abs(item.offset) <= SESSION_SEARCH_MAX_NEIGHBORS)).toBe(true);
    expect(clipped.items.length).toBeLessThanOrEqual(SESSION_SEARCH_MAX_LIMIT);

    const only = await searchSession({ entryId: ids[3]!, before: 0, after: 0 }, session, { allowedTools: ["read"] });
    expect(only.items.map((item) => item.entryId)).toEqual([ids[3]]);
  });

  it("reports missing, invisible and revoked entries only as unavailable", async () => {
    const session = newSession();
    const visible = addUser(session, "visible text");
    const thinkingOnly = addAssistant(session, [{ type: "thinking", thinking: "SECRET_THINKING", thinkingSignature: "sig" }]);
    const system = session.appendMessage({ role: "system", content: "SECRET_SYSTEM", timestamp: 1 } as any);
    const hiddenCustom = session.appendCustomMessageEntry("forge-hidden", "SECRET_CUSTOM", false);
    const revoked = addUser(session, "REVOKED_ORIGINAL");
    session.appendContextEdit(revoked, null);
    const edited = addUser(session, "OLD_SENTENCE");
    session.appendContextEdit(edited, { content: [{ type: "text", text: "NEW_SENTENCE" }] });
    const toolDenied = addToolResult(session, "bash", "DENIED_TOOL_OUTPUT");

    for (const id of [thinkingOnly, system, hiddenCustom, revoked, toolDenied, "missing-id"]) {
      const result = await searchSession({ entryId: id, before: 0, after: 0 }, session, { allowedTools: ["read"] });
      expect(result.status).toBe("unavailable");
      expect(result.items).toEqual([]);
      expect(result.text).toContain("unavailable");
    }

    const replacement = await searchSession({ entryId: edited, before: 0, after: 0 }, session);
    expect(replacement.status).toBe("ok");
    expect(replacement.items[0]!.text).toBe("NEW_SENTENCE");
    expect(replacement.text).not.toContain("OLD_SENTENCE");
    expect((await searchSession({ query: "OLD_SENTENCE" }, session)).items).toEqual([]);
    expect((await searchSession({ query: "NEW_SENTENCE" }, session)).items.map((item) => item.entryId)).toEqual([edited]);
    expect((await searchSession({ entryId: visible }, session)).status).toBe("ok");
  });

  it("uses the latest context edit for a target", async () => {
    const session = newSession();
    const id = addUser(session, "original");
    session.appendContextEdit(id, { content: [{ type: "text", text: "first replacement" }] });
    session.appendContextEdit(id, { content: [{ type: "text", text: "latest replacement" }] });
    const result = await searchSession({ entryId: id, before: 0, after: 0 }, session);
    expect(result.items[0]!.text).toBe("latest replacement");
    expect(result.text).not.toContain("first replacement");
    expect(result.text).not.toContain("original");
  });
});

describe("session_search isolation and sensitive records", () => {
  it("never returns hidden reasoning, system content, hidden custom rows, image binary or tool details", async () => {
    const session = newSession();
    const userImage = session.appendMessage({
      role: "user", content: [
        { type: "text", text: "VISIBLE_OK image message" },
        { type: "image", data: "SU1BR0VfQkFTRTY0", mimeType: "image/png" },
      ], timestamp: 1,
    } as any);
    const thinkingOnly = addAssistant(session, [{ type: "thinking", thinking: "VISIBLE_OK THINKING_SECRET", thinkingSignature: "sig" }]);
    const assistantVisible = addAssistant(session, [{
      type: "text", text: "VISIBLE_OK assistant answer",
    }, { type: "thinking", thinking: "VISIBLE_OK thinking block secret" }, {
      type: "toolCall", id: "call-1", name: "read", arguments: { path: "TOOL_ARG_SECRET" },
    }]);
    session.appendMessage({ role: "system", content: "VISIBLE_OK SYSTEM_SECRET", timestamp: 1 } as any);
    session.appendCustomMessageEntry("hidden", "VISIBLE_OK CUSTOM_HIDDEN", false);
    session.appendCustomMessageEntry("shown", "VISIBLE_OK CUSTOM_SHOWN", true);
    const plainUser = addUser(session, "VISIBLE_OK plain user");
    const tool = addToolResult(session, "read", "VISIBLE_OK tool raw", { secret: "TOOL_DETAIL_SECRET" });

    const visible = await searchSession({ query: "VISIBLE_OK" }, session, { allowedTools: ["read"] });
    expect(visible.items.map((item) => item.entryId)).toEqual([userImage, assistantVisible, plainUser, tool]);
    // The assistant/tool/other results are separated below; verify no secret content leaks anywhere.
    const allTexts = [visible.text, ...visible.items.map((item) => item.text)].join("\n");
    for (const secret of [
      "THINKING_SECRET", "thinking block secret", "TOOL_ARG_SECRET", "SYSTEM_SECRET",
      "CUSTOM_HIDDEN", "CUSTOM_SHOWN", "SU1BR0VfQkFTRTY0", "TOOL_DETAIL_SECRET",
    ]) {
      expect(allTexts).not.toContain(secret);
    }
    expect(visible.text).toContain("image attachment omitted");
    expect(visible.items.find((item) => item.entryId === tool)!.text).toBe("VISIBLE_OK tool raw");

    const thinkingAnchor = await searchSession({ entryId: thinkingOnly, before: 0, after: 0 }, session, { allowedTools: ["read"] });
    expect(thinkingAnchor.status).toBe("unavailable");
  });

  it("isolates sibling branches and other sessions from both query and entryId access", async () => {
    const session = newSession();
    addUser(session, "root node");
    const branchPoint = addAssistant(session, [{ type: "text", text: "branch point" }]);
    const oldLeaf = addUser(session, "old leaf BRANCH_NEEDLE");
    session.branch(branchPoint);
    const sibling = addUser(session, "sibling BRANCH_NEEDLE");

    const query = await searchSession({ query: "BRANCH_NEEDLE" }, session);
    expect(query.items.map((item) => item.entryId)).toEqual([sibling]);
    expect(query.text).not.toContain(oldLeaf);
    expect((await searchSession({ entryId: oldLeaf, before: 0, after: 0 }, session)).status).toBe("unavailable");
    expect((await searchSession({ entryId: sibling, before: 0, after: 0 }, session)).status).toBe("ok");

    const other = newSession();
    const otherEntry = addUser(other, "other session BRANCH_NEEDLE");
    expect((await searchSession({ entryId: otherEntry, before: 0, after: 0 }, session)).status).toBe("unavailable");
    expect((await searchSession({ query: "BRANCH_NEEDLE" }, other)).items.map((item) => item.entryId)).toEqual([otherEntry]);
  });

  it("does not persist an in-memory session and performs no model or network call", async () => {
    const cwd = join(tmpdir(), `pi-session-search-memory-${process.pid}-${Date.now()}`);
    const session = SessionManager.inMemory(cwd);
    addUser(session, "remember alpha");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
    const beforeCount = session.getBranch().length;
    const result = await searchSession({ query: "alpha" }, session);
    expect(result.status).toBe("ok");
    expect(session.isPersisted()).toBe(false);
    expect(session.getSessionFile()).toBeUndefined();
    expect(session.getBranch().length).toBe(beforeCount);
    expect(existsSync(cwd)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("session_search bounding, cancellation and timeout", () => {
  it("bounds total UTF-8 output to 32KiB, truncates safely and keeps anchors/markers", async () => {
    const session = newSession();
    const huge = "汉字🙂needle".repeat(5000) + " END";
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(addUser(session, `${i}:${huge}`));
    const result = await searchSession({ query: "needle", limit: 20 }, session);
    expect(result.status).toBe("ok");
    expect(result.truncated).toBe(true);
    expect(result.items).toHaveLength(4);
    expect(result.bytes).toBe(Buffer.byteLength(result.text, "utf8"));
    expect(result.bytes).toBeLessThanOrEqual(SESSION_SEARCH_MAX_BYTES);
    expect(result.text).not.toContain("\uFFFD");
    for (const item of result.items) {
      expect(item.truncated).toBe(true);
      expect(item.originalBytes).toBeGreaterThan(SESSION_SEARCH_MAX_BYTES);
      expect(item.text).toContain("truncated");
      expect(result.text).toContain(`entryId=${item.entryId}`);
    }
    expect(result.text).not.toContain(" END");

    const anchor = await searchSession({ entryId: ids[0]!, before: 0, after: 0 }, session);
    expect(anchor.bytes).toBeLessThanOrEqual(SESSION_SEARCH_MAX_BYTES);
    expect(anchor.items[0]!.truncated).toBe(true);
    expect(anchor.text).toContain(ids[0]!);
    expect(anchor.text).toContain("truncated");
  });

  it("returns cancelled immediately and partial when cancellation arrives mid-scan", async () => {
    const session = newSession();
    for (let i = 0; i < 12; i++) addUser(session, `entry-${i} CANCEL_ME`);

    const pre = new AbortController();
    pre.abort();
    const immediate = await searchSession({ query: "CANCEL_ME" }, session, { signal: pre.signal });
    expect(immediate.status).toBe("cancelled");
    expect(immediate.stopReason).toBe("cancelled");
    expect(immediate.items).toEqual([]);

    const mid = new AbortController();
    let polls = 0;
    const now = () => {
      polls++;
      if (polls === 16) mid.abort();
      return polls;
    };
    const partial = await searchSession({ query: "CANCEL_ME", limit: 20 }, session, {
      signal: mid.signal, now, timeoutMs: 10_000, yieldEvery: 0,
    });
    expect(partial.status).toBe("partial");
    expect(partial.stopReason).toBe("cancelled");
    expect(partial.items.length).toBeGreaterThan(0);
    expect(partial.items.length).toBeLessThan(12);
    expect(partial.text).toContain("partial (cancelled)");
  });

  it("returns timeout status or a partial timeout result without throwing", async () => {
    const session = newSession();
    for (let i = 0; i < 12; i++) addUser(session, `entry-${i} TIMEOUT_ME`);

    const immediate = await searchSession({ query: "TIMEOUT_ME" }, session, { timeoutMs: 0 });
    expect(immediate.status).toBe("timeout");
    expect(immediate.stopReason).toBe("timeout");
    expect(immediate.items).toEqual([]);

    let ticks = 0;
    const now = () => ++ticks;
    const partial = await searchSession({ query: "TIMEOUT_ME", limit: 20 }, session, {
      now, timeoutMs: 20, yieldEvery: 0,
    });
    expect(partial.status).toBe("partial");
    expect(partial.stopReason).toBe("timeout");
    expect(partial.items.length).toBeGreaterThan(0);
    expect(partial.items.length).toBeLessThan(12);
    expect(partial.text).toContain("partial (timeout)");
  });
});

describe("session_search standard tool definition", () => {
  it("retains a long tail hit across invisible appends, but not edits", async () => {
    const session = newSession();
    const id = addUser(session, "前".repeat(40000) + "TailNEEDLE");
    const tool = createSessionSearchTool({ yieldEvery: 1 });
    const run = () => tool.execute("call", { query: "tailneedle" }, undefined, undefined, { sessionManager: session } as any);
    const result = run();
    session.appendCustomMessageEntry("hidden", "ignore", false);
    expect((await result).content[0]!.text).toContain("TailNEEDLE");
    const edited = run();
    session.appendContextEdit(id, null);
    expect((await edited).content[0]!.text).not.toContain("TailNEEDLE");
  });

  it("exposes a read-only standard tool bounded to permitted tools on the context", async () => {
    const session = newSession();
    const user = addUser(session, "tool definition query alpha");
    const toolResult = addToolResult(session, "read", "alpha tool output");
    const tool = createSessionSearchTool();
    expect(tool.name).toBe(SESSION_SEARCH_TOOL_NAME);
    expect(tool.name).toBe("session_search");
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network forbidden"));
    const ctx = { cwd: tmpdir(), sessionManager: session, tools: [{ name: "read" }] } as any;
    const result = await tool.execute("call-1", { query: "alpha" } as any, undefined, undefined, ctx);
    expect(result.details.status).toBe("ok");
    expect(result.details.returned).toBe(2);
    expect(result.content[0]!.text).toContain(`entryId=${user}`);
    expect(result.content[0]!.text).toContain(`entryId=${toolResult}`);
    expect(result.content[0]!.text).toContain("tool definition query alpha");
    expect(Buffer.byteLength(result.content[0]!.text, "utf8")).toBeLessThanOrEqual(SESSION_SEARCH_MAX_BYTES);
    expect(result.details.items[0]).not.toHaveProperty("text");
    expect(fetchSpy).not.toHaveBeenCalled();

    const noToolsCtx = { cwd: tmpdir(), sessionManager: session, tools: [] } as any;
    const hiddenTool = await tool.execute("call-2", { query: "tool output" } as any, undefined, undefined, noToolsCtx);
    expect(hiddenTool.details.status).toBe("ok");
    expect(hiddenTool.details.returned).toBe(0);

    const invalid = await tool.execute("call-3", { query: "x", entryId: "y" } as any, undefined, undefined, ctx);
    expect(invalid.isError).toBe(true);
    expect(invalid.details.status).toBe("invalid");
    expect(invalid.content[0]!.text).toContain("Invalid session_search input");
  });

  it("supports a controller-supplied allowedTools policy for tool-result visibility", async () => {
    const session = newSession();
    addToolResult(session, "bash", "bash-policy alpha");
    const tool = createSessionSearchTool({ allowedTools: () => ["bash"] });
    const ctx = { cwd: tmpdir(), sessionManager: session, tools: [] } as any;
    const visible = await tool.execute("call-1", { query: "alpha", role: "tool" } as any, undefined, undefined, ctx);
    expect(visible.details.returned).toBe(1);
    const denied = createSessionSearchTool({ allowedTools: () => [] });
    const hidden = await denied.execute("call-2", { query: "alpha", role: "tool" } as any, undefined, undefined, ctx);
    expect(hidden.details.returned).toBe(0);
    const unavailable = await denied.execute("call-3", { entryId: visible.details.items[0]!.entryId, before: 0, after: 0 } as any, undefined, undefined, ctx);
    expect(unavailable.details.status).toBe("unavailable");
  });
});
