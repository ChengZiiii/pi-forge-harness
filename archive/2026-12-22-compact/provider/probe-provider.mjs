#!/usr/bin/env node
/**
 * Isolated local provider/compaction probe for task 1.3 of
 * openspec/changes/enhance-context-compaction-and-recall.
 *
 * No real model, no external network, no git, no build. A loopback-only
 * OpenAI-compatible SSE fixture records exact request bodies/headers and
 * returns synthetic usage. Network guard permits 127.0.0.1:<fixture port>
 * only. All outputs live under this script's directory.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..", "..");
const RUN = join(HERE, "run");
const EVIDENCE_DIR = join(HERE, "evidence");
const WORK = join(RUN, "work");
const AGENT_DIR = join(RUN, "agent");
const TEMP_DIR = join(RUN, "temp");
const NETWORK_LOG = join(RUN, "network.jsonl");
const GUARD = join(REPO, "tests", "offline", "network-guard.cjs");
const CHILD_FLAG = "--child";

function sha(value, length = 16) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, length);
}

function jsonClone(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function errorText(error) {
  if (!error) return null;
  return error.message ? String(error.message) : String(error);
}

function messageText(message) {
  if (!message) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          if (typeof part.text === "string") return part.text;
          if (typeof part.content === "string") return part.content;
        }
        return "";
      })
      .join("");
  }
  return "";
}

const TURN1_USER = "[[CHAT-1]] First fixture user turn with enough words to be summarized later.";
const TURN2_USER = "[[CHAT-2]] " + "u".repeat(360);
const TURN3_USER = "[[CHAT-3]] Continue after compaction; verify the normal chat path.";

const fixtureState = {
  serverRequests: [],
  serverErrors: [],
  activeScenario: "catalog",
  kindCounts: new Map(),
  scenarioResponder: null,
  requestSerial: 0,
  modelRefs: { main: null, alt: null },
  port: null,
};

/* ------------------------------------------------------------------ */
/* Parent: isolated environment + child process                        */
/* ------------------------------------------------------------------ */

if (!process.argv.includes(CHILD_FLAG)) {
  rmSync(RUN, { recursive: true, force: true });
  rmSync(EVIDENCE_DIR, { recursive: true, force: true });
  for (const dir of [
    WORK,
    AGENT_DIR,
    TEMP_DIR,
    join(RUN, "appdata"),
    join(RUN, "localappdata"),
    join(RUN, "xdg-config"),
    join(RUN, "xdg-data"),
    join(RUN, "xdg-state"),
    join(RUN, "xdg-cache"),
    join(AGENT_DIR, "sessions"),
    join(RUN, "forge-data"),
    EVIDENCE_DIR,
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const childEnv = {
    SystemRoot: process.env.SystemRoot || "C:\\Windows",
    WINDIR: process.env.WINDIR || process.env.SystemRoot || "C:\\Windows",
    ComSpec: process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe",
    PATH: process.env.PATH || "",
    PATHEXT: process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD",
    HOME: RUN,
    USERPROFILE: RUN,
    APPDATA: join(RUN, "appdata"),
    LOCALAPPDATA: join(RUN, "localappdata"),
    TEMP: TEMP_DIR,
    TMP: TEMP_DIR,
    XDG_CONFIG_HOME: join(RUN, "xdg-config"),
    XDG_DATA_HOME: join(RUN, "xdg-data"),
    XDG_STATE_HOME: join(RUN, "xdg-state"),
    XDG_CACHE_HOME: join(RUN, "xdg-cache"),
    PI_CODING_AGENT_DIR: AGENT_DIR,
    PI_CODING_AGENT_SESSION_DIR: join(AGENT_DIR, "sessions"),
    PI_FORGE_DATA_DIR: join(RUN, "forge-data"),
    PI_OFFLINE: "1",
    OFFLINE_NETWORK_LOG: NETWORK_LOG,
  };

  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), CHILD_FLAG], {
    cwd: WORK,
    env: childEnv,
    stdio: "inherit",
    windowsHide: true,
  });
  child.on("error", (error) => {
    console.error("probe child spawn error:", error);
    process.exit(1);
  });
  child.on("exit", (code) => process.exit(code ?? 1));
} else {
  await childMain();
}

/* ------------------------------------------------------------------ */
/* Child                                                               */
/* ------------------------------------------------------------------ */

async function childMain() {
  if (!existsSync(GUARD)) throw new Error(`network guard missing: ${GUARD}`);

  function systemTextOfMessages(messages) {
    return (Array.isArray(messages) ? messages : [])
      .filter((m) => m && m.role === "system")
      .map(messageText)
      .join("\n");
  }

  function classifyRequest(pathname, body) {
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const systemText = systemTextOfMessages(messages);
    const lastUser = [...messages].reverse().find((m) => m && m.role === "user");
    const lastUserText = messageText(lastUser);
    if (body.model === "alt" || pathname.startsWith("/v1-alt")) return "independentSummary";
    if (lastUserText.includes("[[PROBE_PREFIX_SUMMARY]]")) return "prefixSummary";
    if (tools.length > 0) return "normalChat";
    if (systemText.includes("[[PROBE_EXTENSION_SUMMARY")) return "extensionSummary";
    if (systemText.includes("You are a context summarization assistant.")) return "defaultSummary";
    return "other";
  }

  const BASE_RAW_USAGE = {
    normalChat: { prompt: 1200, completion: 80, cached: 400, cacheWrite: 100 },
    defaultSummary: { prompt: 600, completion: 60, cached: 100, cacheWrite: 50 },
    prefixSummary: { prompt: 650, completion: 70, cached: 450, cacheWrite: 80 },
    extensionSummary: { prompt: 500, completion: 40, cached: 50, cacheWrite: 25 },
    independentSummary: { prompt: 300, completion: 40, cached: 0, cacheWrite: 0 },
    other: { prompt: 100, completion: 10, cached: 0, cacheWrite: 0 },
  };

  function pickRawUsage(kind, count, scenario, body) {
    if (scenario === "default-network-error-retry" && kind === "defaultSummary" && count === 1) {
      return { prompt: 700, completion: 8, cached: 0, cacheWrite: 0 };
    }
    if (scenario === "independent-call-error-fallback" && kind === "independentSummary") {
      return { prompt: 300, completion: 6, cached: 0, cacheWrite: 0 };
    }
    // Post-compaction normal chat gets a slightly different usage so diffs are visible.
    if (kind === "normalChat" && messageText(body.messages?.[body.messages.length - 1]).includes("[[CHAT-3]]")) {
      return { prompt: 1300, completion: 90, cached: 500, cacheWrite: 100 };
    }
    return BASE_RAW_USAGE[kind] ?? BASE_RAW_USAGE.other;
  }

  function sseUsage(raw) {
    return {
      prompt_tokens: raw.prompt,
      completion_tokens: raw.completion,
      total_tokens: raw.prompt + raw.completion,
      prompt_tokens_details: {
        cached_tokens: raw.cached,
        cache_write_tokens: raw.cacheWrite,
      },
    };
  }

  function defaultResponder(ctx) {
    const { kind, body, count } = ctx;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const systemText = systemTextOfMessages(messages);
    const lastUserText = messageText([...messages].reverse().find((m) => m && m.role === "user"));
    if (kind === "normalChat") {
      if (lastUserText.includes("[[CHAT-2]]")) return { type: "sseText", text: "ack2", finish: "stop" };
      if (lastUserText.includes("[[CHAT-3]]")) return { type: "sseText", text: "ack3", finish: "stop" };
      return {
        type: "sseText",
        text: "assistant-one-ack " + "detail ".repeat(10),
        finish: "stop",
      };
    }
    if (kind === "defaultSummary") {
      return { type: "sseText", text: "default summary text", finish: "stop" };
    }
    if (kind === "prefixSummary") {
      return { type: "sseText", text: "prefix summary text", finish: "stop" };
    }
    if (kind === "extensionSummary") {
      const match = /\[\[PROBE_EXTENSION_SUMMARY:([^\]]+)\]\]/.exec(systemText);
      return {
        type: "sseText",
        text: match ? `${match[1]} summary text` : `extension summary ${count} text`,
        finish: "stop",
      };
    }
    if (kind === "independentSummary") {
      const match = /\[\[PROBE_EXTENSION_SUMMARY:([^\]]+)\]\]/.exec(systemText);
      return {
        type: "sseText",
        text: match ? `${match[1]} summary text` : "independent alt summary text",
        finish: "stop",
      };
    }
    return { type: "sseText", text: "other synthetic response", finish: "stop" };
  }

  function normalizeBilled(raw, model) {
    const input = Math.max(0, raw.prompt - raw.cached - raw.cacheWrite);
    const output = raw.completion;
    const cacheRead = raw.cached;
    const cacheWrite = raw.cacheWrite;
    const totalTokens = input + output + cacheRead + cacheWrite;
    const rates = model?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const cost = {
      input: (rates.input / 1e6) * input,
      output: (rates.output / 1e6) * output,
      cacheRead: (rates.cacheRead / 1e6) * cacheRead,
      cacheWrite: (rates.cacheWrite / 1e6) * cacheWrite,
    };
    cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
    return {
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
      cost,
    };
  }

  function sendSse(res, spec, rawUsage, modelId) {
    const id = `chatcmpl-probe-${++fixtureState.requestSerial}`;
    const created = Math.floor(Date.now() / 1000);
    const base = { id, object: "chat.completion.chunk", created, model: modelId };
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-request-id": id,
    });
    if (spec.type === "sseToolCall") {
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_probe_1",
                    type: "function",
                    function: {
                      name: spec.toolName ?? "probe_tool",
                      arguments: JSON.stringify(spec.arguments ?? { value: "from-summary" }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
          usage: sseUsage(rawUsage),
        })}\n\n`,
      );
    } else {
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: spec.text ?? "" },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: {}, finish_reason: spec.finish ?? "stop" }],
          usage: sseUsage(rawUsage),
        })}\n\n`,
      );
    }
    res.write("data: [DONE]\n\n");
    res.end();
  }

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        let body;
        try {
          body = rawBody ? JSON.parse(rawBody) : {};
        } catch (error) {
          fixtureState.serverErrors.push({ scenario: fixtureState.activeScenario, error: `bad json: ${errorText(error)}` });
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "bad json" } }));
          return;
        }
        const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (req.method !== "POST" || !pathname.endsWith("/chat/completions")) {
          fixtureState.serverErrors.push({ scenario: fixtureState.activeScenario, error: `unexpected request ${req.method} ${pathname}` });
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "not found" } }));
          return;
        }
        const scenario = fixtureState.activeScenario ?? "unknown";
        const kind = classifyRequest(pathname, body);
        const key = `${scenario}::${kind}`;
        const count = (fixtureState.kindCounts.get(key) ?? 0) + 1;
        fixtureState.kindCounts.set(key, count);
        const raw = pickRawUsage(kind, count, scenario, body);
        const billingModel = body.model === "alt" ? fixtureState.modelRefs.alt : fixtureState.modelRefs.main;
        const spec =
          (fixtureState.scenarioResponder
            ? fixtureState.scenarioResponder({ scenario, kind, count, body, pathname, raw })
            : null) ?? defaultResponder({ scenario, kind, count, body, pathname, raw });

        const selectedHeaders = {};
        for (const [name, value] of Object.entries(req.headers)) {
          const lower = name.toLowerCase();
          if (
            [
              "authorization",
              "content-type",
              "user-agent",
              "x-client-request-id",
              "x-session-affinity",
              "x-session-id",
              "session_id",
              "x-title",
              "x-api-key",
              "x-stainless-retry-count",
            ].includes(lower)
          ) {
            selectedHeaders[lower] =
              lower === "authorization" || lower === "x-api-key"
                ? value
                  ? "<redacted>"
                  : null
                : value ?? null;
          }
        }

        fixtureState.serverRequests.push({
          index: fixtureState.serverRequests.length,
          scenario,
          kind,
          kindCount: count,
          path: pathname,
          method: req.method,
          modelId: body.model ?? null,
          rawUsage: raw,
          billed: normalizeBilled(raw, billingModel),
          responseSpec: {
            type: spec.type,
            finish: spec.finish ?? null,
            text: spec.text ?? null,
            toolName: spec.toolName ?? null,
            arguments: spec.arguments ?? null,
          },
          headers: selectedHeaders,
          body,
        });
        sendSse(res, spec, raw, body.model ?? "probe-model");
      } catch (error) {
        fixtureState.serverErrors.push({ scenario: fixtureState.activeScenario, error: errorText(error) });
        try {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: errorText(error) } }));
        } catch {
          // response already ended
        }
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  fixtureState.port = port;
  process.env.OFFLINE_LOCAL_PORT = String(port);
  process.env.PI_INTERACTIVE_PROVIDER_PORT = String(port);
  process.env.OFFLINE_NETWORK_LOG = NETWORK_LOG;

  // Install the network guard before importing/using any Pi module.
  const require = createRequire(import.meta.url);
  require(GUARD);

  let outFile = join(EVIDENCE_DIR, "provider-probe.json");
  let fatal = null;
  try {
    outFile = await runAll();
  } catch (error) {
    fatal = { message: errorText(error), stack: error?.stack ?? null };
  }

  await new Promise((resolve) => server.close(resolve));

  let networkLogLines = [];
  if (existsSync(NETWORK_LOG)) {
    networkLogLines = readFileSync(NETWORK_LOG, "utf8")
      .split(/\r?\n/)
      .filter(Boolean);
  }
  const networkEntries = [];
  for (const line of networkLogLines) {
    try {
      networkEntries.push(JSON.parse(line));
    } catch {
      networkEntries.push({ raw: line });
    }
  }
  const networkKinds = {};
  for (const entry of networkEntries) {
    const kind = entry?.kind ?? "unknown";
    networkKinds[kind] = (networkKinds[kind] ?? 0) + 1;
  }
  const deniedEntries = networkEntries.filter((entry) => entry?.kind !== "allowed-loopback");
  const ports = [...new Set(networkEntries.filter((e) => e?.kind === "allowed-loopback").map((e) => e.port))];
  const networkSummary = {
    logPath: NETWORK_LOG,
    entryCount: networkEntries.length,
    kinds: networkKinds,
    ports,
    deniedEntries,
    allAllowedLoopback:
      networkEntries.length > 0 &&
      deniedEntries.length === 0 &&
      ports.length === 1 &&
      Number(ports[0]) === Number(fixtureState.port),
    serverRequestCount: fixtureState.serverRequests.length,
    guardPath: GUARD,
    caveat: "Best-effort Node guard: intercepts common net.Socket/DNS calls only; not an OS egress sandbox.",
  };
  writeFileSync(join(EVIDENCE_DIR, "network.jsonl"), networkLogLines.join("\n") + (networkLogLines.length ? "\n" : ""));
  if (fatal) {
    writeFileSync(
      outFile,
      JSON.stringify(
        {
          probe: "compaction-provider-contract",
          generatedAt: new Date().toISOString(),
          fatal,
          serverErrors: fixtureState.serverErrors,
          serverRequestCount: fixtureState.serverRequests.length,
          network: networkSummary,
        },
        null,
        2,
      ),
    );
    console.error("probe fatal:", fatal.message);
    process.exit(1);
  }
  const written = JSON.parse(readFileSync(outFile, "utf8"));
  written.network = networkSummary;
  written.summary.checks.network_guard_all_allowed_loopback = networkSummary.allAllowedLoopback;
  written.summary.checks.network_guard_connection_count = networkSummary.entryCount;
  written.summary.checks.network_guard_note =
    "Guard logs per TCP connection; serverRequestCount may exceed entryCount under HTTP keep-alive.";
  writeFileSync(outFile, JSON.stringify(written, null, 2));
  if (!networkSummary.allAllowedLoopback) {
    console.error("probe network guard violation:", JSON.stringify(networkSummary));
    process.exit(1);
  }
  if (fixtureState.serverErrors.length > 0) {
    console.error("probe server errors:", JSON.stringify(fixtureState.serverErrors));
    process.exit(1);
  }
  process.exit(0);
}

async function runAll() {
  const { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager, convertToLlm } =
    await import("@earendil-works/pi-coding-agent");
  const { getSupportedThinkingLevels, getCurrentTools, getCurrentSystemPrompt } =
    await import("@earendil-works/pi-ai");

  const baseUrlMain = "http://127.0.0.1:" + process.env.OFFLINE_LOCAL_PORT + "/v1";
  const baseUrlAlt = "http://127.0.0.1:" + process.env.OFFLINE_LOCAL_PORT + "/v1-alt";

  const compatProbe = {
    sendSessionAffinityHeaders: true,
    promptCacheKeyMode: "enabled",
    sessionAffinityFormat: "openai",
  };

  const modelsConfig = {
    providers: {
      "probe-local": {
        baseUrl: baseUrlMain,
        api: "openai-completions",
        apiKey: "fixture-local-api-key",
        compat: compatProbe,
        models: [
          {
            id: "main",
            name: "Probe Main",
            reasoning: false,
            input: ["text"],
            cost: { input: 10, output: 20, cacheRead: 1, cacheWrite: 15 },
            contextWindow: 100000,
            maxTokens: 512,
            compat: compatProbe,
          },
          {
            id: "compact-alt",
            name: "Probe Compact Alt (same provider)",
            reasoning: true,
            input: ["text"],
            cost: { input: 8, output: 16, cacheRead: 0.8, cacheWrite: 12 },
            contextWindow: 8192,
            maxTokens: 256,
            thinkingLevelMap: { xhigh: "xhigh" },
            compat: compatProbe,
          },
        ],
      },
      "probe-alt": {
        baseUrl: baseUrlAlt,
        api: "openai-completions",
        apiKey: "fixture-alt-api-key",
        compat: compatProbe,
        models: [
          {
            id: "alt",
            name: "Probe Alt",
            reasoning: true,
            input: ["text"],
            cost: { input: 5, output: 7, cacheRead: 0.5, cacheWrite: 2 },
            contextWindow: 8192,
            maxTokens: 256,
            thinkingLevelMap: {
              minimal: "alt-minimal",
              low: "alt-low",
              medium: "alt-medium",
              high: "alt-high",
              xhigh: "alt-xhigh",
              max: null,
            },
            compat: compatProbe,
          },
        ],
      },
      "probe-noauth": {
        baseUrl: "http://127.0.0.1:" + process.env.OFFLINE_LOCAL_PORT + "/v1-ghost",
        api: "openai-completions",
        apiKey: "$PROBE_NEVER_SET_API_KEY",
        compat: compatProbe,
        models: [
          {
            id: "ghost",
            name: "Probe Ghost (missing env key)",
            reasoning: false,
            input: ["text"],
            cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
            contextWindow: 4096,
            maxTokens: 256,
            compat: compatProbe,
          },
        ],
      },
    },
  };
  writeFileSync(join(AGENT_DIR, "models.json"), JSON.stringify(modelsConfig, null, 2));
  writeFileSync(join(AGENT_DIR, "auth.json"), "{}\n");

  // Must be after network guard is installed.
  const modelRuntime = await ModelRuntime.create({
    authPath: join(AGENT_DIR, "auth.json"),
    modelsPath: join(AGENT_DIR, "models.json"),
    allowModelNetwork: false,
  });
  const registryFacade = new ModelRegistry(modelRuntime);
  const mainModel = modelRuntime.getModel("probe-local", "main");
  const altModel = modelRuntime.getModel("probe-alt", "alt");
  const compactAltModel = modelRuntime.getModel("probe-local", "compact-alt");
  fixtureState.modelRefs.main = mainModel;
  fixtureState.modelRefs.alt = altModel;

  /* ------------------------ catalog evidence ------------------------ */

  const customProviders = new Set(["probe-local", "probe-alt", "probe-noauth"]);
  const allModels = registryFacade.getAll();
  const availableModels = registryFacade.getAvailable();
  const refs = (list) => list.map((m) => `${m.provider}/${m.id}`);
  const safeAuth = async (provider, id) => {
    try {
      const result = await registryFacade.getApiKeyAndHeaders({
        provider,
        id,
        baseUrl: provider === "probe-alt" ? baseUrlAlt : baseUrlMain,
      });
      return {
        ok: result.ok ?? null,
        apiKeyPresent: typeof result.apiKey === "string" && result.apiKey.length > 0,
        apiKeySource: result.apiKeySource ?? result.source ?? null,
        hasHeaders: !!result.headers,
        error: result.error ? String(result.error) : null,
      };
    } catch (error) {
      return { threw: true, error: errorText(error) };
    }
  };

  const catalog = {
    modelRuntimeCreateError: modelRuntime.getError?.() ?? null,
    models: {
      main: mainModel ? { provider: mainModel.provider, id: mainModel.id, cost: mainModel.cost, reasoning: mainModel.reasoning } : null,
      alt: altModel ? { provider: altModel.provider, id: altModel.id, cost: altModel.cost, reasoning: altModel.reasoning, thinkingLevelMap: altModel.thinkingLevelMap } : null,
      compactAlt: compactAltModel ? { provider: compactAltModel.provider, id: compactAltModel.id, reasoning: compactAltModel.reasoning, thinkingLevelMap: compactAltModel.thinkingLevelMap } : null,
    },
    getAllCount: allModels.length,
    allCustomRefs: refs(allModels.filter((m) => customProviders.has(m.provider))),
    getAvailableCount: availableModels.length,
    availableRefs: refs(availableModels),
    find: {
      "probe-local/main": registryFacade.find("probe-local", "main") ? "found" : "missing",
      "probe-alt/alt": registryFacade.find("probe-alt", "alt") ? "found" : "missing",
      "probe-noauth/ghost": registryFacade.find("probe-noauth", "ghost") ? "found" : "missing",
      "probe-local/compact-alt": registryFacade.find("probe-local", "compact-alt") ? "found" : "missing",
      "probe-local/MAIN_case": registryFacade.find("probe-local", "MAIN") ? "found" : "missing",
      "probe-local/alt_wrong_provider": registryFacade.find("probe-local", "alt") ? "found" : "missing",
      "probe-alt/main_wrong_provider": registryFacade.find("probe-alt", "main") ? "found" : "missing",
    },
    auth: {},
    thinkingLevels: {
      "probe-local/main": mainModel ? [...getSupportedThinkingLevels(mainModel)] : null,
      "probe-local/compact-alt": compactAltModel ? [...getSupportedThinkingLevels(compactAltModel)] : null,
      "probe-alt/alt": altModel ? [...getSupportedThinkingLevels(altModel)] : null,
      "probe-noauth/ghost": registryFacade.find("probe-noauth", "ghost")
        ? [...getSupportedThinkingLevels(registryFacade.find("probe-noauth", "ghost"))]
        : null,
    },
    apiKeyAndHeaders: {
      "probe-local": await safeAuth("probe-local", "main"),
      "probe-alt": await safeAuth("probe-alt", "alt"),
      "probe-noauth": await safeAuth("probe-noauth", "ghost"),
    },
  };
  for (const [provider, id] of [
    ["probe-local", "main"],
    ["probe-alt", "alt"],
    ["probe-noauth", "ghost"],
  ]) {
    const model = registryFacade.find(provider, id);
    let status = null;
    try {
      status = registryFacade.getProviderAuthStatus(provider);
    } catch (error) {
      status = { threw: true, error: errorText(error) };
    }
    let configured = null;
    try {
      configured = model ? registryFacade.hasConfiguredAuth(model) : null;
    } catch (error) {
      configured = { threw: true, error: errorText(error) };
    }
    catalog.auth[`${provider}/${id}`] = {
      hasConfiguredAuth: configured,
      providerAuthStatus: status,
      inGetAvailable: availableModels.some((m) => m.provider === provider && m.id === id),
      inGetAll: allModels.some((m) => m.provider === provider && m.id === id),
    };
  }

  /* --------------------- extension helpers -------------------------- */

  function sanitizeErrorObject(error) {
    if (!error || typeof error !== "object") return { error: String(error) };
    return {
      extensionPath: error.extensionPath ?? null,
      event: error.event ?? null,
      error: error.error ?? errorText(error),
      stack: error.stack ? String(error.stack).split(/\r?\n/).slice(0, 6).join("\n") : null,
    };
  }

  function summarizeCompactionResult(result) {
    if (!result) return null;
    return {
      summary: result.summary ?? null,
      summaryLength: typeof result.summary === "string" ? result.summary.length : null,
      firstKeptEntryId: result.firstKeptEntryId ?? null,
      tokensBefore: result.tokensBefore ?? null,
      estimatedTokensAfter: result.estimatedTokensAfter ?? null,
      usage: result.usage ?? null,
      details: result.details ?? null,
    };
  }

  function eventRecord(ev) {
    if (!ev || typeof ev !== "object") return { raw: ev };
    const out = { type: ev.type };
    if ("reason" in ev) out.reason = ev.reason;
    if ("aborted" in ev) out.aborted = ev.aborted;
    if ("willRetry" in ev) out.willRetry = ev.willRetry;
    if ("errorMessage" in ev) out.errorMessage = ev.errorMessage ?? null;
    if (ev.result) out.result = summarizeCompactionResult(ev.result);
    for (const key of ["attempt", "maxAttempts", "delayMs", "fromExtension"]) {
      if (key in ev) out[key] = ev[key];
    }
    return out;
  }

  function makeRecorder(state) {
    return {
      name: "probe-recorder",
      factory(pi) {
        pi.registerTool({
          name: "probe_tool",
          label: "Probe tool",
          description: "Synthetic probe tool that records only if the host executes it.",
          parameters: {
            type: "object",
            properties: { value: { type: "string" } },
            required: ["value"],
            additionalProperties: false,
          },
          async execute(_toolCallId, args) {
            state.toolExecutions.push({ args: jsonClone(args), at: new Date().toISOString() });
            return {
              content: [{ type: "text", text: `probe-tool-ran:${args?.value ?? ""}` }],
              details: { synthetic: true },
            };
          },
        });

        pi.on("session_before_compact", (event, ctx) => {
          let projection = null;
          let projectionSystemText = "";
          let projectionTools = [];
          try {
            projection = ctx.sessionManager.buildSessionProjection();
            projectionSystemText = getCurrentSystemPrompt(projection.messages) ?? "";
            projectionTools = getCurrentTools(projection.messages).map((t) => t.name);
          } catch (error) {
            state.hookCalls.push({
              extensionPath: "probe-recorder",
              projectionError: errorText(error),
            });
          }
          const ctxSystemPrompt = ctx.getSystemPrompt();
          state.hookCalls.push({
            extensionPath: "probe-recorder",
            event: {
              type: event.type,
              reason: event.reason,
              customInstructions: event.customInstructions ?? null,
              willRetry: event.willRetry ?? null,
              branchEntryCount: event.branchEntries?.length ?? null,
            },
            preparation: {
              firstKeptEntryId: event.preparation.firstKeptEntryId,
              summarizedMessageCount: event.preparation.messagesToSummarize.length,
              summarizedRoles: event.preparation.messagesToSummarize.map((m) => m.role),
              summarizedTextSnippet: event.preparation.messagesToSummarize
                .map((m) => messageText(m))
                .join(" | ")
                .slice(0, 240),
              turnPrefixCount: event.preparation.turnPrefixMessages.length,
              isSplitTurn: event.preparation.isSplitTurn,
              tokensBefore: event.preparation.tokensBefore,
              previousSummaryPresent: !!event.preparation.previousSummary,
              settings: event.preparation.settings ?? null,
            },
            ctx: {
              model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
              thinkingLevel: ctx.thinkingLevel ?? null,
              activeTools: pi.getActiveTools(),
              allTools: pi.getAllTools().map((t) => t.name),
              systemPromptLength: ctxSystemPrompt.length,
              systemPromptHash: sha(ctxSystemPrompt),
              projectionRoles: projection?.messages?.map((m) => m.role) ?? null,
              projectionSystemPromptLength: projectionSystemText.length,
              projectionSystemPromptHash: sha(projectionSystemText),
              projectionTools,
              sessionId: ctx.sessionManager.getSessionId(),
              isIdle: ctx.isIdle?.() ?? null,
            },
          });
          return undefined;
        });

        pi.on("session_compact", (event) => {
          state.sessionCompact.push({
            compactionEntry: event.compactionEntry
              ? {
                  id: event.compactionEntry.id,
                  summary: event.compactionEntry.summary,
                  summaryLength: event.compactionEntry.summary?.length ?? null,
                  fromHook: event.compactionEntry.fromHook ?? null,
                  usage: event.compactionEntry.usage ?? null,
                  details: event.compactionEntry.details ?? null,
                }
              : null,
            fromExtension: event.fromExtension ?? null,
            reason: event.reason ?? null,
            willRetry: event.willRetry ?? null,
          });
        });

        pi.on("session_compact_failed", (event) => {
          state.sessionCompactFailed.push({
            reason: event.reason ?? null,
            errorMessage: event.errorMessage ?? null,
            aborted: event.aborted ?? null,
            willRetry: event.willRetry ?? null,
            fromExtension: event.fromExtension ?? null,
          });
        });
      },
    };
  }

  function makeProviderFactory(name, handler) {
    return {
      name,
      factory(pi) {
        pi.on("session_before_compact", async (event, ctx) => handler(event, ctx, pi));
      },
    };
  }

  function assistantText(response) {
    if (!response || !Array.isArray(response.content)) return "";
    return response.content
      .filter((block) => block && block.type === "text")
      .map((block) => block.text ?? "")
      .join("");
  }

  async function callSummaryModel({
    ctx,
    event,
    state,
    extensionName,
    mode,
    target = "main",
    instructionText,
    reasoning,
    cacheRetention,
    passSessionId,
  }) {
    let model;
    if (target === "alt") model = ctx.modelRegistry.find("probe-alt", "alt");
    else if (target === "compact-alt") model = ctx.modelRegistry.find("probe-local", "compact-alt");
    else if (typeof target === "string" && target.includes("/")) {
      const [provider, id] = target.split("/");
      model = ctx.modelRegistry.find(provider, id);
    } else model = ctx.model;
    const callRecord = {
      extensionName,
      target,
      model: model ? `${model.provider}/${model.id}` : null,
      mode,
      reasoning: reasoning ?? null,
      cacheRetention: cacheRetention ?? null,
      passSessionId: !!passSessionId,
      stopReason: null,
      errorMessage: null,
      contentText: null,
      contentBlockTypes: null,
      usage: null,
      error: null,
    };
    if (!model) {
      callRecord.error = `model not resolvable: ${target}`;
      state.providerCalls.push(callRecord);
      return { model: null, response: null, error: new Error(callRecord.error) };
    }
    let context;
    if (mode === "prefix") {
      const projection = ctx.sessionManager.buildSessionProjection();
      const prefixMessages = convertToLlm(projection.messages);
      context = {
        messages: [
          ...prefixMessages,
          {
            role: "user",
            content: [{ type: "text", text: instructionText }],
            timestamp: Date.now(),
          },
        ],
      };
      callRecord.prefixMessageCount = prefixMessages.length;
      callRecord.projectionMessageRoles = projection.messages.map((m) => m.role);
      callRecord.convertedMessageRoles = prefixMessages.map((m) => m.role);
      callRecord.prefixSystemHash = sha(getCurrentSystemPrompt(prefixMessages) ?? "");
      callRecord.prefixTools = getCurrentTools(prefixMessages).map((t) => t.name);
    } else {
      context = {
        systemPrompt: `[[PROBE_EXTENSION_SUMMARY:${extensionName}]] You are a probe summary provider. Return synthetic summary text only.`,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: instructionText }],
            timestamp: Date.now(),
          },
        ],
        tools: [],
      };
    }
    const options = { signal: event.signal };
    if (reasoning !== undefined) options.reasoning = reasoning;
    if (cacheRetention !== undefined) options.cacheRetention = cacheRetention;
    if (passSessionId) options.sessionId = ctx.sessionManager.getSessionId();
    try {
      const stream = ctx.modelRegistry.streamSimple(model, context, options);
      const response = await stream.result();
      callRecord.stopReason = response?.stopReason ?? null;
      callRecord.errorMessage = response?.errorMessage ?? null;
      callRecord.contentText = assistantText(response);
      callRecord.contentBlockTypes = Array.isArray(response?.content)
        ? response.content.map((b) => b?.type ?? null)
        : null;
      callRecord.usage = jsonClone(response?.usage ?? null);
      callRecord.rawStopReason = response?.rawStopReason ?? null;
      state.providerCalls.push(callRecord);
      return { model, response, error: null };
    } catch (error) {
      callRecord.error = errorText(error);
      state.providerCalls.push(callRecord);
      return { model, response: null, error };
    }
  }

  function compactionResultFromCall(call, event, summary, details) {
    return {
      compaction: {
        summary,
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        usage: call.response?.usage ? jsonClone(call.response.usage) : undefined,
        details,
      },
    };
  }

  function providerDetails(call, extensionName, extra = {}) {
    return {
      probeProvider: {
        extension: extensionName,
        model: call.model ? `${call.model.provider}/${call.model.id}` : null,
        mode: call.record?.mode ?? null,
        ...extra,
      },
      ...extra,
    };
  }

  function snapshotSession(session) {
    const entries = session.sessionManager.getEntries();
    const compactionEntries = entries
      .filter((entry) => entry.type === "compaction")
      .map((entry) => ({
        id: entry.id,
        parentId: entry.parentId ?? null,
        summary: entry.summary ?? null,
        summaryLength: typeof entry.summary === "string" ? entry.summary.length : null,
        firstKeptEntryId: entry.firstKeptEntryId ?? null,
        tokensBefore: entry.tokensBefore ?? null,
        fromHook: entry.fromHook ?? null,
        usage: entry.usage ?? null,
        details: entry.details ?? null,
        hasSystemMessage: !!entry.systemMessage,
        topLevelKeys: Object.keys(entry).sort(),
        hasTopLevelProvider: Object.prototype.hasOwnProperty.call(entry, "provider"),
        hasTopLevelModel: Object.prototype.hasOwnProperty.call(entry, "model"),
        hasTopLevelCost: Object.prototype.hasOwnProperty.call(entry, "cost"),
      }));
    return {
      model: session.model ? `${session.model.provider}/${session.model.id}` : null,
      thinkingLevel: session.thinkingLevel ?? null,
      activeTools: session.getActiveToolNames?.() ?? null,
      availableThinkingLevels: session.getAvailableThinkingLevels?.() ?? null,
      stats: session.getSessionStats(),
      entryTypes: entries.map((entry) => entry.type),
      compactionEntries,
      usageEntries: entries
        .filter((entry) => entry.type === "usage")
        .map((entry) => ({
          id: entry.id,
          kind: entry.kind ?? null,
          provider: entry.provider ?? null,
          model: entry.model ?? null,
          usage: entry.usage ?? null,
          note: entry.note ?? null,
        })),
      sessionId: session.sessionManager.getSessionId(),
      sessionFile: session.sessionFile ?? null,
    };
  }

  function emptyUsage() {
    return {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: 0,
    };
  }

  function normalizeUsage(u) {
    if (!u) return emptyUsage();
    return {
      input: u.input ?? 0,
      output: u.output ?? 0,
      cacheRead: u.cacheRead ?? 0,
      cacheWrite: u.cacheWrite ?? 0,
      totalTokens: u.totalTokens ?? (u.input ?? 0) + (u.output ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0),
      cost: typeof u.cost === "number" ? u.cost : u.cost?.total ?? 0,
    };
  }

  function addUsage(a, b) {
    const x = normalizeUsage(a);
    const y = normalizeUsage(b);
    return {
      input: x.input + y.input,
      output: x.output + y.output,
      cacheRead: x.cacheRead + y.cacheRead,
      cacheWrite: x.cacheWrite + y.cacheWrite,
      totalTokens: x.totalTokens + y.totalTokens,
      cost: x.cost + y.cost,
    };
  }

  function subtractUsage(a, b) {
    const x = normalizeUsage(a);
    const y = normalizeUsage(b);
    return {
      input: x.input - y.input,
      output: x.output - y.output,
      cacheRead: x.cacheRead - y.cacheRead,
      cacheWrite: x.cacheWrite - y.cacheWrite,
      totalTokens: x.totalTokens - y.totalTokens,
      cost: x.cost - y.cost,
    };
  }

  function statsTokensObject(stats) {
    const t = stats?.tokens ?? {};
    return {
      input: t.input ?? 0,
      output: t.output ?? 0,
      cacheRead: t.cacheRead ?? 0,
      cacheWrite: t.cacheWrite ?? 0,
      totalTokens: t.total ?? (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWrite ?? 0),
      cost: stats?.cost ?? 0,
    };
  }

  function sumBilled(requests) {
    let total = emptyUsage();
    for (const r of requests) total = addUsage(total, r.billed);
    return total;
  }

  function stripBodyForEvidence(body) {
    // Bodies are entirely synthetic; keep full wire messages/tools for prefix comparison.
    return jsonClone(body);
  }

  function requestDigest(req) {
    const messages = Array.isArray(req.body.messages) ? req.body.messages : [];
    const tools = Array.isArray(req.body.tools) ? req.body.tools : [];
    const systemMessages = messages.filter((m) => m.role === "system" || m.role === "developer");
    const lastUser = [...messages].reverse().find((m) => m.role === "user");
    return {
      index: req.index,
      kind: req.kind,
      kindCount: req.kindCount,
      path: req.path,
      modelId: req.modelId,
      responseSpec: req.responseSpec,
      rawUsage: req.rawUsage,
      billed: req.billed,
      headers: req.headers,
      bodyKeys: Object.keys(req.body).sort(),
      messageRoles: messages.map((m) => m.role),
      messageCount: messages.length,
      toolCount: tools.length,
      toolNames: tools.map((t) => t?.function?.name ?? null),
      systemText: systemMessages.map(messageText).join("\n---\n"),
      systemTextLength: systemMessages.map(messageText).join("\n---\n").length,
      systemTextHash: sha(systemMessages.map(messageText).join("\n---\n")),
      lastUserText: lastUser ? messageText(lastUser) : null,
      prompt_cache_key: req.body.prompt_cache_key ?? null,
      prompt_cache_retention: req.body.prompt_cache_retention ?? null,
      reasoning_effort: req.body.reasoning_effort ?? null,
      max_completion_tokens: req.body.max_completion_tokens ?? null,
      max_tokens: req.body.max_tokens ?? null,
      stream: req.body.stream ?? null,
      body: stripBodyForEvidence(req.body),
    };
  }

  /* --------------------------- scenarios ---------------------------- */

  const BASE_SETTINGS = {
    compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 50 },
    retry: {
      enabled: false,
      maxRetries: 0,
      baseDelayMs: 1,
      maxAgentDelayMs: 10,
      provider: { maxRetries: 0, maxRetryDelayMs: 1 },
    },
    providerRetry: { maxRetries: 0 },
    cacheWarming: "off",
    defaultProjectTrust: "always",
    enableAnalytics: false,
    compactionCosts: false,
  };

  const scenarioDefs = [
    {
      name: "baseline-default",
      description:
        "No summary provider extension. Compare Pi default summarization request to the last real chat request; count requests and usage.",
      prompts: [TURN1_USER, TURN2_USER],
      followupPrompt: TURN3_USER,
    },
    {
      name: "prefix-reuse",
      description:
        "Extension reconstructs the current chat prefix from public session projection + convertToLlm, appends a summary instruction, and calls the current model with the session id.",
      prompts: [TURN1_USER, TURN2_USER],
      followupPrompt: TURN3_USER,
      providers(state) {
        return [
          [
            "probe-prefix",
            async (event, ctx) => {
              const call = await callSummaryModel({
                ctx,
                event,
                state,
                extensionName: "probe-prefix",
                mode: "prefix",
                target: "main",
                instructionText:
                  "[[PROBE_PREFIX_SUMMARY]] Summarize the preceding conversation for context compaction. Output synthetic summary text only.",
                passSessionId: true,
              });
              if (call.error) throw call.error;
              if (!call.response || call.response.stopReason !== "stop") {
                throw new Error(`prefix summary upstream failed: ${call.response?.stopReason ?? "none"} ${call.response?.errorMessage ?? ""}`);
              }
              const summary = assistantText(call.response);
              return compactionResultFromCall(
                { ...call, record: { mode: "prefix" } },
                event,
                summary,
                {
                  probeProvider: {
                    extension: "probe-prefix",
                    model: `${call.model.provider}/${call.model.id}`,
                    mode: "prefix-reuse",
                    passSessionId: true,
                    prefixSummary: true,
                  },
                },
              );
            },
          ],
        ];
      },
    },
    {
      name: "independent-model",
      description:
        "Extension resolves an independent authorized model via the catalog and calls it with its own model/thinking level and no session reuse.",
      prompts: [TURN1_USER, TURN2_USER],
      followupPrompt: TURN3_USER,
      providers(state) {
        return [
          [
            "probe-independent",
            async (event, ctx) => {
              const targetModel = ctx.modelRegistry.find("probe-alt", "alt");
              const configured = targetModel ? ctx.modelRegistry.hasConfiguredAuth(targetModel) : false;
              if (!configured) {
                state.providerCalls.push({
                  extensionName: "probe-independent",
                  target: "probe-alt/alt",
                  catalogsCheck: { found: !!targetModel, configured },
                  error: "independent model unavailable according to hasConfiguredAuth",
                });
                throw new Error("independent model probe-alt/alt unavailable");
              }
              const call = await callSummaryModel({
                ctx,
                event,
                state,
                extensionName: "probe-independent",
                mode: "standalone",
                target: "alt",
                instructionText:
                  "[[PROBE_STANDALONE_SUMMARY:probe-independent]] Produce a synthetic independent summary.",
                reasoning: "high",
                cacheRetention: "none",
                passSessionId: false,
              });
              if (call.error) throw call.error;
              if (!call.response || call.response.stopReason !== "stop") {
                throw new Error(`independent summary upstream failed: ${call.response?.stopReason ?? "none"} ${call.response?.errorMessage ?? ""}`);
              }
              const summary = assistantText(call.response);
              return compactionResultFromCall(
                { ...call, record: { mode: "standalone" } },
                event,
                summary,
                {
                  probeProvider: {
                    extension: "probe-independent",
                    model: `${call.model.provider}/${call.model.id}`,
                    mode: "independent-model",
                    requestedThinking: "high",
                    cacheRetention: "none",
                    passSessionId: false,
                  },
                },
              );
            },
          ],
        ];
      },
    },
    {
      name: "multi-provider-last-wins",
      description:
        "Two session_before_compact providers each perform a model call and return a compaction result; record which result is committed and whether both calls are billed/attributed.",
      prompts: [TURN1_USER, TURN2_USER],
      providers(state) {
        const make = (name, target, reasoning) => async (event, ctx) => {
          const call = await callSummaryModel({
            ctx,
            event,
            state,
            extensionName: name,
            mode: "standalone",
            target,
            instructionText: `[[PROBE_STANDALONE_SUMMARY:${name}]] Produce a conflict-test summary.`,
            reasoning,
            cacheRetention: "none",
            passSessionId: false,
          });
          if (call.error) throw call.error;
          if (!call.response || call.response.stopReason !== "stop") {
            throw new Error(`${name} upstream failed: ${call.response?.stopReason ?? "none"} ${call.response?.errorMessage ?? ""}`);
          }
          const summary = assistantText(call.response);
          return compactionResultFromCall(
            { ...call, record: { mode: "standalone" } },
            event,
            summary,
            {
              probeProvider: {
                extension: name,
                model: `${call.model.provider}/${call.model.id}`,
                mode: "conflict-provider",
              },
            },
          );
        };
        return [
          ["probe-provider-a", make("probe-provider-a", "main", undefined)],
          ["probe-provider-b", make("probe-provider-b", "alt", "medium")],
        ];
      },
    },
    {
      name: "multi-provider-cancel-second",
      description:
        "Provider A pays for a summary and returns a compaction result; provider B returns {cancel:true} without a model call. Check request count, commit, and attribution.",
      prompts: [TURN1_USER, TURN2_USER],
      providers(state) {
        return [
          [
            "probe-provider-a",
            async (event, ctx) => {
              const call = await callSummaryModel({
                ctx,
                event,
                state,
                extensionName: "probe-provider-a",
                mode: "standalone",
                target: "main",
                instructionText: "[[PROBE_STANDALONE_SUMMARY:probe-provider-a]] Produce a summary before cancel.",
                cacheRetention: "none",
                passSessionId: false,
              });
              if (call.error) throw call.error;
              return compactionResultFromCall(
                { ...call, record: { mode: "standalone" } },
                event,
                assistantText(call.response),
                { probeProvider: { extension: "probe-provider-a", mode: "before-cancel" } },
              );
            },
          ],
          [
            "probe-provider-b",
            async () => ({ cancel: true }),
          ],
        ];
      },
    },
    {
      name: "multi-provider-throw-second",
      description:
        "Provider A returns a paid summary; provider B performs a paid summary call then throws. Runner error semantics decide whether A is committed and whether B usage is attributed.",
      prompts: [TURN1_USER, TURN2_USER],
      providers(state) {
        return [
          [
            "probe-provider-a",
            async (event, ctx) => {
              const call = await callSummaryModel({
                ctx,
                event,
                state,
                extensionName: "probe-provider-a",
                mode: "standalone",
                target: "main",
                instructionText: "[[PROBE_STANDALONE_SUMMARY:probe-provider-a]] Produce the surviving summary.",
                cacheRetention: "none",
                passSessionId: false,
              });
              if (call.error) throw call.error;
              return compactionResultFromCall(
                { ...call, record: { mode: "standalone" } },
                event,
                assistantText(call.response),
                { probeProvider: { extension: "probe-provider-a", mode: "survives-second-throw" } },
              );
            },
          ],
          [
            "probe-provider-b",
            async (event, ctx) => {
              const call = await callSummaryModel({
                ctx,
                event,
                state,
                extensionName: "probe-provider-b",
                mode: "standalone",
                target: "alt",
                instructionText: "[[PROBE_STANDALONE_SUMMARY:probe-provider-b]] Produce a summary then throw.",
                reasoning: "low",
                cacheRetention: "none",
                passSessionId: false,
              });
              if (call.error) throw call.error;
              throw new Error("probe-provider-b failed after paid model call");
            },
          ],
        ];
      },
    },
    {
      name: "ext-call-then-throw-fallback",
      description:
        "Single provider performs a successful standalone summary call, then throws. Host catches the handler error; if default summarization runs, count both requests and check usage.",
      prompts: [TURN1_USER, TURN2_USER],
      providers(state) {
        return [
          [
            "probe-throw-after-call",
            async (event, ctx) => {
              const call = await callSummaryModel({
                ctx,
                event,
                state,
                extensionName: "probe-throw-after-call",
                mode: "standalone",
                target: "main",
                instructionText: "[[PROBE_STANDALONE_SUMMARY:probe-throw-after-call]] Produce a summary then throw.",
                cacheRetention: "none",
                passSessionId: false,
              });
              if (call.error) throw call.error;
              throw new Error("probe-throw-after-call failed after paid model call");
            },
          ],
        ];
      },
    },
    {
      name: "ext-throw-before-call-fallback",
      description:
        "Single provider throws before any model call. Host should swallow the handler error and run default summarization once.",
      prompts: [TURN1_USER, TURN2_USER],
      providers() {
        return [
          [
            "probe-throw-before-call",
            async () => {
              throw new Error("probe-throw-before-call failed before model call");
            },
          ],
        ];
      },
    },
    {
      name: "ext-cancel",
      description: "Single provider returns {cancel:true} without a model call.",
      prompts: [TURN1_USER, TURN2_USER],
      providers() {
        return [["probe-cancel", async () => ({ cancel: true })]];
      },
    },
    {
      name: "ext-empty-summary",
      description:
        "Single provider returns a compaction result with empty summary and omitted usage, without calling a model. Check host validation/commit.",
      prompts: [TURN1_USER, TURN2_USER],
      providers() {
        return [
          [
            "probe-empty-summary",
            async (event) => ({
              compaction: {
                summary: "",
                firstKeptEntryId: event.preparation.firstKeptEntryId,
                tokensBefore: event.preparation.tokensBefore,
                details: { probeProvider: { extension: "probe-empty-summary", mode: "no-model-empty" } },
              },
            }),
          ],
        ];
      },
    },
    {
      name: "default-toolcall-rejected",
      description:
        "Default summarization request declares no tools; provider returns a tool_call with usage. Check whether host rejects it and whether probe_tool executes.",
      prompts: [TURN1_USER, TURN2_USER],
      responder({ kind }) {
        if (kind === "defaultSummary") {
          return {
            type: "sseToolCall",
            toolName: "probe_tool",
            arguments: { value: "from-default-summary" },
          };
        }
        return null;
      },
    },
    {
      name: "default-length-rejected",
      description:
        "Default summarization response stops with finish_reason=length after returning partial text + usage. Check rejection and usage attribution.",
      prompts: [TURN1_USER, TURN2_USER],
      responder({ kind }) {
        if (kind === "defaultSummary") {
          return { type: "sseText", text: "truncated partial summary", finish: "length" };
        }
        return null;
      },
    },
    {
      name: "default-empty-accepted",
      description:
        "Default summarization response stops normally with empty text and usage. Check whether host accepts an empty default summary.",
      prompts: [TURN1_USER, TURN2_USER],
      responder({ kind }) {
        if (kind === "defaultSummary") {
          return { type: "sseText", text: "", finish: "stop" };
        }
        return null;
      },
    },
    {
      name: "default-network-error-retry",
      description:
        "Retry enabled for default summarization: first summary attempt returns finish_reason=network_error with synthetic usage, second succeeds. Count requests and compare recorded usage.",
      prompts: [TURN1_USER, TURN2_USER],
      settings: {
        retry: {
          enabled: true,
          maxRetries: 1,
          baseDelayMs: 1,
          maxAgentDelayMs: 10,
          provider: { maxRetries: 0, maxRetryDelayMs: 1 },
        },
      },
      responder({ kind, count }) {
        if (kind === "defaultSummary" && count === 1) {
          return { type: "sseText", text: "partial first summary attempt", finish: "network_error" };
        }
        return null;
      },
    },
    {
      name: "independent-call-error-fallback",
      description:
        "Extension calls independent model alt; alt returns finish_reason=network_error with synthetic usage and extension throws. Host falls back to default main-model summarization. Check cross-provider request count and usage.",
      prompts: [TURN1_USER, TURN2_USER],
      responder({ kind }) {
        if (kind === "independentSummary") {
          return { type: "sseText", text: "partial independent alt summary", finish: "network_error" };
        }
        return null;
      },
      providers(state) {
        return [
          [
            "probe-independent-error",
            async (event, ctx) => {
              const call = await callSummaryModel({
                ctx,
                event,
                state,
                extensionName: "probe-independent-error",
                mode: "standalone",
                target: "alt",
                instructionText: "[[PROBE_STANDALONE_SUMMARY:probe-independent-error]] Produce an independent summary that fails.",
                reasoning: "high",
                cacheRetention: "none",
                passSessionId: false,
              });
              if (call.error) throw call.error;
              if (!call.response || call.response.stopReason !== "stop") {
                throw new Error(
                  `independent summary failed: ${call.response?.stopReason ?? "none"} ${call.response?.errorMessage ?? ""}`,
                );
              }
              return compactionResultFromCall(
                { ...call, record: { mode: "standalone" } },
                event,
                assistantText(call.response),
                { probeProvider: { extension: "probe-independent-error", mode: "independent-error" } },
              );
            },
          ],
        ];
      },
    },
  ];

  function serializeEventForState(event) {
    if (!event || typeof event !== "object") return { raw: event };
    if (event.type === "message_update" || event.type === "message_start" || event.type === "tool_execution_update") {
      return null;
    }
    if (event.type === "message_end") {
      const msg = event.message;
      return {
        type: "message_end",
        role: msg?.role ?? null,
        stopReason: msg?.stopReason ?? null,
        errorMessage: msg?.errorMessage ?? null,
        contentTypes: Array.isArray(msg?.content) ? msg.content.map((b) => b?.type) : null,
      };
    }
    if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      return { type: event.type, toolName: event.toolName ?? null, isError: event.isError ?? null };
    }
    if (
      [
        "compaction_start",
        "compaction_end",
        "summarization_retry_scheduled",
        "summarization_retry_attempt_start",
        "summarization_retry_finished",
        "auto_retry_start",
        "auto_retry_end",
      ].includes(event.type)
    ) {
      return eventRecord(event);
    }
    return { type: event.type };
  }

  async function runScenario(def) {
    fixtureState.activeScenario = def.name;
    fixtureState.scenarioResponder = def.responder ?? null;
    const state = {
      scenario: def.name,
      hookCalls: [],
      providerCalls: [],
      sessionCompact: [],
      sessionCompactFailed: [],
      extensionErrors: [],
      toolExecutions: [],
      events: [],
      promptErrors: [],
    };

    const settingsOverrides = def.settings ?? {};
    const settings = SettingsManager.inMemory(
      {
        ...BASE_SETTINGS,
        ...settingsOverrides,
        compaction: { ...BASE_SETTINGS.compaction, ...(settingsOverrides.compaction ?? {}) },
        retry: { ...BASE_SETTINGS.retry, ...(settingsOverrides.retry ?? {}) },
      },
      { projectTrusted: true },
    );

    const providers = def.providers ? def.providers(state) : [];
    const factories = [
      makeRecorder(state),
      ...providers.map(([name, handler]) => makeProviderFactory(name, handler)),
    ];
    const loader = new DefaultResourceLoader({
      cwd: WORK,
      agentDir: AGENT_DIR,
      settingsManager: settings,
      extensionFactories: factories,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();

    const sessionManager = SessionManager.inMemory(WORK);
    let createError = null;
    let session = null;
    let extensionsResult = null;
    try {
      const created = await createAgentSession({
        cwd: WORK,
        agentDir: AGENT_DIR,
        modelRuntime,
        model: mainModel,
        thinkingLevel: "off",
        tools: ["read", "probe_tool"],
        resourceLoader: loader,
        sessionManager,
        settingsManager: settings,
      });
      session = created.session;
      extensionsResult = created.extensionsResult;
    } catch (error) {
      createError = { message: errorText(error), stack: error?.stack?.split(/\r?\n/).slice(0, 6).join("\n") ?? null };
    }

    const evidence = {
      name: def.name,
      description: def.description,
      createError,
      loader: {
        errors: (loader.getErrors?.() ?? []).map((e) => jsonClone(e)),
        warnings: (loader.getWarnings?.() ?? []).map((w) => jsonClone(w)),
      },
      extensionsResult: extensionsResult
        ? {
            errors: (extensionsResult.errors ?? []).map((e) => jsonClone(e)),
            warnings: (extensionsResult.warnings ?? []).map((w) => jsonClone(w)),
            extensions: (extensionsResult.extensions ?? []).map((e) => ({
              path: e.path ?? null,
              name: e.name ?? null,
              handlers: e.handlers ? [...e.handlers.keys()] : null,
              tools: e.tools ? [...e.tools.keys()] : null,
            })),
          }
        : null,
    };

    if (!session) {
      fixtureState.scenarioResponder = null;
      return {
        ...evidence,
        requests: fixtureState.serverRequests
          .filter((r) => r.scenario === def.name)
          .map(requestDigest),
      };
    }

    await session.bindExtensions({
      mode: "print",
      onError: (error) => state.extensionErrors.push(sanitizeErrorObject(error)),
    });

    const unsubscribe = session.subscribe((event) => {
      const serialized = serializeEventForState(event);
      if (serialized) state.events.push(serialized);
    });

    const before = snapshotSession(session);
    for (const prompt of def.prompts ?? [TURN1_USER, TURN2_USER]) {
      try {
        await session.prompt(prompt);
      } catch (error) {
        state.promptErrors.push(errorText(error));
      }
    }
    const afterChat = snapshotSession(session);

    let compactionOutcome = null;
    if (def.compact !== false) {
      try {
        const result = await session.compact(def.customInstructions ?? "PROBE_CUSTOM_INSTRUCTION");
        compactionOutcome = { ok: true, result: summarizeCompactionResult(result) };
      } catch (error) {
        compactionOutcome = {
          ok: false,
          error: errorText(error),
          aborted: error?.name === "AbortError" || /aborted|cancelled/i.test(errorText(error) ?? ""),
        };
      }
    }
    const afterCompaction = snapshotSession(session);

    let followup = null;
    if (def.followupPrompt) {
      try {
        await session.prompt(def.followupPrompt);
        followup = { ok: true, prompt: def.followupPrompt };
      } catch (error) {
        followup = { ok: false, prompt: def.followupPrompt, error: errorText(error) };
      }
    }
    const finalState = snapshotSession(session);
    unsubscribe();

    const requests = fixtureState.serverRequests.filter((r) => r.scenario === def.name);
    const summaryRequests = requests.filter((r) => r.kind !== "normalChat");
    const normalRequests = requests.filter((r) => r.kind === "normalChat");
    const billedSummary = sumBilled(summaryRequests);
    const billedAll = sumBilled(requests);
    const recordedSummary = subtractUsage(statsTokensObject(afterCompaction.stats), statsTokensObject(afterChat.stats));
    const recordedTotal = statsTokensObject(finalState.stats);
    const lostSummaryUsage = subtractUsage(billedSummary, recordedSummary);

    fixtureState.scenarioResponder = null;

    return {
      ...evidence,
      settings: {
        compaction: settings.getCompactionSettings?.() ?? null,
        retry: settings.getRetrySettings?.() ?? null,
        cacheWarming: settings.getCacheWarmingMode?.() ?? null,
      },
      session: {
        before: {
          model: before.model,
          thinkingLevel: before.thinkingLevel,
          activeTools: before.activeTools,
          availableThinkingLevels: before.availableThinkingLevels,
        },
        afterChat: {
          model: afterChat.model,
          thinkingLevel: afterChat.thinkingLevel,
          activeTools: afterChat.activeTools,
          stats: afterChat.stats,
          entryTypes: afterChat.entryTypes,
        },
        afterCompaction: {
          model: afterCompaction.model,
          thinkingLevel: afterCompaction.thinkingLevel,
          activeTools: afterCompaction.activeTools,
          stats: afterCompaction.stats,
          entryTypes: afterCompaction.entryTypes,
          compactionEntries: afterCompaction.compactionEntries,
          usageEntries: afterCompaction.usageEntries,
        },
        final: {
          model: finalState.model,
          thinkingLevel: finalState.thinkingLevel,
          activeTools: finalState.activeTools,
          stats: finalState.stats,
          entryTypes: finalState.entryTypes,
          compactionEntries: finalState.compactionEntries,
          usageEntries: finalState.usageEntries,
          sessionFile: finalState.sessionFile,
        },
      },
      hookCalls: state.hookCalls,
      providerCalls: state.providerCalls,
      sessionCompactEvents: state.sessionCompact,
      sessionCompactFailedEvents: state.sessionCompactFailed,
      extensionErrors: state.extensionErrors,
      toolExecutions: state.toolExecutions,
      events: state.events,
      promptErrors: state.promptErrors,
      compactionOutcome,
      followup,
      accounting: {
        requestCounts: {
          total: requests.length,
          normalChat: normalRequests.length,
          summary: summaryRequests.length,
          byKind: requests.reduce((acc, r) => {
            acc[r.kind] = (acc[r.kind] ?? 0) + 1;
            return acc;
          }, {}),
        },
        billedSummarySynthetic: billedSummary,
        recordedSummaryFromStatsDelta: recordedSummary,
        lostSummaryUsageSynthetic: lostSummaryUsage,
        billedAllSynthetic: billedAll,
        recordedTotalFinal: recordedTotal,
        lostAllUsageSynthetic: subtractUsage(billedAll, recordedTotal),
        note:
          "billed=synthetic usage returned by loopback fixture converted with model catalog rates; recorded=Pi getSessionStats tokens/cost. Not a real provider invoice.",
      },
      requests: requests.map(requestDigest),
    };
  }

  const scenarios = [];
  for (const def of scenarioDefs) {
    console.log(`[probe] scenario ${def.name}`);
    try {
      scenarios.push(await runScenario(def));
    } catch (error) {
      fixtureState.activeScenario = null;
      fixtureState.scenarioResponder = null;
      scenarios.push({
        name: def.name,
        description: def.description,
        fatal: { message: errorText(error), stack: error?.stack ?? null },
        requests: fixtureState.serverRequests.filter((r) => r.scenario === def.name).map(requestDigest),
      });
    }
  }

  /* ----------------------- cross-scenario checks -------------------- */

  const byName = Object.fromEntries(scenarios.map((s) => [s.name, s]));
  const requestsOf = (name, kind = null) =>
    byName[name]?.requests?.filter((r) => (kind ? r.kind === kind : true)) ?? [];
  const preCompactionChat = (name) => requestsOf(name, "normalChat").find((r) => r.kindCount === 2) ?? null;
  const baselineDefaultSummary = requestsOf("baseline-default", "defaultSummary")[0] ?? null;
  const baselineLastChat = preCompactionChat("baseline-default");
  const prefixSummaryReq = requestsOf("prefix-reuse", "prefixSummary")[0] ?? null;
  const prefixSessionLastChat = preCompactionChat("prefix-reuse");
  const independentReq = requestsOf("independent-model", "independentSummary")[0] ?? null;

  function deepEqual(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  function prefixComparison(reqA, reqB, compareLength) {
    if (!reqA || !reqB) return null;
    const a = Array.isArray(reqA.body.messages) ? reqA.body.messages : [];
    const b = Array.isArray(reqB.body.messages) ? reqB.body.messages : [];
    const len = compareLength ?? Math.min(a.length, b.length);
    const sharedSliceEqual = len > 0 && len <= a.length && len <= b.length ? deepEqual(a.slice(0, len), b.slice(0, len)) : false;
    let sharedPrefixMessages = 0;
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
      if (deepEqual(a[i], b[i])) sharedPrefixMessages += 1;
      else break;
    }
    return {
      compareA: reqA.kind,
      compareB: reqB.kind,
      aMessageCount: a.length,
      bMessageCount: b.length,
      sharedPrefixMessages,
      requestedSliceLength: compareLength ?? null,
      requestedSliceEqual: sharedSliceEqual,
      systemEqual: deepEqual(reqA.systemText, reqB.systemText),
      toolsEqual: deepEqual(reqA.body.tools ?? [], reqB.body.tools ?? []),
      toolCounts: { a: reqA.toolCount, b: reqB.toolCount },
      toolNames: { a: reqA.toolNames, b: reqB.toolNames },
      promptCacheKeyEqual: reqA.prompt_cache_key === reqB.prompt_cache_key,
      promptCacheKey: { a: reqA.prompt_cache_key, b: reqB.prompt_cache_key },
      affinityHeadersEqual: deepEqual(
        {
          session_id: reqA.headers.session_id ?? null,
          x_session_id: reqA.headers["x-session-id"] ?? null,
          x_client_request_id: reqA.headers["x-client-request-id"] ?? null,
          x_session_affinity: reqA.headers["x-session-affinity"] ?? null,
        },
        {
          session_id: reqB.headers.session_id ?? null,
          x_session_id: reqB.headers["x-session-id"] ?? null,
          x_client_request_id: reqB.headers["x-client-request-id"] ?? null,
          x_session_affinity: reqB.headers["x-session-affinity"] ?? null,
        },
      ),
      headerSubset: {
        a: reqA.headers,
        b: reqB.headers,
      },
    };
  }

  const summary = {
    catalog,
    scenarios: Object.fromEntries(
      scenarios.map((s) => [
        s.name,
        {
          description: s.description,
          compactionOutcome: s.compactionOutcome ?? null,
          error: s.fatal?.message ?? s.createError?.message ?? null,
          requestCounts: s.accounting?.requestCounts ?? null,
          lostSummaryUsageSynthetic: s.accounting?.lostSummaryUsageSynthetic ?? null,
          recordedSummaryFromStatsDelta: s.accounting?.recordedSummaryFromStatsDelta ?? null,
          hookCallCount: s.hookCalls?.length ?? null,
          providerCallCount: s.providerCalls?.length ?? null,
          fallbackReasons: [
            ...(s.compactionOutcome?.ok === false
              ? [`compaction-outcome: ${s.compactionOutcome.error}`]
              : []),
            ...(s.extensionErrors ?? []).map((e) => `handler-error: ${e.error}`),
            ...(s.sessionCompactFailedEvents ?? []).map(
              (e) =>
                `session_compact_failed: reason=${e.reason ?? null} aborted=${e.aborted ?? null} error=${e.errorMessage ?? null}`,
            ),
          ],
          extensionErrors: s.extensionErrors ?? [],
          sessionCompactFailedEvents: s.sessionCompactFailedEvents ?? [],
          toolExecutionCount: s.toolExecutions?.length ?? null,
          committedCompaction:
            s.session?.final?.compactionEntries?.map((e) => ({
              summary: e.summary,
              summaryLength: e.summaryLength,
              fromHook: e.fromHook,
              usage: e.usage,
              hasTopLevelProvider: e.hasTopLevelProvider,
              hasTopLevelModel: e.hasTopLevelModel,
            })) ?? [],
          sessionModelBeforeAfter: {
            before: s.session?.before?.model ?? null,
            after: s.session?.final?.model ?? null,
          },
          thinkingBeforeAfter: {
            before: s.session?.before?.thinkingLevel ?? null,
            after: s.session?.final?.thinkingLevel ?? null,
          },
          activeToolsBeforeAfter: {
            before: s.session?.before?.activeTools ?? null,
            after: s.session?.final?.activeTools ?? null,
          },
          requests: (s.requests ?? []).map((r) => ({
            kind: r.kind,
            path: r.path,
            modelId: r.modelId,
            toolCount: r.toolCount,
            toolNames: r.toolNames,
            messageRoles: r.messageRoles,
            systemTextHash: r.systemTextHash,
            prompt_cache_key: r.prompt_cache_key,
            reasoning_effort: r.reasoning_effort,
            responseSpec: r.responseSpec,
            rawUsage: r.rawUsage,
            headers: r.headers,
          })),
        },
      ]),
    ),
    prefixComparisons: {
      baseline_defaultSummary_vs_preCompactionChat: prefixComparison(baselineDefaultSummary, baselineLastChat),
      prefixReuseSummary_vs_preCompactionChat_sharedPrefix: prefixComparison(
        prefixSummaryReq,
        prefixSessionLastChat,
        prefixSessionLastChat?.messageCount ?? 0,
      ),
      independentSummary_vs_preCompactionChat: prefixComparison(independentReq, prefixSessionLastChat),
    },
    checks: {
      baseline_default_summary_has_no_tools: baselineDefaultSummary ? baselineDefaultSummary.toolCount === 0 : null,
      baseline_default_summary_system_differs_from_chat:
        baselineDefaultSummary && baselineLastChat ? baselineDefaultSummary.systemTextHash !== baselineLastChat.systemTextHash : null,
      prefix_reuse_messages_equal_normal_chat_prefix:
        prefixSummaryReq && prefixSessionLastChat
          ? deepEqual(
              (prefixSummaryReq.body.messages ?? []).slice(0, prefixSessionLastChat.messageCount),
              prefixSessionLastChat.body.messages ?? [],
            )
          : null,
      prefix_reuse_adds_completed_assistant_and_instruction: prefixSummaryReq
        ? JSON.stringify(prefixSummaryReq.messageRoles) ===
            JSON.stringify(["system", "user", "assistant", "user", "assistant", "user"]) &&
          (prefixSummaryReq.lastUserText ?? "").startsWith("[[PROBE_PREFIX_SUMMARY]]")
        : null,
      prefix_reuse_tools_equal_normal_chat:
        prefixSummaryReq && prefixSessionLastChat
          ? deepEqual(prefixSummaryReq.body.tools ?? [], prefixSessionLastChat.body.tools ?? [])
          : null,
      prefix_reuse_cache_key_equal_normal_chat:
        prefixSummaryReq && prefixSessionLastChat
          ? prefixSummaryReq.prompt_cache_key === prefixSessionLastChat.prompt_cache_key
          : null,
      default_toolcall_request_had_no_tools: (() => {
        const req = requestsOf("default-toolcall-rejected", "defaultSummary")[0];
        return req ? req.toolCount === 0 : null;
      })(),
      default_toolcall_was_rejected: (() => {
        const s = byName["default-toolcall-rejected"];
        return s ? s.compactionOutcome?.ok === false : null;
      })(),
      default_toolcall_tool_not_executed: (() => {
        const s = byName["default-toolcall-rejected"];
        return s ? (s.toolExecutions?.length ?? 0) === 0 : null;
      })(),
      toolcall_rejection_double_check_request_count: (() => {
        const s = byName["default-toolcall-rejected"];
        return s ? s.accounting?.requestCounts : null;
      })(),
      independent_preserves_session_model: (() => {
        const s = byName["independent-model"];
        return s
          ? s.session?.before?.model === s.session?.final?.model &&
              s.session?.before?.thinkingLevel === s.session?.final?.thinkingLevel
          : null;
      })(),
      independent_preserves_active_tools: (() => {
        const s = byName["independent-model"];
        return s ? deepEqual(s.session?.before?.activeTools, s.session?.final?.activeTools) : null;
      })(),
      independent_reasoning_mapped: independentReq ? independentReq.reasoning_effort === "alt-high" : null,
      multi_provider_both_called: (() => {
        const s = byName["multi-provider-last-wins"];
        return s ? (s.accounting?.requestCounts?.byKind?.extensionSummary ?? 0) + (s.accounting?.requestCounts?.byKind?.independentSummary ?? 0) : null;
      })(),
      multi_provider_last_result_committed: (() => {
        const s = byName["multi-provider-last-wins"];
        const c = s?.session?.final?.compactionEntries?.[0];
        return c
          ? c.summary === "probe-provider-b summary text" &&
              c.details?.probeProvider?.extension === "probe-provider-b"
          : null;
      })(),
      independent_error_fallback_committed_default: (() => {
        const s = byName["independent-call-error-fallback"];
        const c = s?.session?.final?.compactionEntries?.[0];
        return c ? c.summary === "default summary text" && c.fromHook === false : null;
      })(),
      independent_error_fallback_lost_alt_usage: (() => {
        const s = byName["independent-call-error-fallback"];
        return s ? s.accounting?.lostSummaryUsageSynthetic?.totalTokens ?? null : null;
      })(),
      independent_error_fallback_preserves_session_model: (() => {
        const s = byName["independent-call-error-fallback"];
        return s
          ? s.session?.before?.model === s.session?.final?.model &&
              s.session?.before?.thinkingLevel === s.session?.final?.thinkingLevel
          : null;
      })(),
      catalog_unavailable_provider_only_in_getAll: !availableModels.some(
        (m) => m.provider === "probe-noauth" && m.id === "ghost",
      ) &&
        allModels.some((m) => m.provider === "probe-noauth" && m.id === "ghost"),
      catalog_exact_matching_rejects_case_and_wrong_provider:
        catalog.find["probe-local/MAIN_case"] === "missing" &&
        catalog.find["probe-local/alt_wrong_provider"] === "missing" &&
        catalog.find["probe-alt/main_wrong_provider"] === "missing",
      thinking_levels_respect_map_null_and_xhigh:
        JSON.stringify(catalog.thinkingLevels["probe-alt/alt"]) ===
          JSON.stringify(["off", "minimal", "low", "medium", "high", "xhigh"]) &&
        JSON.stringify(catalog.thinkingLevels["probe-local/compact-alt"]) ===
          JSON.stringify(["off", "minimal", "low", "medium", "high", "xhigh"]),
      default_summary_includes_custom_instructions: baselineDefaultSummary
        ? (baselineDefaultSummary.lastUserText ?? "").includes("PROBE_CUSTOM_INSTRUCTION")
        : null,
      baseline_usage_parsed_with_cache_split_and_cost: (() => {
        const rec = byName["baseline-default"]?.accounting?.recordedSummaryFromStatsDelta;
        const raw = baselineDefaultSummary?.rawUsage;
        if (!rec || !raw) return null;
        const expectedInput = Math.max(0, raw.prompt - raw.cached - raw.cacheWrite);
        const expectedCost =
          (expectedInput * 10 + raw.completion * 20 + raw.cached * 1 + raw.cacheWrite * 15) / 1e6;
        return (
          rec.input === expectedInput &&
          rec.output === raw.completion &&
          rec.cacheRead === raw.cached &&
          rec.cacheWrite === raw.cacheWrite &&
          rec.totalTokens === raw.prompt + raw.completion &&
          Math.abs(rec.cost - expectedCost) < 1e-9
        );
      })(),
      independent_model_usage_uses_alt_cost_rates: (() => {
        const rec = byName["independent-model"]?.accounting?.recordedSummaryFromStatsDelta;
        const raw = independentReq?.rawUsage;
        if (!rec || !raw) return null;
        const expectedAltCost =
          (Math.max(0, raw.prompt - raw.cached - raw.cacheWrite) * 5 +
            raw.completion * 7 +
            raw.cached * 0.5 +
            raw.cacheWrite * 2) /
          1e6;
        const mainRateCost =
          (Math.max(0, raw.prompt - raw.cached - raw.cacheWrite) * 10 +
            raw.completion * 20 +
            raw.cached * 1 +
            raw.cacheWrite * 15) /
          1e6;
        return Math.abs(rec.cost - expectedAltCost) < 1e-9 && Math.abs(rec.cost - mainRateCost) > 1e-6;
      })(),
      cancel_second_no_commit: (() => {
        const s = byName["multi-provider-cancel-second"];
        return s ? s.compactionOutcome?.ok === false && (s.session?.final?.compactionEntries?.length ?? 0) === 0 : null;
      })(),
      ext_cancel_no_commit: (() => {
        const s = byName["ext-cancel"];
        return s ? s.compactionOutcome?.ok === false && (s.session?.final?.compactionEntries?.length ?? 0) === 0 : null;
      })(),
      ext_empty_summary_committed: (() => {
        const s = byName["ext-empty-summary"];
        const c = s?.session?.final?.compactionEntries?.[0];
        return c ? c.summary === "" && c.fromHook === true : null;
      })(),
      ext_empty_summary_usage_omitted: (() => {
        const s = byName["ext-empty-summary"];
        const c = s?.session?.final?.compactionEntries?.[0];
        return c ? c.usage === null || c.usage === undefined : null;
      })(),
      throw_before_call_request_count: (() => {
        const s = byName["ext-throw-before-call-fallback"];
        return s ? s.accounting?.requestCounts?.byKind : null;
      })(),
      throw_after_call_request_count: (() => {
        const s = byName["ext-call-then-throw-fallback"];
        return s ? s.accounting?.requestCounts?.byKind : null;
      })(),
      throw_after_call_double_billed: (() => {
        const s = byName["ext-call-then-throw-fallback"];
        return s ? (s.accounting?.requestCounts?.summary ?? 0) >= 2 : null;
      })(),
      throw_after_call_first_summary_lost_from_stats: (() => {
        const s = byName["ext-call-then-throw-fallback"];
        return s ? s.accounting?.lostSummaryUsageSynthetic?.totalTokens ?? null : null;
      })(),
      independent_error_fallback_cross_provider_request_count: (() => {
        const s = byName["independent-call-error-fallback"];
        return s ? s.accounting?.requestCounts?.byKind : null;
      })(),
      retry_default_attempt_count: (() => {
        const s = byName["default-network-error-retry"];
        return s ? s.accounting?.requestCounts?.byKind : null;
      })(),
      retry_lost_attempt_usage: (() => {
        const s = byName["default-network-error-retry"];
        return s ? s.accounting?.lostSummaryUsageSynthetic?.totalTokens ?? null : null;
      })(),
      default_length_rejected: (() => {
        const s = byName["default-length-rejected"];
        return s ? s.compactionOutcome?.ok === false : null;
      })(),
      default_empty_accepted: (() => {
        const s = byName["default-empty-accepted"];
        return s ? s.compactionOutcome?.ok === true : null;
      })(),
      compaction_entry_has_no_top_level_model_attribution: (() => {
        const entries = scenarios.flatMap((s) => s.session?.final?.compactionEntries ?? []);
        return entries.length ? entries.every((e) => !e.hasTopLevelProvider && !e.hasTopLevelModel) : null;
      })(),
    },
    generatedAt: new Date().toISOString(),
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      repo: REPO,
      port: fixtureState.port,
      guard: GUARD,
      envAllowlistKeys: Object.keys(process.env).sort(),
      note:
        "Child launched with sanitized env (no provider API keys/proxies); Pi modules loaded only after network guard; all model traffic is loopback SSE fixture.",
    },
  };

  // Save raw per-scenario evidence plus summary.
  writeFileSync(join(EVIDENCE_DIR, "scenarios.json"), JSON.stringify(scenarios, null, 2));
  const result = {
    probe: "compaction-provider-contract",
    task: "1.3",
    generatedAt: new Date().toISOString(),
    summary,
    scenarios,
    serverErrors: fixtureState.serverErrors,
  };

  writeFileSync(join(EVIDENCE_DIR, "provider-probe.json"), JSON.stringify(result, null, 2));
  writeFileSync(join(EVIDENCE_DIR, "provider-requests.jsonl"), fixtureState.serverRequests.map((r) => JSON.stringify(r)).join("\n") + "\n");

  return join(EVIDENCE_DIR, "provider-probe.json");
}
