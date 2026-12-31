import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { createAssistantMessageEventStream, getCurrentTools, type AssistantMessage } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, ProjectTrustStore, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createAgentTool } from "../src/tools/agent.js";
import { bindAgentCatalog } from "../src/tools/agent-catalog.js";

// Real AgentSession and agent.continue(), with an in-process provider and an
// isolated, non-interactive TUI binding. Not a substitute for the TUI HTTP gate.
it.each(["retry", "settle"])("stops a stale %s continuation before a second non-aborted provider request", async phase => {
  const root = mkdtempSync(join(tmpdir(), "forge-agent-continuation-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  mkdirSync(agentDir);
  mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "agents", "WasTrusted.md"), "---\ndescription: Visible before revocation\n---\nSECRET BODY");
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 }, compaction: { enabled: false } }, { projectTrusted: true });
  const requests: string[] = [];
  const errors: unknown[] = [];
  const notify = vi.fn();
  let started = 0;
  let revoked = false;
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  try {
    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
      modelsStorePath: join(agentDir, "models"), refreshOnCreate: false, allowModelNetwork: false });
    modelRuntime.registerProvider("local-catalog", {
      baseUrl: "http://127.0.0.1:1", apiKey: "local-only", api: "catalog-api",
      models: [{ id: "script", name: "script", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      streamSimple(model, context, options) {
        const stream = createAssistantMessageEventStream();
        const aborted = options?.signal?.aborted;
        if (!aborted) requests.push(JSON.stringify(getCurrentTools(context.messages).find(tool => tool.name === "Agent")));
        const retry = phase === "retry" && requests.length === 1 && !aborted;
        const message: AssistantMessage = {
          role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id,
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { ...model.cost, total: 0 } },
          stopReason: aborted ? "aborted" : retry ? "error" : "stop", timestamp: Date.now(),
          ...(retry ? { errorMessage: "503 Service Unavailable" } : {}),
        };
        stream.push({ type: "start", partial: message });
        if (message.stopReason === "error" || message.stopReason === "aborted") stream.push({ type: "error", reason: message.stopReason, error: message });
        else stream.push({ type: "done", reason: "stop", message });
        stream.end(message);
        return stream;
      },
    });
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
      noThemes: true, noContextFiles: true, extensionFactories: [pi => {
        const tool = createAgentTool({ pi } as any);
        bindAgentCatalog(pi, tool, () => true);
        pi.registerTool(tool);
        pi.on("turn_start", () => { started++; });
        pi.on("agent_before_settle", () => {
          if (phase !== "settle" || revoked) return;
          revoked = true;
          settingsManager.setProjectTrusted(false);
          return { continue: true, entries: [{ type: "custom_message", customType: "continue", content: "continue", display: false }] };
        });
      }] });
    await loader.reload();
    const model = modelRuntime.getModel("local-catalog", "script");
    expect(model).toBeDefined();
    ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime, model, settingsManager, resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd), tools: ["Agent"], thinkingLevel: "off" }));
    await session.bindExtensions({ mode: "tui", uiContext: { notify } as any, onError: error => errors.push(error) });
    session.subscribe(event => {
      if (phase === "retry" && event.type === "auto_retry_start") {
        revoked = true;
        settingsManager.setProjectTrusted(false);
      }
    });
    await session.prompt("ordinary message");
    expect(errors).toEqual([]);
    expect(requests[0]).toContain("WasTrusted");
    expect(requests[0]).not.toContain("SECRET BODY");
    expect(revoked).toBe(true);
    expect(started).toBe(2);
    expect(requests).toHaveLength(1);
    expect(notify).toHaveBeenCalled();
  } finally {
    session?.dispose();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["context", "context_with_system", "earlier before_provider_request", "later before_provider_request", "async later before_provider_request"] as const)("applies %s revocation at the next public check (real HTTP)", async phase => {
  const later = phase.includes("later");
  const root = mkdtempSync(join(tmpdir(), "forge-agent-late-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  mkdirSync(agentDir);
  mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "agents", "ProjCase.md"), "---\ndescription: Project public summary\n---\nSECRET BODY");
  const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, compaction: { enabled: false } }, { projectTrusted: true });
  const requests: any[] = [];
  const errors: unknown[] = [];
  const notify = vi.fn();
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const choice of [{ delta: { role: "assistant", content: "ok" }, finish_reason: null }, { delta: {}, finish_reason: "stop" }]) {
      res.write(`data: ${JSON.stringify({ id: "offline", object: "chat.completion.chunk", model: "script", choices: [{ index: 0, ...choice }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  });
  let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
  let armed = false;
  let revoked = false;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as { port: number };
    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
      modelsStorePath: join(agentDir, "models"), refreshOnCreate: false, allowModelNetwork: false });
    modelRuntime.registerProvider("local-catalog", {
      baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "local-only", api: "openai-completions",
      models: [{ id: "script", name: "script", reasoning: false, input: ["text"], contextWindow: 8192, maxTokens: 256,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    });
    const revoke = () => {
      if (!armed || revoked) return;
      new ProjectTrustStore(agentDir).set(cwd, false);
      revoked = true;
    };
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
      noThemes: true, noContextFiles: true, extensionFactories: [pi => {
        if (phase === "earlier before_provider_request") pi.on("before_provider_request", revoke);
        const tool = createAgentTool({ pi } as any);
        bindAgentCatalog(pi, tool, () => true);
        pi.registerTool(tool);
      }, pi => {
        if (phase === "context") pi.on("context", revoke);
        else if (phase === "context_with_system") pi.on("context_with_system", revoke);
        else if (phase === "async later before_provider_request") pi.on("before_provider_request", async () => {
          await new Promise(resolve => setTimeout(resolve, 12));
          revoke();
        });
        else if (later) pi.on("before_provider_request", revoke);
      }] });
    await loader.reload();
    const model = modelRuntime.getModel("local-catalog", "script");
    expect(model).toBeDefined();
    ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime, model, settingsManager, resourceLoader: loader,
      sessionManager: SessionManager.inMemory(cwd), tools: ["Agent"], thinkingLevel: "off" }));
    await session.bindExtensions({ mode: "tui", uiContext: { notify } as any, onError: error => errors.push(error) });
    const provider = modelRuntime.getProvider("local-catalog")!;
    const descriptor = Object.getOwnPropertyDescriptor(provider, "streamSimple");
    await session.prompt("first");
    expect(Object.getOwnPropertyDescriptor(provider, "streamSimple")).toEqual(descriptor);
    expect(errors).toEqual([]);
    expect(requests).toHaveLength(1);
    const first = requests[0].tools.find((t: any) => t.function.name === "Agent").function;
    expect(first.description).toContain("ProjCase");
    expect(first.parameters.properties.subagent_type.description).not.toContain("ProjCase");
    armed = true;
    await session.prompt("late revocation");
    expect(Object.getOwnPropertyDescriptor(provider, "streamSimple")).toEqual(descriptor);
    expect(revoked).toBe(true);
    expect(requests).toHaveLength(later ? 2 : 1);
    if (later) {
      const active = requests[1].tools.find((t: any) => t.function.name === "Agent").function;
      expect(active.description).toContain("ProjCase");
      expect(active.parameters.properties.subagent_type.description).not.toContain("ProjCase");
      expect(notify).not.toHaveBeenCalled();
    } else {
      expect(notify).toHaveBeenCalledWith(expect.stringContaining("directory unavailable"), "warning");
    }
    await session.prompt("next native request");
    expect(errors).toEqual([]);
    expect(requests).toHaveLength(later ? 3 : 2);
    const next = requests.at(-1);
    expect(JSON.stringify(next.tools)).not.toContain("ProjCase");
    expect(JSON.stringify(next.messages)).not.toContain("Project public summary");
    expect(JSON.stringify(requests)).not.toContain("SECRET BODY");
  } finally {
    session?.dispose();
    server.closeAllConnections();
    server.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});
