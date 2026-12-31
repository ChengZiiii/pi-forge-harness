import { mkdirSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession, createBashToolDefinition, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionToolContext, type ExtensionFactory, type CreateAgentSessionOptions,
} from "@earendil-works/pi-coding-agent";
import { bindBash, boundedBash } from "../src/forge/shell/tool.js";

const ctx = (cwd: string) => ({
  cwd, hasUI: false, sessionManager: { getSessionId: () => "test-id", getSessionFile: () => undefined },
}) as unknown as ExtensionToolContext;

async function call(command: string, timeout?: number, signal?: AbortSignal, owner?: Parameters<typeof boundedBash>[1]) {
  const cwd = process.cwd();
  const tool = boundedBash(cwd, owner);
  const result = await tool.execute("test", { command, timeout }, signal, undefined, ctx(cwd));
  return { ...result, text: result.content.map(item => item.type === "text" ? item.text : "").join("") };
}

describe("Pi Bash output contract", () => {
  it("uses the prefix, session environment and second-based clamping", async () => {
    const result = await call(`printf '%s' "$FLAG/$PI_SESSION_ID"; exit 7`, 120000, undefined, { commandPrefix: "export FLAG='中文 space'" });
    expect(result).toMatchObject({ isError: true, structuredContent: { exit_code: 7, status: "failed", clamped: true } });
    expect(result.text).toContain("中文 space/test-id");
    expect(result.text).toMatch(/120000s.*600s/);
  });
  it("keeps Pi truncation and full output file", async () => {
    const result = await call(`node -e 'console.log("x".repeat(80000))'`);
    const file = result.details?.fullOutputPath;
    expect(file).toBeTruthy();
    try {
      expect(result.text).toContain("Full output:");
      expect(readFileSync(file!, "utf8").trim()).toHaveLength(80000);
    } finally { if (file) rmSync(file, { force: true }); }
  });
  it.each(["timeout", "cancelled"])("preserves output on %s", async reason => {
    const cancel = new AbortController();
    let sawOutput = false;
    const cwd = process.cwd();
    const result = await boundedBash(cwd).execute("partial", { command: "printf partial; sleep 10", timeout: reason === "timeout" ? 4 : 10 }, cancel.signal, update => {
      if (update.content.some(item => item.type === "text" && item.text.includes("partial"))) {
        sawOutput = true;
        if (reason === "cancelled") cancel.abort();
      }
    }, ctx(cwd));
    expect(sawOutput).toBe(true);
    expect(result).toMatchObject({ isError: true, structuredContent: { reason, output: "partial" } });
    expect(JSON.stringify(result.content)).toContain("partial");
  }, 15000);
  it("reports a timeout even before shell startup; rejects expired Worker budget", async () => {
    expect(await call("sleep 2", 0.001)).toMatchObject({ isError: true, structuredContent: { reason: "timeout" } });
    await expect(call("exit 0", 1, undefined, { remainingMs: () => 0 })).rejects.toThrow(/budget/);
  });
  it("emits exact trusted foreground root-exit settlement with truthful treeProof none for real arbitrary command completion", async () => {
    const cwd = process.cwd();
    const toolCtx = ctx(cwd);
    const settlements: any[] = [];
    const tool = boundedBash(cwd, {
      parent: toolCtx,
      trustedBash: { attemptId: "attempt-1", onSettlement: evidence => settlements.push(evidence) },
    });
    const ok = await tool.execute("call-ok", { command: "printf ok" }, undefined, undefined, toolCtx);
    expect(ok.structuredContent).toMatchObject({
      status: "completed", exit_code: 0, treeProof: "none", treeReclaimed: false, rootExitObserved: true,
    });
    expect(settlements).toEqual([{
      attemptId: "attempt-1", toolCallId: "call-ok", owner: "forge",
      foreground: true, bounded: true, terminal: "settled",
      unknown: false, degraded: false, treeReclaimed: false, treeProof: "none",
      rootExitObserved: true, exitCode: 0, toolError: false,
    }]);

    settlements.length = 0;
    const timed = await tool.execute("call-timeout", { command: "sleep 4", timeout: 0.6 }, undefined, undefined, toolCtx);
    expect(timed.isError).toBe(true);
    expect(timed.structuredContent).toHaveProperty("handoffFailure");
    expect(JSON.stringify(timed.content)).toContain("Background handoff failed");
    // Standalone tool use has no background runtime to adopt into, so the
    // fallback is a bounded stop; any emitted settlement must be root-exit
    // observed and bound to this call, never a whole-tree claim.
    for (const evidence of settlements) {
      expect(evidence.toolCallId).toBe("call-timeout");
      expect(evidence.rootExitObserved).toBe(true);
      expect(evidence.unknown).toBe(false);
      expect(evidence.treeProof).toBe("none");
      expect(evidence.treeReclaimed).toBe(false);
    }

    settlements.length = 0;
    const cancelled = await tool.execute("call-cancel", { command: "sleep 4", timeout: 3 }, AbortSignal.timeout(650), undefined, toolCtx);
    expect(cancelled.isError).toBe(true);
    for (const evidence of settlements) {
      expect(evidence.toolCallId).toBe("call-cancel");
      expect(evidence.rootExitObserved).toBe(true);
      expect(evidence.unknown).toBe(false);
      expect(evidence.treeProof).toBe("none");
      expect(evidence.treeReclaimed).toBe(false);
    }

    // Main-session shape (no Worker parent) must never emit a trusted sink,
    // even if a binding were somehow attached.
    const mainSettlements: any[] = [];
    const mainCtx = ctx(cwd);
    const mainTool = boundedBash(cwd, {
      trustedBash: { attemptId: "attempt-2", onSettlement: evidence => mainSettlements.push(evidence) },
    });
    await mainTool.execute("call-main", { command: "printf main" }, undefined, undefined, mainCtx);
    expect(mainSettlements).toEqual([]);
  }, 20000);

  it("reports a non-zero exit as tool error and settles the root call without claiming success", async () => {
    const cwd = process.cwd();
    const toolCtx = ctx(cwd);
    const settlements: any[] = [];
    const tool = boundedBash(cwd, {
      parent: toolCtx,
      trustedBash: { attemptId: "attempt-7", onSettlement: evidence => settlements.push(evidence) },
    });
    const result = await tool.execute("call-exit-7", { command: "exit 7" }, undefined, undefined, toolCtx);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      status: "failed", exit_code: 7, treeProof: "none", treeReclaimed: false, rootExitObserved: true,
    });
    expect(settlements).toEqual([{
      attemptId: "attempt-7", toolCallId: "call-exit-7", owner: "forge",
      foreground: true, bounded: true, terminal: "settled",
      unknown: false, degraded: false, treeReclaimed: false, treeProof: "none",
      rootExitObserved: true, exitCode: 7, toolError: true,
    }]);
  });

  it("does not present grep exit 1 as interrupted", async () => {
    const result = await call("grep -F -- definitely-absent-123 package.json");
    expect(result.structuredContent).toMatchObject({ status: "completed", exit_code: 1, scope: ".", complete: null });
    expect(result.text).not.toContain("incomplete");
  });
  it("does not equate an early successful grep exit with exhaustive traversal", async () => {
    const result = await call("grep -m 1 name package.json");
    expect(result.structuredContent).toMatchObject({ kind: "search", status: "completed", exit_code: 0, scope: ".", complete: null });
    expect(result.text).toContain("Starting cwd: .; traversal coverage unknown");
  });
  it.each(["timeout", "cancelled"])("keeps real grep output and does not relaunch on %s", async reason => {
    const cwd = mkdtempSync(join(tmpdir(), "forge search "));
    const cancel = new AbortController();
    try {
      // Count actual invocations and give GNU grep one match, then keep the
      // input stream open. Cancel only after Pi has delivered that match.
      const commandPrefix = `grep() { printf x >> starts; { printf 'found-one\\n'; sleep 10; } | command grep --line-buffered "$@"; }`;
      const tool = boundedBash(cwd, { commandPrefix });
      const timeout = reason === "timeout" ? 2.5 : 5;
      const result = await tool.execute("search", { command: "grep -F found", timeout }, cancel.signal, update => {
        if (reason === "cancelled" && update.content.some(item => item.type === "text" && item.text.includes("found-one"))) cancel.abort();
      }, ctx(cwd));
      const text = result.content.map(item => item.type === "text" ? item.text : "").join("");
      const info = { kind: "search", status: reason, reason, scope: ".", complete: false, seconds: timeout,
        guidance: "Search incomplete; narrow the directory or file type, or locate filenames first. Do not retry unchanged." };
      expect(result).toMatchObject({ isError: true, details: { shell: info }, structuredContent: { ...info, output: expect.stringContaining("found-one") } });
      expect(text).toContain("found-one");
      expect(text).toContain("Starting cwd: .; traversal coverage unknown");
      expect(text).toContain(info.guidance);
      expect(text).not.toContain(cwd);
      expect(readFileSync(join(cwd, "starts"), "utf8")).toBe("x");
    } finally { cancel.abort(); rmSync(cwd, { recursive: true, force: true }); }
  }, 8000);
  it("does not run a refused request in the foreground", async () => {
    const tool = boundedBash(process.cwd());
    for (const command of ["grep x .", "npm run build"]) {
      await expect(tool.execute("test", { command, run_in_background: true }, undefined, undefined, ctx(process.cwd()))).rejects.toThrow();
    }
  });
});

async function withSession(options: CreateAgentSessionOptions, check: (session: Awaited<ReturnType<typeof createAgentSession>>["session"]) => Promise<void>, factories: ExtensionFactory[] = [bindBash]) {
  const cwd = mkdtempSync(join(tmpdir(), "forge pi shell "));
  const agentDir = join(cwd, "agent");
  const settingsManager = SettingsManager.inMemory({ shellCommandPrefix: "export FROM_PREFIX=enabled", defaultTools: ["read"] });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
    noPromptTemplates: true, noContextFiles: true, extensionFactories: factories,
  });
  try {
    await loader.reload();
    const { session } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), ...options });
    try { await session.bindExtensions({}); await check(session); }
    finally { session.dispose(); }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

describe("real Pi SDK tool event ordering", () => {
  async function runScriptedBash(command: string) {
    const cwd = mkdtempSync(join(tmpdir(), "forge-sdk-order-"));
    const agentDir = join(cwd, "agent");
    mkdirSync(agentDir, { recursive: true });
    const order: string[] = [];
    const toolCtx = {
      cwd, hasUI: false, sessionManager: { getSessionId: () => "sdk-order", getSessionFile: () => undefined },
    } as unknown as ExtensionToolContext;
    // This test combines the real Pi SDK session with boundedBash only; it
    // does not connect AgentManager or the ledger.
    const baseTool = boundedBash(cwd, {
      parent: toolCtx,
      worker: "sdk-worker",
      trustedBash: {
        attemptId: "sdk-attempt",
        onSettlement: evidence => order.push(
          `settlement:${evidence.exitCode}:${evidence.toolError}:${evidence.terminal}:${evidence.treeProof}`,
        ),
      },
    });
    const runExecute = baseTool.execute.bind(baseTool);
    const tool = {
      ...baseTool,
      async execute(...args: Parameters<typeof baseTool.execute>) {
        order.push("execute:entry");
        try { return await runExecute(...args); }
        finally { order.push("execute:exit"); }
      },
    };
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } }, { projectTrusted: true });
    const loader = new DefaultResourceLoader({
      cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noThemes: true,
      noPromptTemplates: true, noContextFiles: true, extensionFactories: [],
    });
    await loader.reload();
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      modelsStorePath: join(agentDir, "models"),
      refreshOnCreate: false,
      allowModelNetwork: false,
    });
    modelRuntime.registerProvider("local-sdk-order", {
      baseUrl: "http://127.0.0.1:1",
      apiKey: "local-only",
      api: "sdk-order-api",
      models: [{
        id: "script",
        name: "script",
        reasoning: false,
        input: ["text"],
        contextWindow: 8192,
        maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
      streamSimple(model, context) {
        const stream = createAssistantMessageEventStream();
        const hasToolResult = context.messages.some(message => message.role === "toolResult" && message.toolName === "bash");
        const message: AssistantMessage = {
          role: "assistant",
          content: hasToolResult
            ? [{ type: "text", text: "done" }]
            : [{ type: "toolCall", id: "call-sdk-order", name: "bash", arguments: { command } }],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...model.cost, total: 0 } },
          stopReason: hasToolResult ? "stop" : "toolUse",
          timestamp: Date.now(),
        };
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: hasToolResult ? "stop" : "toolUse", message });
        stream.end(message);
        return stream;
      },
    });
    const model = modelRuntime.getModel("local-sdk-order", "script");
    expect(model).toBeDefined();
    const sessionManager = SessionManager.inMemory(cwd);
    const { session } = await createAgentSession({
      cwd, agentDir, modelRuntime, model: model!, settingsManager, resourceLoader: loader,
      sessionManager, tools: ["bash"], customTools: [tool], thinkingLevel: "off",
    });
    try {
      await session.bindExtensions({});
      session.subscribe(event => {
        if (event.type === "tool_execution_start") order.push(`start:${event.toolCallId}:${event.toolName}`);
        if (event.type === "tool_execution_end") order.push(`end:${event.toolCallId}:${event.toolName}:${event.isError}`);
      });
      await session.prompt("run");
      return order;
    } finally {
      session.dispose();
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  it("emits tool_execution_end after boundedBash execute entry/exit and the root-exit settlement", async () => {
    const order = await runScriptedBash("printf sdk-order");
    expect(order).toEqual([
      "start:call-sdk-order:bash", "execute:entry",
      "settlement:0:false:settled:none", "execute:exit",
      "end:call-sdk-order:bash:false",
    ]);
  });

  it("keeps a non-zero shell exit as a tool error and still emits the root-exit settlement", async () => {
    const order = await runScriptedBash("exit 5");
    expect(order).toEqual([
      "start:call-sdk-order:bash", "execute:entry",
      "settlement:5:true:settled:none", "execute:exit",
      "end:call-sdk-order:bash:true",
    ]);
  });
});

describe("real Pi activation", () => {
  it("keeps default-off, no-builtin and excluded tools disabled", async () => {
    for (const opts of [{}, { noTools: "builtin" as const }, { tools: ["read"] }, { excludeTools: ["bash"] }]) {
      await withSession(opts, async session => { expect(session.getActiveToolNames()).not.toContain("bash"); });
    }
  });
  it("wraps active bash, keeps manual Bash native and survives reload", async () => {
    await withSession({ tools: ["bash"] }, async session => {
      for (const reload of [false, true]) {
        if (reload) await session.reload();
        const tool = session.getToolDefinition("bash")!;
        expect(tool.parameters).toHaveProperty("properties.run_in_background");
        expect(tool.renderCall).toBeTypeOf("function");
        expect(tool.renderResult).toBeTypeOf("function");
        const result = await tool.execute("call", { command: "printf $FROM_PREFIX" }, undefined, undefined, ctx(session.cwd));
        expect(result.structuredContent).toMatchObject({ status: "completed", output: "enabled" });
        expect(await session.executeBash("printf $FROM_PREFIX")).toMatchObject({ exitCode: 0, output: "enabled" });
      }
    });
  }, 20000);
  it("leaves a competing extension alone", async () => {
    // A third-party tool that owns the bash name with its own parameter
    // surface: Forge never preempts a user choice. (A host-style plain
    // project bash — the native schema via an inline factory — is covered by
    // the Web compatibility tests below and is taken over.)
    const native = createBashToolDefinition(process.cwd());
    const other = {
      ...native,
      parameters: { ...native.parameters, properties: { ...native.parameters.properties, vendor_flag: { type: "string" } } },
    };
    await withSession({ tools: ["bash"] }, async session => {
      expect(session.getToolDefinition("bash")?.execute).toBe(other.execute);
    }, [pi => pi.registerTool(other), bindBash]);
  });
});
