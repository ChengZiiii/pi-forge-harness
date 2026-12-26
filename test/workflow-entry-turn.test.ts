import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { beforeEach, expect, it, vi } from "vitest";
import { createEntryTurns } from "../src/forge/workflows/entry-turn.js";
import { workflowChatAllowed } from "../src/settings.js";

vi.mock("../src/settings.js", () => ({ workflowChatAllowed: vi.fn() }));
beforeEach(() => { vi.mocked(workflowChatAllowed).mockReturnValue(false); });

it("binds the submitted request to a real Pi user entry and its tools, not later chat", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-entry-"));
  const agentDir = join(root, "agent"), cwd = join(root, "project");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }, { projectTrusted: true });
  const errors: unknown[] = [], prompts: string[] = [];
  const text = 'check "C:/one two"\n/agent no expansion';
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  const preview = vi.fn(async () => {});
  const results: string[] = [];
  let finished!: () => void;
  const settled = new Promise<void>(resolve => { finished = resolve; });
  try {
    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
      modelsStorePath: join(agentDir, "models"), refreshOnCreate: false, allowModelNetwork: false });
    modelRuntime.registerProvider("local-entry", {
      baseUrl: "http://127.0.0.1:1", apiKey: "local-only", api: "entry-api",
      models: [{ id: "script", name: "script", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple(model, context) {
        const stream = createAssistantMessageEventStream();
        prompts.push(JSON.stringify(context.messages));
        const call = prompts.length % 2 === 1;
        const message: AssistantMessage = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id,
          content: call ? [{ type: "toolCall", id: `call-${prompts.length}`, name: "dynamic_prepare", arguments: {} }] : [{ type: "text", text: "ok" }],
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...model.cost, total: 0 } },
          stopReason: call ? "toolUse" : "stop", timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: call ? "toolUse" : "stop", message });
        stream.end(message);
        return stream;
      },
    });
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
      noThemes: true, noContextFiles: true, extensionFactories: [pi => {
        const turns = createEntryTurns(pi, { preview, busy: () => false });
        pi.registerCommand("dynamic", { handler: (args, ctx) => turns.submit(ctx, "dynamic", args) });
        pi.registerTool({ name: "dynamic_prepare", label: "prepare", description: "prepare", parameters: Type.Object({}),
          async execute(_id, _args, _signal, _update, ctx) {
            await tick();
            const entries = ctx.sessionManager.buildContextEntries();
            const users = entries.filter(e => e.type === "message" && e.message.role === "user");
            try {
              turns.requireCreation(ctx, "dynamic");
              results.push(`created-${users.length}`);
              turns.prepared(ctx, `ref-${users.length}`);
            } catch { results.push("blocked"); }
            return { content: [{ type: "text", text: "ok" }], details: {} };
          } });
        pi.on("agent_settled", () => finished());
      }] });
    await loader.reload();
    const model = modelRuntime.getModel("local-entry", "script");
    ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime, model, settingsManager, resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd), tools: ["dynamic_prepare"], thinkingLevel: "off" }));
    await session.bindExtensions({ mode: "tui", uiContext: { notify: vi.fn() } as any, onError: error => errors.push(error) });
    await session.prompt(`/dynamic ${text}`);
    await settled;
    await tick();
    await session.prompt(`[dynamic]\n${text}`);
    vi.mocked(workflowChatAllowed).mockReturnValue(true);
    await session.prompt(text);
    await tick();
    expect(errors).toEqual([]);
    expect(prompts).toHaveLength(6);
    expect(results).toEqual(["created-1", "blocked", "created-3"]);
    expect(preview.mock.calls).toEqual([[expect.anything(), "ref-1", undefined], [expect.anything(), "ref-3", undefined]]);
    const users = session.sessionManager.buildContextEntries().flatMap(e => e.type === "message" && e.message.role === "user" ? [e.message.content] : []);
    expect(users).toHaveLength(3);
    expect(users[0]).toEqual([{ type: "text", text: `[dynamic]\n${text}` }]);
  } finally {
    session?.dispose();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const handlers = new Map<string, (event: any, ctx: any) => void>();
  const state = { idle: true, pending: false, busy: false, session: "s1", model: true };
  const abort = new AbortController();
  const ctx: any = {
    sessionManager: { getSessionId: () => state.session }, cwd: "project", hasUI: true, ui: { notify: vi.fn() },
    get model() { return state.model ? {} : undefined; }, get signal() { return state.idle ? undefined : abort.signal; },
    isIdle: () => state.idle, hasPendingMessages: () => state.pending,
  };
  const emit = (name: string, event = {}) => handlers.get(name)?.(event, ctx);
  const preview = vi.fn(async () => {});
  const send = vi.fn((_text: string) => {});
  const turns = createEntryTurns({ on: (key: string, handler: any) => handlers.set(key, handler), sendUserMessage: send } as any,
    { preview, busy: () => state.busy });
  function start(source = "extension") {
    const sections: Record<string, string> = {};
    emit("input", { source });
    state.idle = false;
    emit("before_agent_start", { messageType: "user", systemPromptOptions: { sections } });
    emit("agent_start");
    emit("message_start", { message: { role: "user" } });
    return sections.forge_workflow_entry;
  }
  function end(stopReason = "stop") {
    emit("agent_end", { messages: [{ role: "assistant", stopReason }] });
    state.idle = true;
    emit("agent_settled", { aborted: stopReason === "aborted" });
  }
  return { turns, preview, send, emit, ctx, state, abort, start, end };
}

it.each(["crew", "swarm", "dynamic"] as const)("sends %s once and only authorizes that kind inside the prompt chain", async kind => {
  const f = fixture();
  const text = 'new /start "A B"\n  line two';
  f.send.mockImplementation(() => {
    const guide = f.start();
    expect(guide).toContain(kind === "dynamic" ? "dynamic_prepare" : `${kind}_begin`);
    expect(guide).toContain("tool_search");
    expect(() => f.turns.requireCreation(f.ctx, kind)).not.toThrow();
    const other = kind === "crew" ? "dynamic" : "crew";
    expect(() => f.turns.requireCreation(f.ctx, other)).toThrow(`/${other}`);
    f.emit("message_start", { message: { role: "custom", customType: "forge-wake" } });
    expect(() => f.turns.requireCreation(f.ctx, kind)).toThrow(`/${kind}`);
    f.end();
  });
  await f.turns.submit(f.ctx, kind, text);
  expect(f.send.mock.calls).toEqual([[`[${kind}]\n${text}`]]);
  expect(() => f.turns.requireCreation(f.ctx, kind)).toThrow(`/${kind}`);
});

it("carries a selected version only to its own preparation and previews once after settlement", async () => {
  const f = fixture();
  f.send.mockImplementation(() => {
    const guide = f.start();
    expect(guide).toContain(JSON.stringify({ objectId: "original", targetId: "chosen" }));
    expect(f.turns.currentPreviousRef(f.ctx)).toBe("p1");
    f.turns.requireCreation(f.ctx, "dynamic");
    f.turns.prepared(f.ctx, "p2");
    f.turns.prepared(f.ctx, "p2");
    f.end();
    expect(f.turns.currentPreviousRef(f.ctx)).toBeUndefined();
    f.emit("agent_settled");
  });
  await f.turns.submit(f.ctx, "dynamic", "change", "p1", { objectId: "original", targetId: "chosen" });
  expect(f.send.mock.calls).toEqual([["[dynamic edit p1]\nchange"]]);
  expect(f.preview).not.toHaveBeenCalled();
  await tick();
  expect(f.preview.mock.calls).toEqual([[f.ctx, "p2", "p1"]]);
});

it.each(["empty", "multiple", "aborted", "error", "queued", "menu", "prompt", "switch", "shutdown", "background", "noUI", "extension", "late"])("does not steal focus: %s", async scenario => {
  const f = fixture();
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  f.start(scenario === "extension" ? "extension" : "rpc");
  f.turns.requireCreation(f.ctx, "dynamic");
  if (scenario !== "empty" && scenario !== "late") f.turns.prepared(f.ctx, "a");
  if (scenario === "multiple") f.turns.prepared(f.ctx, "b");
  if (scenario === "background") f.emit("message_start", { message: { role: "custom", customType: "forge-wake" } });
  f.end(scenario);
  if (scenario === "queued") f.state.pending = true;
  if (scenario === "menu") f.state.busy = true;
  if (scenario === "prompt") f.emit("ui_prompt_start");
  if (scenario === "switch") f.state.session = "s2";
  if (scenario === "shutdown") f.emit("session_shutdown");
  if (scenario === "noUI") f.ctx.hasUI = false;
  if (scenario === "late") { f.start("interactive"); f.turns.prepared(f.ctx, "late"); f.end(); }
  await tick();
  expect(f.preview).not.toHaveBeenCalled();
  expect(f.send).not.toHaveBeenCalled();
});

it.each(["continuation", "abort", "steer", "switch"])("drops a live command ticket across %s, including late preparation", async scenario => {
  const f = fixture();
  f.send.mockImplementation(() => {
    f.start();
    f.emit("message_start", { message: { role: "custom", customType: "context-only" } });
    f.emit("message_start", { message: { role: "assistant" } });
    f.turns.requireCreation(f.ctx, "dynamic");
    if (scenario === "continuation") {
      f.emit("agent_end", { messages: [] });
      f.emit("agent_start");
    } else if (scenario === "abort") f.abort.abort();
    else if (scenario === "steer") f.emit("message_start", { message: { role: "user" } });
    else f.emit("session_before_switch");
    expect(() => f.turns.requireCreation(f.ctx, "dynamic")).toThrow("/dynamic");
    expect(f.turns.currentPreviousRef(f.ctx)).toBeUndefined();
    f.turns.prepared(f.ctx, "late");
    f.end();
  });
  await f.turns.submit(f.ctx, "dynamic", "change", "p1");
  await tick();
  expect(f.preview).not.toHaveBeenCalled();
});

it("does not depend on events to register with a minimal host", () => {
  const turns = createEntryTurns({} as any, { preview: vi.fn(), busy: () => false });
  expect(() => turns.requireCreation({} as any, "crew")).toThrow("/crew");
  vi.mocked(workflowChatAllowed).mockReturnValue(true);
  expect(() => turns.requireCreation({} as any, "crew")).not.toThrow();
});

it("rejects unavailable submissions, and failed or intercepted delivery leaves no ticket for ordinary input", async () => {
  const f = fixture();
  for (const overrides of [{ idle: false }, { model: false }, { pending: true }, { busy: true }]) {
    const original = { ...f.state };
    Object.assign(f.state, overrides);
    await expect(f.turns.submit(f.ctx, "crew", "x")).rejects.toThrow();
    Object.assign(f.state, original);
  }
  expect(f.send).not.toHaveBeenCalled();
  f.send.mockImplementationOnce(() => { throw new Error("delivery failed"); });
  await expect(f.turns.submit(f.ctx, "crew", "x")).rejects.toThrow("delivery failed");
  f.send.mockImplementationOnce(() => f.emit("input", { source: "extension" }));
  await f.turns.submit(f.ctx, "crew", "x");
  expect(f.start("interactive")).toBeUndefined();
  expect(() => f.turns.requireCreation(f.ctx, "crew")).toThrow("/crew");
  expect(f.send).toHaveBeenCalledTimes(2);
});
