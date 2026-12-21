// native-compaction-probe.mjs — isolated native Pi 1.10.0 compaction probes.
//
// Writes ONLY under archive/2026-12-22-compact/native/. Uses the local Pi SDK
// with an isolated HOME/agent dir and a loopback scripted OpenAI-compatible
// provider. No real model, no external network, no git operations.
//
// Usage:
//   node --require <repo>/tests/offline/network-guard.cjs \
//     archive/2026-12-22-compact/native/native-compaction-probe.mjs \
//     --scenario <name>
//   node ... --scenario all

import { createServer } from 'node:http';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import crypto from 'node:crypto';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');
const piEntry = path.join(repoRoot, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js');
const offlineDir = path.join(repoRoot, 'tests/offline');

const argv = process.argv.slice(2);
const argValue = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};
const SCENARIO = argValue('--scenario') || 'all';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (p && p.type === 'text' ? p.text : p?.type === 'image' ? '[image]' : '')).join('');
  if (content == null) return '';
  return JSON.stringify(content);
}
function usageTotal(total, output = 1) {
  const prompt = Math.max(0, total - output);
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: prompt + output,
    prompt_tokens_details: { cached_tokens: 0 },
  };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function describeRequest(body, headers, index) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  const system = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n');
  const userTexts = messages.filter((m) => m.role === 'user').map((m) => textOf(m.content));
  const isSummary = system.includes('context summarization assistant') || userTexts.some((t) => t.includes('<conversation>'));
  const toolNames = (body?.tools || []).map((t) => t.function?.name ?? t.name).filter(Boolean);
  const contentText = messages.map((m) => textOf(m.content));
  return {
    index,
    model: body?.model,
    stream: body?.stream,
    isSummary,
    toolNames,
    bodyKeys: Object.keys(body || {}).sort(),
    headerKeys: Object.keys(headers || {}).sort().filter((k) => !/authorization|api-key|cookie/i.test(k)),
    messageRoles: messages.map((m) => m.role),
    messageChars: contentText.map((t) => t.length),
    messageStarts: contentText.map((t) => t.slice(0, 140)),
    hasConversationTag: contentText.some((t) => t.includes('<conversation>')),
    hasPreviousSummaryTag: contentText.some((t) => t.includes('<previous-summary>')),
    hasTools: toolNames.length > 0,
    rawBody: isSummary ? JSON.stringify(body).slice(0, 4000) : undefined,
  };
}

function sendSse(res, payload) {
  if (res.destroyed || res.writableEnded) return;
  const id = 'chatcmpl-fixture';
  const finishReason = payload.finishReason ?? (payload.toolCalls ? 'tool_calls' : 'stop');
  const delta = payload.toolCalls
    ? { tool_calls: payload.toolCalls }
    : { content: payload.text ?? '' };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: payload.model || 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: payload.model || 'script', choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: payload.usage ?? usageTotal(1) })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function sanitizeEvent(e) {
  switch (e.type) {
    case 'message_end': {
      const m = e.message || {};
      return {
        type: e.type,
        role: m.role,
        stopReason: m.stopReason,
        provider: m.provider,
        model: m.model,
        text: textOf(m.content).slice(0, 120),
        chars: textOf(m.content).length,
        usage: m.usage,
        customType: m.customType,
      };
    }
    case 'compaction_start': return { type: e.type, reason: e.reason };
    case 'compaction_end': return {
      type: e.type, reason: e.reason, aborted: e.aborted, willRetry: e.willRetry, errorMessage: e.errorMessage,
      result: e.result ? {
        summary: String(e.result.summary ?? '').slice(0, 180),
        summaryChars: String(e.result.summary ?? '').length,
        firstKeptEntryId: e.result.firstKeptEntryId,
        tokensBefore: e.result.tokensBefore,
        estimatedTokensAfter: e.result.estimatedTokensAfter,
        usage: e.result.usage,
        details: e.result.details,
      } : undefined,
    };
    case 'entry_appended': return { type: e.type, entry: summarizeEntry(e.entry) };
    case 'queue_update': return { type: e.type, steering: [...e.steering], followUp: [...e.followUp] };
    case 'agent_end': return { type: e.type, willRetry: e.willRetry, messageCount: e.messages?.length };
    case 'agent_settled': return { type: e.type, aborted: e.aborted };
    case 'auto_retry_start': return { type: e.type, attempt: e.attempt, maxAttempts: e.maxAttempts, errorMessage: e.errorMessage };
    case 'auto_retry_end': return { type: e.type, success: e.success, attempt: e.attempt, finalError: e.finalError };
    case 'summarization_retry_scheduled': return { type: e.type, attempt: e.attempt, maxAttempts: e.maxAttempts, errorMessage: e.errorMessage };
    case 'summarization_retry_attempt_start': return { type: e.type, source: e.source, reason: e.reason };
    case 'summarization_retry_finished': return { type: e.type };
    case 'thinking_level_changed': return { type: e.type, level: e.level };
    case 'model_select': return { type: e.type, model: `${e.model?.provider}/${e.model?.id}` };
    default: return { type: e.type };
  }
}

function summarizeEntry(entry) {
  if (!entry) return null;
  const base = { id: entry.id, parentId: entry.parentId, type: entry.type, timestamp: entry.timestamp };
  if (entry.type === 'message') {
    const m = entry.message || {};
    const t = textOf(m.content);
    return { ...base, message: { role: m.role, chars: t.length, text: t.slice(0, 100), stopReason: m.stopReason, provider: m.provider, model: m.model, usage: m.usage, customType: m.customType } };
  }
  if (entry.type === 'compaction') {
    return {
      ...base,
      summary: String(entry.summary || '').slice(0, 200),
      summaryChars: String(entry.summary || '').length,
      firstKeptEntryId: entry.firstKeptEntryId,
      tokensBefore: entry.tokensBefore,
      fromHook: entry.fromHook,
      usage: entry.usage,
      details: entry.details,
      hasSystemMessage: !!entry.systemMessage,
      systemMessageKeys: entry.systemMessage ? Object.keys(entry.systemMessage) : undefined,
    };
  }
  const out = { ...base };
  for (const k of ['customType', 'provider', 'modelId', 'thinkingLevel', 'targetId', 'name', 'fromId', 'summary', 'usage']) {
    if (entry[k] !== undefined) out[k] = typeof entry[k] === 'string' && entry[k].length > 120 ? entry[k].slice(0, 120) : entry[k];
  }
  return out;
}

function writeFileEnsure(dir, name, content) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), content, 'utf8');
}
function readJsonFile(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return undefined; }
}
function readJsonl(p) {
  if (!existsSync(p)) return undefined;
  return readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { invalidLine: l.slice(0, 100) }; } });
}

const DEFAULT_MODELS = {
  providers: {
    'offline-script': {
      baseUrl: 'http://127.0.0.1:__PORT__/v1',
      api: 'openai-completions',
      apiKey: 'fixture-only',
      models: [
        { id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 },
        { id: 'small', name: 'Small', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 30000, maxTokens: 512 },
        { id: 'large', name: 'Large', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 512 },
      ],
    },
  },
};

async function setupScenario(name, options = {}) {
  const root = path.join(here, 'runs', name);
  rmSync(root, { recursive: true, force: true });
  const work = path.join(root, 'work');
  const home = path.join(root, 'home');
  const agent = path.join(root, 'agent');
  const sessions = path.join(root, 'sessions');
  const tmp = path.join(root, 'tmp');
  for (const d of [work, home, agent, sessions, tmp]) mkdirSync(d, { recursive: true });

  // Isolate environment before importing Pi. Strip inherited credential names.
  for (const key of Object.keys(process.env)) {
    if (/(API_KEY|TOKEN|SECRET|OPENAI|ANTHROPIC|GEMINI|GOOGLE|AZURE|OPENROUTER|MISTRAL|GROQ|DEEPSEEK|OLLAMA|PROVIDER)/i.test(key)) delete process.env[key];
  }
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, HOMEDRIVE: '', HOMEPATH: '', APPDATA: home, LOCALAPPDATA: home,
    TEMP: tmp, TMP: tmp, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: home,
    XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: sessions,
    PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
  });

  const state = {
    root, work, home, agent, sessions, tmp,
    timeline: [], seq: 0, providerRequests: [], serverErrors: [], responderErrors: [],
    mainCount: 0, summaryCount: 0,
    log(source, type, extra = {}) {
      state.timeline.push({ seq: ++state.seq, source, type, at: Date.now(), ...extra });
    },
  };

  // Loopback scripted provider. The preloaded guard requires its log path and
  // allows literal 127.0.0.1 lookups when PI_INTERACTIVE_PROVIDER_PORT is set.
  process.env.OFFLINE_NETWORK_LOG = path.join(root, 'network.jsonl');
  process.env.PI_INTERACTIVE_PROVIDER_PORT = '1';
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const info = describeRequest(body, req.headers, state.providerRequests.length + 1);
      state.providerRequests.push(info);
      if (info.isSummary) state.summaryCount++; else state.mainCount++;
      info.n = info.isSummary ? state.summaryCount : state.mainCount;
      const respond = options.responder || (async (i) => {
        if (i.isSummary) return { text: `SUMMARY_${i.n}`, usage: usageTotal(120) };
        return { text: `reply-${i.n}`, usage: usageTotal(100) };
      });
      let payload;
      try {
        payload = await respond(info, state);
      } catch (err) {
        state.responderErrors.push(String(err?.stack || err));
        if (!res.headersSent) res.writeHead(500);
        res.end(String(err));
        return;
      }
      if (!payload) return;
      if (payload.delayMs) await delay(payload.delayMs);
      if (payload.httpStatus) {
        if (!res.headersSent) res.writeHead(payload.httpStatus, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload.body ?? { error: { message: 'scripted error' } }));
        return;
      }
      payload.model = payload.model || body.model;
      sendSse(res, payload);
    } catch (err) {
      state.serverErrors.push(String(err?.stack || err));
      try { if (!res.headersSent) res.writeHead(500); res.end(String(err)); } catch { /* ignore */ }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  state.port = port;
  state.server = server;
  process.env.OFFLINE_LOCAL_PORT = String(port);

  const models = options.models || DEFAULT_MODELS;
  writeFileEnsure(agent, 'models.json', JSON.stringify(models).replaceAll('__PORT__', String(port)));
  writeFileEnsure(agent, 'settings.json', JSON.stringify(options.settings ?? { defaultProjectTrust: 'always' }));
  writeFileEnsure(agent, 'auth.json', JSON.stringify({}));

  const sdk = await import(pathToFileURL(piEntry).href);
  state.sdk = sdk;

  state.writeSettings = (obj) => {
    writeFileEnsure(agent, 'settings.json', JSON.stringify(obj));
    return readFileSync(path.join(agent, 'settings.json'), 'utf8');
  };
  state.settingsFile = path.join(agent, 'settings.json');
  state.modelsFile = path.join(agent, 'models.json');

  state.createSession = async (opts = {}) => {
    if (opts.settings !== undefined) state.writeSettings(opts.settings);
    const settingsManager = opts.settingsManager ?? sdk.SettingsManager.create(work, agent);
    const sessionManager = opts.sessionManager ?? (opts.inMemory ? sdk.SessionManager.inMemory(work) : sdk.SessionManager.create(work, sessions));
    const modelRuntime = opts.modelRuntime ?? await sdk.ModelRuntime.create({
      authPath: path.join(agent, 'auth.json'), modelsPath: path.join(agent, 'models.json'),
      allowModelNetwork: false,
    });
    if (opts.setupRuntime) await opts.setupRuntime(modelRuntime);
    const provider = opts.provider || 'offline-script';
    const modelId = opts.modelId || 'script';
    const model = modelRuntime.getModel(provider, modelId);
    if (!model) throw new Error(`model not found: ${provider}/${modelId}`);
    const loader = new sdk.DefaultResourceLoader({
      cwd: work, agentDir: agent, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      extensionFactories: opts.extensionFactories || [],
    });
    await loader.reload();
    const loadedExts = loader.getExtensions();
    state.log('harness', 'extensions_loaded', {
      count: loadedExts.extensions.length,
      paths: loadedExts.extensions.map((e) => e.path),
      errors: loadedExts.errors,
      factories: (opts.extensionFactories || []).length,
    });
    const { session, extensionsResult, modelFallbackMessage } = await sdk.createAgentSession({
      cwd: work, agentDir: agent, modelRuntime, model, thinkingLevel: 'off',
      settingsManager, sessionManager, resourceLoader: loader,
      tools: opts.tools ?? [],
    });
    await session.bindExtensions({ mode: 'print' });
    session.subscribe((ev) => {
      if (ev.type === 'message_update' || ev.type === 'tool_execution_update') return;
      state.timeline.push({ seq: ++state.seq, source: 'session', at: Date.now(), ...sanitizeEvent(ev) });
    });
    return { session, settingsManager, sessionManager, modelRuntime, loader, extensionsResult, modelFallbackMessage, model };
  };

  state.snapshot = (session, sessionManager) => {
    const entries = sessionManager ? sessionManager.getEntries().map(summarizeEntry) : [];
    const branch = sessionManager ? sessionManager.getBranch().map((e) => e.id) : [];
    const projection = sessionManager ? sessionManager.buildSessionProjection() : undefined;
    const file = session?.sessionFile;
    return {
      sessionId: session?.sessionId,
      sessionFile: file,
      isIdle: session?.isIdle,
      isStreaming: session?.isStreaming,
      isCompacting: session?.isCompacting,
      autoCompactionEnabled: session?.autoCompactionEnabled,
      contextUsage: session?.getContextUsage(),
      pendingMessageCount: session?.pendingMessageCount,
      steering: session ? [...session.getSteeringMessages()] : [],
      followUp: session ? [...session.getFollowUpMessages()] : [],
      entries,
      branchIds: branch,
      projectionRoles: projection?.messages.map((m) => m.role),
      projectionSnippets: projection?.messages.map((m) => `${m.role}:${textOf(m.content).slice(0, 50)}`),
      sessionFileJsonl: readJsonl(file),
    };
  };

  state.close = async () => {
    try { state.server.closeAllConnections(); } catch { /* ignore */ }
    await new Promise((resolve) => state.server.close(resolve));
    const net = readJsonl(path.join(root, 'network.jsonl')) || [];
    state.network = net;
    return net;
  };

  return state;
}

function netOk(state) {
  return (state.network || []).every((e) => e.kind === 'allowed-loopback' && e.port === state.port);
}

function padTokens(label, tokens) {
  const prefix = `${label} `;
  const chars = Math.max(prefix.length, tokens * 4);
  return prefix + 'x'.repeat(chars - prefix.length);
}
function findEntryByStart(entries, needle) {
  return entries.find((e) => e.type === 'message' && e.message?.text?.includes(needle));
}

// ===========================================================================
// Scenarios
// ===========================================================================

async function scenarioApiSurface() {
  const state = await setupScenario('api-surface', {
    settings: { defaultProjectTrust: 'always', compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
  });
  const facts = {};
  let result;
  try {
    facts.versions = {
      localSdk: JSON.parse(readFileSync(path.join(repoRoot, 'node_modules/@earendil-works/pi-coding-agent/package.json'), 'utf8')).version,
      localAgentCore: JSON.parse(readFileSync(path.join(repoRoot, 'node_modules/@earendil-works/pi-agent-core/package.json'), 'utf8')).version,
      forgePackage: JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).version,
      node: process.version,
    };
    facts.exports = {
      createAgentSession: typeof state.sdk.createAgentSession,
      SettingsManager: typeof state.sdk.SettingsManager,
      DefaultResourceLoader: typeof state.sdk.DefaultResourceLoader,
      SessionManager: typeof state.sdk.SessionManager,
      ModelRuntime: typeof state.sdk.ModelRuntime,
      prepareCompaction: typeof state.sdk.prepareCompaction,
      findCutPoint: typeof state.sdk.findCutPoint,
      shouldCompact: typeof state.sdk.shouldCompact,
      estimateTokens: typeof state.sdk.estimateTokens,
      compact: typeof state.sdk.compact,
    };
    let extSnapshot;
    const extFactory = (pi) => {
      extSnapshot = {
        piKeys: Object.keys(pi).sort(),
        hasGetSettings: typeof pi.getSettings === 'function',
        hasSetSettings: typeof pi.setSettings === 'function',
      };
      pi.on('session_start', async (_event, ctx) => {
        const settingsCopy = pi.getSettings();
        const original = JSON.parse(JSON.stringify(settingsCopy.compaction ?? {}));
        settingsCopy.compaction = { ...(settingsCopy.compaction ?? {}), reserveTokens: 1, keepRecentTokens: 1 };
        extSnapshot = {
          ...extSnapshot,
          sessionStartCtxKeys: Object.keys(ctx).sort(),
          ctxHasSettingsManager: 'settingsManager' in ctx,
          ctxCompactType: typeof ctx.compact,
          ctxGetContextUsageType: typeof ctx.getContextUsage,
          ctxSessionManagerKeys: Object.keys(ctx.sessionManager || {}).sort(),
          ctxHasModelRegistry: !!ctx.modelRegistry,
          ctxModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
          settingsCopyCompaction: original,
          piGetSettingsStillOriginal: JSON.stringify(pi.getSettings().compaction ?? {}),
          piGetSettingsIsFreshCopy: pi.getSettings() !== settingsCopy,
        };
      });
      pi.on('agent_settled', async () => {});
    };
    const { session, settingsManager, sessionManager, model } = await state.createSession({
      extensionFactories: [extFactory],
      settings: { defaultProjectTrust: 'always', compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 } },
    });
    facts.extensionSurface = extSnapshot ?? { missing: true };
    facts.extensionLoadTimeline = state.timeline.filter((e) => e.source === 'harness' || (e.source === 'ext' && e.type === 'session_start'));
    facts.sessionPublic = {
      hasSettingsManager: !!session.settingsManager,
      settingsManagerMethods: Object.getOwnPropertyNames(Object.getPrototypeOf(session.settingsManager)).filter((k) => typeof session.settingsManager[k] === 'function').sort(),
      hasApplyOverrides: typeof settingsManager.applyOverrides === 'function',
      hasGetCompactionSettings: typeof settingsManager.getCompactionSettings === 'function',
      hasGetCompactionReserveTokens: typeof settingsManager.getCompactionReserveTokens === 'function',
      hasGetCompactionKeepRecentTokens: typeof settingsManager.getCompactionKeepRecentTokens === 'function',
      hasSetCompactionEnabled: typeof settingsManager.setCompactionEnabled === 'function',
      setCompactionReserveTokens: typeof settingsManager.setCompactionReserveTokens,
      setCompactionKeepRecentTokens: typeof settingsManager.setCompactionKeepRecentTokens,
      sessionMethods: ['compact', 'abortCompaction', 'setAutoCompactionEnabled', 'getContextUsage', 'getSessionStats', 'waitForIdle', 'abort'].filter((k) => typeof session[k] === 'function'),
      defaultSettings: settingsManager.getCompactionSettings(model),
      getSettingsIsCopy: settingsManager.getSettings() !== settingsManager.getSettings(),
    };
    const fileBefore = readFileSync(state.settingsFile, 'utf8');
    const before = settingsManager.getCompactionSettings(model);
    settingsManager.applyOverrides({ compaction: { reserveTokens: 12000, keepRecentTokens: 5000 } });
    const afterOverride = settingsManager.getCompactionSettings(model);
    const fileAfter = readFileSync(state.settingsFile, 'utf8');
    facts.applyOverrides = {
      before, afterOverride,
      fileUnchanged: fileBefore === fileAfter,
      fileHashBefore: sha(fileBefore), fileHashAfter: sha(fileAfter),
      getSettingsReflectsOverride: settingsManager.getSettings().compaction.reserveTokens === 12000,
      getGlobalSettingsReflectsOverride: settingsManager.getGlobalSettings().compaction?.reserveTokens,
    };
    // Restore by applying previous values.
    settingsManager.applyOverrides({ compaction: { reserveTokens: before.reserveTokens, keepRecentTokens: before.keepRecentTokens } });
    facts.applyOverrides.restored = settingsManager.getCompactionSettings(model);
    // Model override restoration behavior.
    settingsManager.applyOverrides({ compaction: { modelOverrides: { 'offline-script/script': { reserveTokens: 9000 } } } });
    const modelOverrideApplied = settingsManager.getCompactionSettings(model);
    settingsManager.applyOverrides({ compaction: { modelOverrides: {} } });
    const modelOverrideAfterEmpty = settingsManager.getCompactionSettings(model);
    facts.applyOverrides.modelOverride = {
      applied: modelOverrideApplied,
      afterEmptyMerge: modelOverrideAfterEmpty,
      emptyMergeCleared: modelOverrideAfterEmpty.reserveTokens === before.reserveTokens,
    };
    // setAutoCompactionEnabled persistence
    const beforeDisable = readFileSync(state.settingsFile, 'utf8');
    session.setAutoCompactionEnabled(false);
    await settingsManager.flush();
    const afterDisable = readFileSync(state.settingsFile, 'utf8');
    facts.setAutoCompactionEnabled = {
      sessionFlag: session.autoCompactionEnabled,
      settingsFlag: settingsManager.getCompactionEnabled(),
      fileChanged: beforeDisable !== afterDisable,
      persistedCompaction: readJsonFile(state.settingsFile)?.compaction,
    };
    // manual compact still exists when auto off
    facts.setAutoCompactionEnabled.manualCompactAvailable = typeof session.compact === 'function';
    session.dispose();
    result = { passed: true, ...facts };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { requests: state.network, allowedOnly: netOk(state) };
  result.serverErrors = state.serverErrors;
  result.responderErrors = state.responderErrors;
  result.timeline = state.timeline;
  return result;
}

async function scenarioStrictDefault() {
  const state = await setupScenario('threshold-strict-default', {
    settings: { defaultProjectTrust: 'always' }, // built-in defaults: enabled=true, 16384/20000
    responder: async (info) => {
      if (info.isSummary) return { text: 'SUMMARY_STRICT_DEFAULT\n## Goal\nprobe', usage: usageTotal(120) };
      if (info.n === 1) return { text: 'assistant-1', usage: usageTotal(5000) };
      if (info.n === 2) return { text: 'assistant-2-exact-threshold', usage: usageTotal(83616) };
      return { text: 'assistant-3-over-threshold', usage: usageTotal(83617) };
    },
  });
  const facts = {};
  let result;
  try {
    let extHook;
    const extFactory = (pi) => {
      pi.on('session_before_compact', async (event) => {
        extHook = {
          reason: event.reason,
          willRetry: event.willRetry,
          customInstructions: event.customInstructions,
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
          settings: event.preparation.settings,
          messagesToSummarizeCount: event.preparation.messagesToSummarize.length,
          turnPrefixCount: event.preparation.turnPrefixMessages.length,
          isSplitTurn: event.preparation.isSplitTurn,
          previousSummary: event.preparation.previousSummary,
          fileOpsKeys: Object.keys(event.preparation.fileOps || {}),
          signalAborted: event.signal.aborted,
          branchEntriesCount: event.branchEntries.length,
        };
        state.log('ext', 'session_before_compact', extHook);
      });
      pi.on('session_compact', async (event) => {
        state.log('ext', 'session_compact', {
          reason: event.reason, fromExtension: event.fromExtension, willRetry: event.willRetry,
          entryId: event.compactionEntry.id, firstKeptEntryId: event.compactionEntry.firstKeptEntryId,
          tokensBefore: event.compactionEntry.tokensBefore, fromHook: event.compactionEntry.fromHook,
        });
      });
      pi.on('session_compact_failed', async (event) => {
        state.log('ext', 'session_compact_failed', { ...event });
      });
    };
    const { session, settingsManager, sessionManager, model } = await state.createSession({ extensionFactories: [extFactory] });
    facts.modelContextWindow = model.contextWindow;
    facts.defaultCompactionSettings = settingsManager.getCompactionSettings(model);

    await session.prompt(padTokens('M1', 12000));
    facts.afterTurn1 = state.snapshot(session, sessionManager);
    facts.afterTurn1 = { contextUsage: facts.afterTurn1.contextUsage, compactions: facts.afterTurn1.entries.filter((e) => e.type === 'compaction') };

    await session.prompt(padTokens('M2', 12000));
    const afterExact = state.snapshot(session, sessionManager);
    facts.exactThreshold = {
      reportedUsageTotal: 83616,
      threshold: model.contextWindow - 16384,
      compactions: afterExact.entries.filter((e) => e.type === 'compaction').length,
      compactionEvents: state.timeline.filter((e) => e.type === 'compaction_start' || e.type === 'compaction_end').length,
      contextUsage: afterExact.contextUsage,
    };

    await session.prompt(padTokens('M3', 12000));
    const afterOver = state.snapshot(session, sessionManager);
    facts.overThreshold = {
      reportedUsageTotal: 83617,
      compactions: afterOver.entries.filter((e) => e.type === 'compaction'),
      compactionStartCount: state.timeline.filter((e) => e.source === 'session' && e.type === 'compaction_start').length,
      compactionEnd: state.timeline.filter((e) => e.source === 'session' && e.type === 'compaction_end'),
      hookEvent: extHook,
      contextUsageAfter: afterOver.contextUsage,
      projectionRoles: afterOver.projectionRoles,
      projectionSnippets: afterOver.projectionSnippets,
    };
    facts.firstKept = {
      id: afterOver.entries.find((e) => e.type === 'compaction')?.firstKeptEntryId,
      keptEntry: afterOver.entries.find((e) => e.id === afterOver.entries.find((x) => x.type === 'compaction')?.firstKeptEntryId),
    };
    // Follow-up request verifies persisted summary enters later provider context.
    await session.prompt('M4 follow-up');
    const followReq = state.providerRequests.filter((r) => !r.isSummary).at(-1);
    facts.followupRequest = {
      requestIndex: followReq.index,
      roles: followReq.messageRoles,
      messageStarts: followReq.messageStarts,
      includesSummaryMarker: followReq.messageStarts.some((s) => s.includes('SUMMARY_STRICT_DEFAULT')),
      includesOldM1: followReq.messageStarts.some((s) => s.includes('M1')),
      includesOldM2: followReq.messageStarts.some((s) => s.includes('M2')),
    };
    facts.sessionFile = readJsonl(session.sessionFile);
    facts.requests = state.providerRequests.map((r) => ({
      index: r.index, isSummary: r.isSummary, model: r.model, toolNames: r.toolNames,
      messageRoles: r.messageRoles, messageChars: r.messageChars, hasConversationTag: r.hasConversationTag,
      hasPreviousSummaryTag: r.hasPreviousSummaryTag, bodyKeys: r.bodyKeys,
    }));
    facts.summaryRequestSample = state.providerRequests.find((r) => r.isSummary)?.rawBody;
    facts.timeline = state.timeline;
    session.dispose();
    result = { passed: facts.exactThreshold.compactions === 0 && facts.overThreshold.compactions.length === 1 && facts.followupRequest.includesSummaryMarker, ...facts };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  return result;
}

async function scenarioSessionOverrides() {
  const state = await setupScenario('threshold-session-overrides', {
    settings: { defaultProjectTrust: 'always' },
    responder: async (info, st) => {
      if (info.isSummary) return { text: 'SUMMARY_OVERRIDE', usage: usageTotal(120) };
      const planned = st.plan?.mainUsages?.[info.n - 1] ?? 1000;
      return { text: `reply-${info.n}`, usage: usageTotal(planned) };
    },
  });
  const facts = {};
  let result;
  try {
    async function runCase(label, reserveTokens, usages) {
      const caseState = await state.createSession({ settings: { defaultProjectTrust: 'always' } });
      const { session, settingsManager, sessionManager, model } = caseState;
      state.mainCount = 0;
      state.summaryCount = 0;
      state.plan = { mainUsages: usages };
      const startSeq = state.seq;
      const fileBefore = readFileSync(state.settingsFile, 'utf8');
      const before = settingsManager.getCompactionSettings(model);
      settingsManager.applyOverrides({ compaction: { reserveTokens } });
      const effective = settingsManager.getCompactionSettings(model);
      const out = { label, before, effective, reserveTokens, threshold: model.contextWindow - reserveTokens };
      for (let i = 0; i < usages.length; i++) {
        await session.prompt(padTokens(`CASE-${label}-M${i + 1}`, 12000));
        out[`afterTurn${i + 1}`] = {
          usageReported: usages[i],
          compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
          contextUsage: session.getContextUsage(),
        };
      }
      out.fileUnchanged = fileBefore === readFileSync(state.settingsFile, 'utf8');
      out.fileHash = sha(fileBefore);
      out.compactionEntry = sessionManager.getEntries().filter((e) => e.type === 'compaction').map(summarizeEntry);
      out.events = state.timeline.filter((e) => e.seq > startSeq && (e.type === 'compaction_start' || e.type === 'compaction_end' || e.type === 'session_before_compact')).map((e) => ({ ...e, settings: e.settings }));
      session.dispose();
      return out;
    }
    // window 100000; native default threshold 83616.
    // early=30000: 29999 no-trigger, 30001 triggers.
    facts.early = await runCase('early', 70000, [1000, 29999, 30001]);
    // late=88000 (88% of 100000): 85000 is above native default 83616 but no compaction; 88001 triggers.
    facts.late = await runCase('late', 12000, [1000, 85000, 88001]);
    facts.summaryRequests = state.providerRequests.filter((r) => r.isSummary).length;
    result = {
      passed:
        facts.early.afterTurn1.compactionCount === 0 && facts.early.afterTurn2.compactionCount === 0 &&
        facts.early.afterTurn3.compactionCount === 1 &&
        facts.late.afterTurn1.compactionCount === 0 && facts.late.afterTurn2.compactionCount === 0 &&
        facts.late.afterTurn3.compactionCount === 1 &&
        facts.early.fileUnchanged && facts.late.fileUnchanged,
      ...facts,
    };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  result.timeline = state.timeline;
  return result;
}

async function scenarioSettingsFile() {
  const state = await setupScenario('threshold-settings-file', {
    settings: {
      defaultProjectTrust: 'always',
      compaction: {
        enabled: true,
        reserveTokens: 12000, keepRecentTokens: 20000,
        modelOverrides: {
          'offline-script/script': { reserveTokens: 5000, keepRecentTokens: 777 },
        },
      },
    },
    responder: async (info, st) => {
      if (info.isSummary) return { text: 'SUMMARY_FILE', usage: usageTotal(120) };
      const planned = st.plan?.mainUsages?.[info.n - 1] ?? 1000;
      return { text: `reply-${info.n}`, usage: usageTotal(planned) };
    },
  });
  const facts = {};
  let result;
  try {
    const { session, settingsManager, sessionManager, model } = await state.createSession();
    facts.resolvedScript = settingsManager.getCompactionSettings(model);
    facts.thresholdScript = model.contextWindow - facts.resolvedScript.reserveTokens;
    facts.resolvedLarge = settingsManager.getCompactionSettings(state.sdk.ModelRuntime ? await (async () => { const rt = await state.sdk.ModelRuntime.create({ authPath: path.join(state.agent, 'auth.json'), modelsPath: state.modelsFile, allowModelNetwork: false }); return rt.getModel('offline-script', 'large'); })() : undefined);
    // late via file settings: reserve 5000 => threshold 95000.
    state.plan = { mainUsages: [90000, 95001, 100000] };
    await session.prompt(padTokens('FILE-M1', 6000));
    facts.afterTurn1 = { usage: 90000, compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length };
    await session.prompt(padTokens('FILE-M2', 6000));
    facts.afterTurn2 = {
      usage: 95001, compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      entry: sessionManager.getEntries().filter((e) => e.type === 'compaction').map(summarizeEntry),
    };
    // switch physical model to large: no script override, threshold 200000-12000=188000
    state.plan = { mainUsages: [100000] };
    await session.setModel(await (async () => { return session.modelRuntime.getModel('offline-script', 'large'); })());
    facts.largeModel = { model: `${session.model.provider}/${session.model.id}`, settings: settingsManager.getCompactionSettings(session.model), threshold: session.model.contextWindow - settingsManager.getCompactionSettings(session.model).reserveTokens };
    await session.prompt(padTokens('LARGE-M1', 6000));
    facts.afterLargeTurn = { usage: 100000, compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length };
    facts.settingsFile = readJsonFile(state.settingsFile);
    facts.timeline = state.timeline;
    session.dispose();
    result = {
      passed:
        facts.resolvedScript.reserveTokens === 5000 && facts.resolvedScript.keepRecentTokens === 777 &&
        facts.afterTurn1.compactionCount === 0 && facts.afterTurn2.compactionCount === 1 &&
        facts.afterLargeTurn.compactionCount === 1,
      ...facts,
    };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  return result;
}

async function scenarioRetention() {
  const state = await setupScenario('retention', {
    settings: { defaultProjectTrust: 'always' },
    responder: async (info) => {
      if (info.isSummary) return { text: 'SUMMARY_RETENTION', usage: usageTotal(120) };
      return { text: `reply-${info.n}`, usage: usageTotal(1000) };
    },
  });
  const facts = {};
  let result;
  try {
    async function buildHistory(session, prefix, turns, tokens = 5000) {
      for (let i = 1; i <= turns; i++) {
        await session.prompt(padTokens(`${prefix}-U${i}`, tokens));
      }
    }
    // A: default keepRecentTokens 20000, total message sizes > 20000.
    const a = await state.createSession({ settings: { defaultProjectTrust: 'always' } });
    await buildHistory(a.session, 'KEEP20000', 5);
    const beforeA = a.sessionManager.getEntries().map(summarizeEntry);
    const resA = await a.session.compact('retention-default');
    const entryA = a.sessionManager.getEntries().filter((e) => e.type === 'compaction').map(summarizeEntry).at(-1);
    facts.defaultKeep = {
      resolvedSettings: a.settingsManager.getCompactionSettings(a.model),
      compactResult: { firstKeptEntryId: resA.firstKeptEntryId, tokensBefore: resA.tokensBefore, estimatedTokensAfter: resA.estimatedTokensAfter, usage: resA.usage, details: resA.details },
      compactionEntry: entryA,
      entryOrder: beforeA.filter((e) => e.type === 'message').map((e) => ({ id: e.id, role: e.message.role, text: e.message.text.slice(0, 24), chars: e.message.chars })),
      keptEntry: beforeA.find((e) => e.id === resA.firstKeptEntryId),
      projectionSnippets: a.sessionManager.buildSessionProjection().messages.map((m) => `${m.role}:${textOf(m.content).slice(0, 24)}`),
    };
    // B: applyOverrides keepRecentTokens 3000 -> should keep a shorter tail.
    const b = await state.createSession({ settings: { defaultProjectTrust: 'always' } });
    await buildHistory(b.session, 'KEEP3000', 5);
    const beforeB = b.sessionManager.getEntries().map(summarizeEntry);
    b.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 3000 } });
    const resB = await b.session.compact('retention-3000');
    facts.keep3000 = {
      resolvedSettings: b.settingsManager.getCompactionSettings(b.model),
      compactResult: { firstKeptEntryId: resB.firstKeptEntryId, tokensBefore: resB.tokensBefore },
      keptEntry: beforeB.find((e) => e.id === resB.firstKeptEntryId),
      entryOrder: beforeB.filter((e) => e.type === 'message').map((e) => ({ id: e.id, text: e.message.text.slice(0, 24), chars: e.message.chars })),
      changedFromDefault: resB.firstKeptEntryId !== resA.firstKeptEntryId,
    };
    // C: extension-supplied summary and firstKeptEntryId (public hook, fromExtension path).
    let customReturn;
    const extFactory = (pi) => {
      pi.on('session_before_compact', async (event) => {
        const branch = event.branchEntries;
        const messageEntries = branch.filter((e) => e.type === 'message' && e.message?.role === 'user');
        // keep only the last user message as boundary
        const chosen = messageEntries[messageEntries.length - 1]?.id ?? event.preparation.firstKeptEntryId;
        customReturn = {
          preparationFirstKept: event.preparation.firstKeptEntryId,
          chosenFirstKept: chosen,
          settings: event.preparation.settings,
          messagesToSummarize: event.preparation.messagesToSummarize.length,
        };
        return {
          compaction: {
            summary: 'HOOK_SUMMARY_KEEP_LAST_USER',
            firstKeptEntryId: chosen,
            tokensBefore: event.preparation.tokensBefore,
            usage: { input: 11, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 18, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            details: { source: 'probe-hook', marker: 'CUSTOM_DETAILS' },
          },
        };
      });
    };
    const c = await state.createSession({ settings: { defaultProjectTrust: 'always' }, extensionFactories: [extFactory] });
    await buildHistory(c.session, 'HOOK', 3, 12000);
    const resC = await c.session.compact('hook-retention');
    const entryC = c.sessionManager.getEntries().filter((e) => e.type === 'compaction').map(summarizeEntry).at(-1);
    facts.extensionProvided = {
      customReturn,
      compactResult: { firstKeptEntryId: resC.firstKeptEntryId, tokensBefore: resC.tokensBefore, summary: resC.summary, usage: resC.usage, details: resC.details },
      compactionEntry: entryC,
      projectionSnippets: c.sessionManager.buildSessionProjection().messages.map((m) => `${m.role}:${textOf(m.content).slice(0, 32)}`),
      events: state.timeline.filter((e) => ['session_before_compact', 'session_compact'].includes(e.type)),
    };
    a.session.dispose(); b.session.dispose(); c.session.dispose();
    result = {
      passed: facts.defaultKeep.keptEntry?.id === facts.defaultKeep.compactionEntry?.firstKeptEntryId && facts.keep3000.changedFromDefault && facts.extensionProvided.compactionEntry?.fromHook === true,
      ...facts,
    };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  result.timeline = state.timeline;
  return result;
}

// Gated cancellation: responder is supplied at setup time.
async function runCancelManualGated() {
  const summaryEntered = deferred();
  const summaryGate = deferred();
  let summaryAttempts = 0;
  const state = await setupScenario('cancel-manual-gated', {
    settings: { defaultProjectTrust: 'always', compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 10 } },
    responder: async (info) => {
      if (info.isSummary) {
        summaryAttempts++;
        state.log('provider', 'summary_request_start', { n: info.n });
        if (summaryAttempts === 1) {
          summaryEntered.resolve();
          await summaryGate.promise;
          return { text: 'SHOULD_NOT_COMMIT', usage: usageTotal(100) };
        }
        return { text: 'SUMMARY_AFTER_CANCEL', usage: usageTotal(100) };
      }
      state.log('provider', 'main_request', { n: info.n });
      return { text: `reply-${info.n}`, usage: usageTotal(100) };
    },
  });
  const facts = {};
  let result;
  try {
    const extFactory = (pi) => {
      pi.on('session_before_compact', async (event) => {
        state.log('ext', 'session_before_compact', { reason: event.reason, willRetry: event.willRetry, firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore, settings: event.preparation.settings, signalAborted: event.signal.aborted });
      });
      pi.on('session_compact', async (event) => {
        state.log('ext', 'session_compact', { reason: event.reason, fromExtension: event.fromExtension, willRetry: event.willRetry, entryId: event.compactionEntry.id });
      });
      pi.on('session_compact_failed', async (event) => { state.log('ext', 'session_compact_failed', { ...event }); });
    };
    const { session, sessionManager } = await state.createSession({ extensionFactories: [extFactory] });
    await session.prompt(padTokens('CM1 user', 100));
    await session.prompt(padTokens('CM2 user', 100));
    const entriesBefore = sessionManager.getEntries().map(summarizeEntry);
    const compactPromise = session.compact('cancel me');
    await Promise.race([summaryEntered.promise, delay(5000).then(() => { throw new Error('summary request did not start'); })]);
    facts.duringCompaction = {
      isCompacting: session.isCompacting,
      contextUsage: session.getContextUsage(),
      summaryRequestSeen: state.providerRequests.filter((r) => r.isSummary).length,
    };
    session.abortCompaction();
    summaryGate.resolve();
    let compactRejected;
    try {
      await compactPromise;
      compactRejected = { rejected: false };
    } catch (err) {
      compactRejected = { rejected: true, message: String(err?.message || err) };
    }
    await delay(150);
    facts.cancelled = {
      compactRejected,
      isCompacting: session.isCompacting,
      entriesCountBefore: entriesBefore.length,
      entriesCountAfterCancel: sessionManager.getEntries().length,
      compactionEntries: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      entriesAfterCancel: sessionManager.getEntries().map(summarizeEntry),
      timeline: state.timeline,
    };
    // Exactly one manual compaction attempt should have been made; summary provider may have received aborted request.
    // Subsequent prompt must still work, and should send original full history (no compaction summary).
    await session.prompt('CM3 after cancel');
    const req = state.providerRequests.filter((r) => !r.isSummary).at(-1);
    facts.afterCancelPrompt = {
      compactionEntries: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      lastRequest: { roles: req.messageRoles, starts: req.messageStarts, hasSummaryMarker: req.messageStarts.some((s) => s.includes('SHOULD_NOT_COMMIT') || s.includes('SUMMARY_AFTER_CANCEL')) },
      finalEntries: sessionManager.getEntries().map(summarizeEntry),
    };
    facts.summaryAttempts = summaryAttempts;
    session.dispose();
    result = {
      passed: compactRejected.rejected && facts.afterCancelPrompt.compactionEntries === 0 && !facts.afterCancelPrompt.lastRequest.hasSummaryMarker,
      ...facts,
    };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    summaryGate.resolve();
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  result.timeline = state.timeline;
  return result;
}

async function scenarioAutoQueue() {
  const summaryEntered = deferred();
  const summaryGate = deferred();
  let holdQueue = true;
  const state = await setupScenario('auto-queue', {
    settings: { defaultProjectTrust: 'always', compaction: { enabled: true, reserveTokens: 95000, keepRecentTokens: 10 } },
    responder: async (info) => {
      if (info.isSummary) {
        state.log('provider', 'summary_request_start', { n: info.n });
        summaryEntered.resolve();
        if (holdQueue) await summaryGate.promise;
        return { text: 'SUMMARY_QUEUE', usage: usageTotal(120) };
      }
      state.log('provider', 'main_request', { n: info.n });
      const usage = info.n === 1 ? 1000 : info.n === 2 ? 6000 : 1000;
      return { text: `reply-${info.n}`, usage: usageTotal(usage) };
    },
  });
  const facts = {};
  let result;
  try {
    const extFactory = (pi) => {
      pi.on('session_before_compact', async (event) => {
        state.log('ext', 'session_before_compact', { reason: event.reason, willRetry: event.willRetry, tokensBefore: event.preparation.tokensBefore, firstKeptEntryId: event.preparation.firstKeptEntryId });
      });
      pi.on('session_compact', async (event) => {
        state.log('ext', 'session_compact', { reason: event.reason, entryId: event.compactionEntry.id, willRetry: event.willRetry });
      });
    };
    const { session, sessionManager } = await state.createSession({ extensionFactories: [extFactory] });
    // threshold = 100000-95000 = 5000; prehistory usage 1000, second response usage 6000 triggers threshold compaction.
    await session.prompt(padTokens('AQ0 prehistory', 100));
    const promptPromise = session.prompt(padTokens('AQ1 trigger compact', 100));
    await Promise.race([summaryEntered.promise, delay(5000).then(() => { throw new Error('auto summary did not start'); })]);

    // Queue messages while auto-compaction is in progress.
    const queueResults = {};
    const steerPromise = session.prompt('AQ steer queued during compaction', { streamingBehavior: 'steer' }).then(() => 'resolved', (e) => `rejected:${e.message}`);
    const followPromise = session.prompt('AQ followup queued during compaction', { streamingBehavior: 'followUp' }).then(() => 'resolved', (e) => `rejected:${e.message}`);
    await delay(100);
    facts.duringAutoCompaction = {
      isCompacting: session.isCompacting,
      isStreaming: session.isStreaming,
      isIdle: session.isIdle,
      pendingMessageCount: session.pendingMessageCount,
      steering: [...session.getSteeringMessages()],
      followUp: [...session.getFollowUpMessages()],
      steerResult: await Promise.race([steerPromise, delay(100).then(() => 'pending')]),
      followResult: await Promise.race([followPromise, delay(100).then(() => 'pending')]),
      queueEvents: state.timeline.filter((e) => e.type === 'queue_update'),
    };
    holdQueue = false;
    summaryGate.resolve();
    const results = await Promise.all([promptPromise, steerPromise, followPromise]);
    await session.waitForIdle();
    await delay(100);
    facts.afterRelease = {
      results: results.map(String),
      pendingMessageCount: session.pendingMessageCount,
      steering: [...session.getSteeringMessages()],
      followUp: [...session.getFollowUpMessages()],
      userMessages: sessionManager.getEntries().filter((e) => e.type === 'message' && e.message?.role === 'user').map((e) => textOf(e.message.content).slice(0, 60)),
      mainRequestCount: state.providerRequests.filter((r) => !r.isSummary).length,
      summaryRequestCount: state.providerRequests.filter((r) => r.isSummary).length,
      compactionEntries: sessionManager.getEntries().filter((e) => e.type === 'compaction').map(summarizeEntry),
      timeline: state.timeline.filter((e) => ['compaction_start', 'compaction_end', 'session_before_compact', 'session_compact', 'queue_update', 'agent_end', 'agent_settled'].includes(e.type)),
    };
    facts.requests = state.providerRequests.map((r) => ({ index: r.index, isSummary: r.isSummary, roles: r.messageRoles, starts: r.messageStarts.map((s) => s.slice(0, 60)) }));
    session.dispose();
    result = { passed: facts.afterRelease.compactionEntries.length === 1 && facts.afterRelease.summaryRequestCount === 1, ...facts };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    summaryGate.resolve();
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  return result;
}

async function scenarioCancelAutoQueue() {
  const summaryEntered = deferred();
  const summaryGate = deferred();
  let summaryAttempts = 0;
  const state = await setupScenario('cancel-auto-queue', {
    settings: { defaultProjectTrust: 'always', compaction: { enabled: true, reserveTokens: 95000, keepRecentTokens: 10 } },
    responder: async (info) => {
      if (info.isSummary) {
        summaryAttempts++;
        state.log('provider', 'summary_request_start', { n: info.n, attempt: summaryAttempts });
        summaryEntered.resolve();
        if (summaryAttempts === 1) await summaryGate.promise;
        return { text: `SUMMARY_CANCEL_AUTO_${summaryAttempts}`, usage: usageTotal(120) };
      }
      state.log('provider', 'main_request', { n: info.n });
      const usage = info.n === 1 ? 1000 : info.n === 2 ? 6000 : 1000;
      return { text: `reply-${info.n}`, usage: usageTotal(usage) };
    },
  });
  const facts = {};
  let result;
  try {
    const extFactory = (pi) => {
      pi.on('session_before_compact', async (event) => {
        state.log('ext', 'session_before_compact', { reason: event.reason, willRetry: event.willRetry, tokensBefore: event.preparation.tokensBefore, firstKeptEntryId: event.preparation.firstKeptEntryId });
      });
      pi.on('session_compact_failed', async (event) => { state.log('ext', 'session_compact_failed', { ...event }); });
    };
    const { session, sessionManager } = await state.createSession({ extensionFactories: [extFactory] });
    await session.prompt(padTokens('CAQ0 prehistory', 100));
    const promptPromise = session.prompt(padTokens('CAQ1 trigger auto compact', 100));
    await Promise.race([summaryEntered.promise, delay(5000).then(() => { throw new Error('auto summary did not start'); })]);
    const steerPromise = session.prompt('CAQ steer during auto compact', { streamingBehavior: 'steer' }).then(() => 'resolved', (e) => `rejected:${e.message}`);
    const followPromise = session.prompt('CAQ followup during auto compact', { streamingBehavior: 'followUp' }).then(() => 'resolved', (e) => `rejected:${e.message}`);
    await delay(100);
    facts.duringAutoCompaction = {
      isCompacting: session.isCompacting,
      isStreaming: session.isStreaming,
      isIdle: session.isIdle,
      pendingMessageCount: session.pendingMessageCount,
      steerResult: await Promise.race([steerPromise, delay(100).then(() => 'pending')]),
      followResult: await Promise.race([followPromise, delay(100).then(() => 'pending')]),
    };
    session.abortCompaction();
    summaryGate.resolve();
    const promptOutcome = await Promise.race([promptPromise.then(() => 'resolved', (e) => `rejected:${e.message}`), delay(3000).then(() => 'pending')]);
    await delay(300);
    facts.afterCancel = {
      promptOutcome,
      steerOutcome: await Promise.race([steerPromise, delay(100).then(() => 'pending')]),
      followOutcome: await Promise.race([followPromise, delay(100).then(() => 'pending')]),
      pendingMessageCount: session.pendingMessageCount,
      steering: [...session.getSteeringMessages()],
      followUp: [...session.getFollowUpMessages()],
      isCompacting: session.isCompacting,
      isStreaming: session.isStreaming,
      compactionEntries: sessionManager.getEntries().filter((e) => e.type === 'compaction').map(summarizeEntry),
      summaryRequests: summaryAttempts,
      mainRequests: state.providerRequests.filter((r) => !r.isSummary).length,
      timeline: state.timeline.filter((e) => ['compaction_start', 'compaction_end', 'session_before_compact', 'session_compact_failed', 'queue_update', 'agent_end', 'agent_settled', 'message_end'].includes(e.type)),
    };
    // Does the session remain usable after cancel?
    const postPrompt = await Promise.race([session.prompt('CAQ post cancel prompt').then(() => 'resolved', (e) => `rejected:${e.message}`), delay(5000).then(() => 'pending')]);
    await delay(100);
    facts.postCancel = {
      postPrompt,
      mainRequests: state.providerRequests.filter((r) => !r.isSummary).length,
      userMessages: sessionManager.getEntries().filter((e) => e.type === 'message' && e.message?.role === 'user').map((e) => textOf(e.message.content).slice(0, 60)),
      compactionEntries: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      timelineTail: state.timeline.slice(-20),
    };
    session.dispose();
    result = {
      passed: facts.afterCancel.compactionEntries.length === 0 && facts.postCancel.postPrompt === 'resolved',
      ...facts,
    };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    summaryGate.resolve();
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  result.timeline = state.timeline;
  return result;
}

async function scenarioOverflow() {
  let firstMainDone = false;
  const state = await setupScenario('overflow', {
    settings: { defaultProjectTrust: 'always', compaction: { enabled: true, reserveTokens: 95000, keepRecentTokens: 10 } },
    responder: async (info) => {
      if (info.isSummary) {
        state.log('provider', 'summary_request_start', { n: info.n, hasConversationTag: info.hasConversationTag });
        return { text: 'SUMMARY_OVERFLOW', usage: usageTotal(120) };
      }
      state.log('provider', 'main_request', { n: info.n });
      if (!firstMainDone && info.n === 2) {
        firstMainDone = true;
        // stopReason length with output < maxTokens => recoverable length/overflow recovery with retry.
        return { text: 'partial-response', finishReason: 'length', usage: usageTotal(6000, 5) };
      }
      return { text: `reply-${info.n}`, usage: usageTotal(1000) };
    },
  });
  const facts = {};
  let result;
  try {
    let hookEvents = [];
    const extFactory = (pi) => {
      pi.on('session_before_compact', async (event) => {
        const rec = {
          reason: event.reason, willRetry: event.willRetry, tokensBefore: event.preparation.tokensBefore,
          firstKeptEntryId: event.preparation.firstKeptEntryId, settings: event.preparation.settings,
          messagesToSummarizeCount: event.preparation.messagesToSummarize.length,
        };
        hookEvents.push(rec);
        state.log('ext', 'session_before_compact', rec);
      });
      pi.on('session_compact', async (event) => {
        state.log('ext', 'session_compact', { reason: event.reason, willRetry: event.willRetry, fromExtension: event.fromExtension, entryId: event.compactionEntry.id });
      });
    };
    const { session, sessionManager } = await state.createSession({ extensionFactories: [extFactory] });
    await session.prompt(padTokens('OV0 prehistory', 100));
    const triggerOutcome = await session.prompt(padTokens('OV1 trigger recoverable length', 100)).then(() => 'resolved', (e) => `rejected:${e.message}`);
    facts.triggerOutcome = triggerOutcome;
    await session.waitForIdle();
    await delay(100);
    facts.hookEvents = hookEvents;
    facts.entries = sessionManager.getEntries().map(summarizeEntry);
    facts.types = sessionManager.getEntries().map((e) => e.type);
    facts.projection = sessionManager.buildSessionProjection().messages.map((m) => `${m.role}:${textOf(m.content).slice(0, 50)}`);
    facts.requests = state.providerRequests.map((r) => ({
      index: r.index, isSummary: r.isSummary, model: r.model, roles: r.messageRoles,
      starts: r.messageStarts.map((s) => s.slice(0, 70)),
    }));
    facts.timeline = state.timeline;
    facts.stats = session.getSessionStats();
    facts.usageEntries = sessionManager.getEntries().filter((e) => e.type === 'usage').map(summarizeEntry);
    session.dispose();
    result = {
      passed: hookEvents.length === 1 && hookEvents[0].reason === 'overflow' && hookEvents[0].willRetry === true && facts.entries.some((e) => e.type === 'compaction') && facts.requests.filter((r) => !r.isSummary).length === 3 && facts.requests.filter((r) => r.isSummary).length === 2,
      ...facts,
    };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  return result;
}

async function scenarioExtensionEarly(boundary) {
  const state = await setupScenario(`extension-early-${boundary}`, {
    settings: { defaultProjectTrust: 'always', compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 10 } },
    responder: async (info) => {
      if (info.isSummary) {
        state.log('provider', 'summary_request_start', { n: info.n });
        return { text: `SUMMARY_EARLY_${boundary}`, usage: usageTotal(120) };
      }
      const usage = info.n === 1 ? 1000 : info.n === 2 ? 50000 : 1000;
      state.log('provider', 'main_request', { n: info.n, usage, roles: info.messageRoles });
      return { text: `reply-${info.n}`, usage: usageTotal(usage) };
    },
  });
  const facts = {};
  let result;
  try {
    let triggered = false;
    let extCtx;
    let triggerInfo;
    const extFactory = (pi) => {
      const check = (hook, ctx) => {
        if (triggered) return undefined;
        const usage = ctx.getContextUsage();
        state.log('ext', `${hook}.check`, { usage, isIdle: ctx.isIdle(), hasPending: ctx.hasPendingMessages() });
        if (usage?.tokens != null && usage.tokens > 30000) {
          triggered = true;
          triggerInfo = { hook, usage, isIdle: ctx.isIdle(), hasPending: ctx.hasPendingMessages() };
          state.log('ext', 'ctx.compact.call', { hook, usage });
          if (boundary === 'agent_settled') {
            // Await completion via public onComplete callback inside the awaited settled handler.
            return new Promise((resolve) => {
              ctx.compact({
                onComplete: (r) => { state.log('ext', 'ctx.compact.complete', { firstKeptEntryId: r.firstKeptEntryId, tokensBefore: r.tokensBefore, summary: String(r.summary).slice(0, 80) }); resolve(); },
                onError: (e) => { state.log('ext', 'ctx.compact.error', { message: String(e?.message || e) }); resolve(); },
              });
            });
          }
          // For other boundaries, fire-and-forget (do NOT await: may deadlock abort/waitForIdle).
          ctx.compact({
            onComplete: (r) => state.log('ext', 'ctx.compact.complete', { firstKeptEntryId: r.firstKeptEntryId, tokensBefore: r.tokensBefore }),
            onError: (e) => state.log('ext', 'ctx.compact.error', { message: String(e?.message || e) }),
          });
        }
        return undefined;
      };
      pi.on('session_start', async (_e, ctx) => { extCtx = ctx; state.log('ext', 'session_start', { ctxKeys: Object.keys(ctx).sort() }); });
      pi.on(boundary, async (event, ctx) => {
        state.log('ext', `${boundary}.enter`, { isIdle: ctx.isIdle(), hasPending: ctx.hasPendingMessages(), usage: ctx.getContextUsage() });
        const out = check(boundary, ctx);
        if (out && typeof out.then === 'function') await out;
      });
    };
    const { session, settingsManager, sessionManager, model } = await state.createSession({ extensionFactories: [extFactory] });
    facts.boundary = boundary;
    facts.nativeThreshold = model.contextWindow - settingsManager.getCompactionSettings(model).reserveTokens;
    facts.userEarlyThreshold = 30000;
    facts.extCtxHasSettingsManager = extCtx ? ('settingsManager' in extCtx) : 'no-session-start';

    const p1 = await Promise.race([
      session.prompt(padTokens('EARLY M1 prehistory', 12000)).then(() => 'resolved', (e) => `rejected:${e.message}`),
      delay(5000).then(() => 'pending'),
    ]);
    facts.prompt1 = p1;
    const p2 = await Promise.race([
      session.prompt(padTokens('EARLY M2 trigger', 12000)).then(() => 'resolved', (e) => `rejected:${e.message}`),
      delay(5000).then(() => 'pending'),
    ]);
    facts.prompt2 = p2;
    if (boundary === 'before_agent_start') {
      facts.beforeTrigger = { triggered, contextUsage: session.getContextUsage(), isIdle: session.isIdle };
      const p3 = await Promise.race([
        session.prompt(padTokens('EARLY M3 trigger before_agent_start', 100)).then(() => 'resolved', (e) => `rejected:${e.message}`),
        delay(5000).then(() => 'pending'),
      ]);
      facts.prompt3 = p3;
    }
    const triggerDeadline = Date.now() + 3000;
    while (!triggered && Date.now() < triggerDeadline) await delay(50);
    facts.triggered = triggered;
    facts.triggerInfo = triggerInfo;
    // Wait for compaction entry and idle settlement (fire-and-forget paths may finish after prompt resolves).
    const compactDeadline = Date.now() + 5000;
    while (Date.now() < compactDeadline) {
      const hasCompaction = sessionManager.getEntries().some((e) => e.type === 'compaction');
      if (hasCompaction && session.isIdle) break;
      await delay(50);
    }
    const idleOutcome = await Promise.race([
      session.waitForIdle().then(() => 'idle'),
      delay(2000).then(() => 'timeout'),
    ]);
    await delay(150);
    facts.waitIdle = idleOutcome;
    let followUp = 'skipped';
    if (session.isIdle) {
      followUp = await Promise.race([
        session.prompt('EARLY follow-up').then(() => 'resolved', (e) => `rejected:${e.message}`),
        delay(5000).then(() => 'pending'),
      ]);
    }
    const entries = sessionManager.getEntries().map(summarizeEntry);
    facts.after = {
      triggered,
      isIdle: session.isIdle,
      isStreaming: session.isStreaming,
      isCompacting: session.isCompacting,
      pendingMessageCount: session.pendingMessageCount,
      followUp,
      contextUsage: session.getContextUsage(),
      compactionCount: entries.filter((e) => e.type === 'compaction').length,
      compactionEntries: entries.filter((e) => e.type === 'compaction'),
      entries,
      mainRequestCount: state.providerRequests.filter((r) => !r.isSummary).length,
      summaryRequestCount: state.providerRequests.filter((r) => r.isSummary).length,
      requests: state.providerRequests.map((r) => ({ index: r.index, isSummary: r.isSummary, roles: r.messageRoles, starts: r.messageStarts.map((s) => s.slice(0, 60)) })),
    };
    facts.timeline = state.timeline;
    session.dispose();
    result = {
      passed:
        triggered && triggerInfo.usage.tokens < facts.nativeThreshold &&
        facts.after.compactionCount === 1 && facts.after.followUp === 'resolved',
      ...facts,
    };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  return result;
}

async function scenarioExtensionLate() {
  // Public hook defers native threshold (cancel) while usage is below user late threshold 88000, allows at >88000.
  const state = await setupScenario('extension-late', {
    settings: { defaultProjectTrust: 'always' }, // native default threshold 83616
    responder: async (info, st) => {
      if (info.isSummary) return { text: 'SUMMARY_LATE', usage: usageTotal(120) };
      const planned = st.plan?.mainUsages?.[info.n - 1] ?? 1000;
      return { text: `reply-${info.n}`, usage: usageTotal(planned) };
    },
  });
  const facts = {};
  let result;
  try {
    let events = [];
    const extFactory = (pi) => {
      pi.on('session_before_compact', async (event, ctx) => {
        const contextUsage = ctx?.getContextUsage?.();
        const rec = {
          reason: event.reason, willRetry: event.willRetry,
          tokensBefore: event.preparation.tokensBefore,
          contextUsage,
          settings: event.preparation.settings,
        };
        events.push({ ...rec, action: undefined });
        if (event.reason === 'threshold' && contextUsage?.tokens != null && contextUsage.tokens <= 88000) {
          events[events.length - 1].action = 'cancel';
          state.log('ext', 'session_before_compact.cancel', rec);
          return { cancel: true };
        }
        events[events.length - 1].action = 'allow';
        state.log('ext', 'session_before_compact.allow', rec);
        return undefined;
      });
      pi.on('session_compact_failed', async (event) => { state.log('ext', 'session_compact_failed', { ...event }); });
      pi.on('session_compact', async (event) => { state.log('ext', 'session_compact', { reason: event.reason, entryId: event.compactionEntry.id }); });
    };
    const { session, sessionManager, settingsManager, model } = await state.createSession({ extensionFactories: [extFactory] });
    facts.nativeThreshold = model.contextWindow - settingsManager.getCompactionSettings(model).reserveTokens;
    facts.userLateThreshold = 88000;
    state.plan = { mainUsages: [1000, 85000, 88500] };
    await session.prompt(padTokens('LATE-M1', 12000));
    facts.afterTurn1 = {
      usage: 1000,
      compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      events: events.slice(),
      contextUsage: session.getContextUsage(),
    };
    await session.prompt(padTokens('LATE-M2', 24000));
    facts.afterTurn2 = {
      usage: 85000,
      compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      events: events.slice(),
      contextUsage: session.getContextUsage(),
    };
    await session.prompt(padTokens('LATE-M3', 12000));
    await delay(100);
    facts.afterTurn3 = {
      usage: 88500,
      compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      compactionEntries: sessionManager.getEntries().filter((e) => e.type === 'compaction').map(summarizeEntry),
      events: events.slice(),
      contextUsage: session.getContextUsage(),
    };
    facts.timeline = state.timeline;
    facts.settingsFileUnchanged = readJsonFile(state.settingsFile);
    session.dispose();
    result = {
      passed: facts.afterTurn1.compactionCount === 0 && facts.afterTurn2.compactionCount === 0 && facts.afterTurn3.compactionCount === 1 && events.some((e) => e.action === 'cancel') && events.some((e) => e.action === 'allow'),
      ...facts,
    };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  return result;
}

async function scenarioExtensionLateOverflow() {
  // Late-threshold extension cancels only threshold compactions; overflow recovery must remain intact.
  let overflowDone = false;
  const state = await setupScenario('extension-late-overflow', {
    settings: { defaultProjectTrust: 'always', compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 10 } },
    responder: async (info, st) => {
      if (info.isSummary) return { text: 'SUMMARY_LATE_OVERFLOW', usage: usageTotal(120) };
      const planned = st.plan?.mainUsages?.[info.n - 1] ?? 1000;
      if (!overflowDone && info.n === 2) {
        overflowDone = true;
        return { text: 'partial-late-overflow', finishReason: 'length', usage: usageTotal(6000, 5) };
      }
      return { text: `reply-${info.n}`, usage: usageTotal(planned) };
    },
  });
  const facts = {};
  let result;
  try {
    const events = [];
    const extFactory = (pi) => {
      pi.on('session_before_compact', async (event, ctx) => {
        const contextUsage = ctx?.getContextUsage?.();
        const rec = { reason: event.reason, willRetry: event.willRetry, contextUsage, tokensBefore: event.preparation.tokensBefore };
        if (event.reason === 'threshold' && contextUsage?.tokens != null && contextUsage.tokens <= 88000) {
          events.push({ ...rec, action: 'cancel' });
          return { cancel: true };
        }
        events.push({ ...rec, action: 'allow' });
        return undefined;
      });
    };
    const { session, sessionManager } = await state.createSession({ extensionFactories: [extFactory] });
    state.plan = { mainUsages: [1000, 1000, 1000] };
    await session.prompt(padTokens('ELOV0 prehistory', 100));
    const triggerOutcome = await session.prompt(padTokens('ELOV1 trigger overflow below late threshold', 100))
      .then(() => 'resolved', (e) => `rejected:${e.message}`);
    await session.waitForIdle();
    await delay(100);
    const entries = sessionManager.getEntries().map(summarizeEntry);
    facts.triggerOutcome = triggerOutcome;
    facts.events = events;
    facts.types = entries.map((e) => e.type);
    facts.compactionEntries = entries.filter((e) => e.type === 'compaction');
    facts.mainRequests = state.providerRequests.filter((r) => !r.isSummary).length;
    facts.summaryRequests = state.providerRequests.filter((r) => r.isSummary).length;
    facts.requests = state.providerRequests.map((r) => ({ index: r.index, isSummary: r.isSummary, roles: r.messageRoles }));
    facts.timeline = state.timeline;
    session.dispose();
    result = {
      passed:
        triggerOutcome === 'resolved' &&
        events.some((e) => e.reason === 'overflow' && e.action === 'allow') &&
        facts.compactionEntries.length === 1 && facts.mainRequests === 3 && facts.summaryRequests === 2,
      ...facts,
    };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  return result;
}

async function scenarioVirtual() {
  const state = await setupScenario('virtual-models', {
    settings: {
      defaultProjectTrust: 'always',
      compaction: {
        enabled: true, reserveTokens: 16384, keepRecentTokens: 1000,
        modelOverrides: {
          'offline-script/small': { reserveTokens: 5000, keepRecentTokens: 111 },
          'offline-script/large': { reserveTokens: 12000, keepRecentTokens: 222 },
        },
      },
    },
    responder: async (info, st) => {
      if (info.isSummary) return { text: `SUMMARY_VIRTUAL_${info.model}`, usage: usageTotal(120) };
      const planned = st.plan?.mainUsages?.[info.n - 1] ?? 1000;
      return { text: `reply-${info.n}`, usage: usageTotal(planned) };
    },
  });
  const facts = {};
  let result;
  try {
    let hookLog = [];
    const extFactory = (pi) => {
      pi.on('session_before_compact', async (event) => {
        const rec = { reason: event.reason, willRetry: event.willRetry, tokensBefore: event.preparation.tokensBefore, settings: event.preparation.settings };
        hookLog.push(rec);
        state.log('ext', 'session_before_compact', rec);
      });
      pi.on('session_compact', async (event) => {
        state.log('ext', 'session_compact', { reason: event.reason, entryId: event.compactionEntry.id, firstKeptEntryId: event.compactionEntry.firstKeptEntryId });
      });
    };
    let routeLog = [];
    const { session, sessionManager, modelRuntime, settingsManager } = await state.createSession({
      extensionFactories: [extFactory],
      setupRuntime: async (rt) => {
        const large = rt.getPhysicalModel('offline-script', 'large');
        const small = rt.getPhysicalModel('offline-script', 'small');
        rt.registerVirtualModel({
          provider: 'offline-virtual',
          id: 'auto',
          name: 'Auto',
          thinkingLevels: ['off'],
          input: ['text'],
          contextWindow: 100000,
          maxTokens: 512,
          route(request) {
            const joined = request.messages.map((m) => textOf(m.content)).join('\n');
            const target = request.reason === 'direct'
              ? large
              : joined.includes('route-small') ? small : large;
            routeLog.push({ reason: request.reason, selected: `${request.model.provider}/${request.model.id}`, target: target ? `${target.provider}/${target.id}` : null });
            return { model: target, thinkingLevel: 'off' };
          },
        });
      },
    });
    const virtualModel = modelRuntime.getModel('offline-virtual', 'auto');
    await session.setModel(virtualModel);
    facts.selection = {
      selected: `${session.model.provider}/${session.model.id}`,
      isVirtualApi: session.model.api,
      virtualContextWindow: session.model.contextWindow,
      settingsForVirtual: settingsManager.getCompactionSettings(virtualModel),
      settingsForSmallPhysical: settingsManager.getCompactionSettings(modelRuntime.getPhysicalModel('offline-script', 'small')),
      settingsForLargePhysical: settingsManager.getCompactionSettings(modelRuntime.getPhysicalModel('offline-script', 'large')),
    };
    // Route to large; usage 90000 is above script default threshold 83616 but below large default 183616.
    state.plan = { mainUsages: [90000, 25000] };
    await session.prompt(padTokens('VIRT-M1 route-large', 6000));
    facts.afterLargeRoute = {
      routeLog: routeLog.slice(),
      contextUsage: session.getContextUsage(),
      routedModel: session.routedModel ? `${session.routedModel.model.provider}/${session.routedModel.model.id}` : undefined,
      compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      providerModels: state.providerRequests.map((r) => ({ index: r.index, isSummary: r.isSummary, model: r.model })),
      hookLog: hookLog.slice(),
    };
    await session.prompt(padTokens('VIRT-M2 route-small', 6000));
    await delay(100);
    facts.afterSmallRoute = {
      routeLog: routeLog.slice(),
      contextUsage: session.getContextUsage(),
      routedModel: session.routedModel ? `${session.routedModel.model.provider}/${session.routedModel.model.id}` : undefined,
      compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      compactionEntries: sessionManager.getEntries().filter((e) => e.type === 'compaction').map(summarizeEntry),
      providerRequests: state.providerRequests.map((r) => ({ index: r.index, isSummary: r.isSummary, model: r.model, roles: r.messageRoles })),
      hookLog: hookLog.slice(),
    };
    facts.timeline = state.timeline;
    session.dispose();
    result = { passed: facts.afterLargeRoute.compactionCount === 0 && facts.afterSmallRoute.compactionCount === 1, ...facts };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  return result;
}

async function scenarioDisabledAuto() {
  const state = await setupScenario('disabled-auto', {
    settings: { defaultProjectTrust: 'always', compaction: { enabled: false, reserveTokens: 95000, keepRecentTokens: 10 } },
    responder: async (info) => {
      if (info.isSummary) return { text: 'SUMMARY_MANUAL_WHEN_DISABLED', usage: usageTotal(120) };
      return { text: `reply-${info.n}`, usage: usageTotal(6000) };
    },
  });
  const facts = {};
  let result;
  try {
    const { session, sessionManager } = await state.createSession();
    facts.autoEnabled = session.autoCompactionEnabled;
    await session.prompt(padTokens('DIS1 triggers nothing because auto off', 100));
    await session.prompt(padTokens('DIS2 still auto off', 100));
    facts.afterAutoPrompt = {
      compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      contextUsage: session.getContextUsage(),
    };
    const res = await session.compact('manual when disabled');
    facts.manual = {
      compactionCount: sessionManager.getEntries().filter((e) => e.type === 'compaction').length,
      firstKeptEntryId: res.firstKeptEntryId,
      summary: String(res.summary).slice(0, 80),
    };
    facts.timeline = state.timeline;
    session.dispose();
    result = { passed: !facts.autoEnabled && facts.afterAutoPrompt.compactionCount === 0 && facts.manual.compactionCount === 1, ...facts };
  } catch (err) {
    result = { passed: false, error: String(err?.stack || err), ...facts };
  } finally {
    await state.close();
  }
  result.network = { entries: state.network, allowedOnly: netOk(state) };
  return result;
}

const SCENARIOS = {
  'api-surface': scenarioApiSurface,
  'threshold-strict-default': scenarioStrictDefault,
  'threshold-session-overrides': scenarioSessionOverrides,
  'threshold-settings-file': scenarioSettingsFile,
  'retention': scenarioRetention,
  'cancel-manual': runCancelManualGated,
  'auto-queue': scenarioAutoQueue,
  'cancel-auto-queue': scenarioCancelAutoQueue,
  'overflow': scenarioOverflow,
  'extension-early-turn_end': () => scenarioExtensionEarly('turn_end'),
  'extension-early-agent_end': () => scenarioExtensionEarly('agent_end'),
  'extension-early-agent_before_settle': () => scenarioExtensionEarly('agent_before_settle'),
  'extension-early-agent_settled': () => scenarioExtensionEarly('agent_settled'),
  'extension-early-before_agent_start': () => scenarioExtensionEarly('before_agent_start'),
  'extension-late': scenarioExtensionLate,
  'extension-late-overflow': scenarioExtensionLateOverflow,
  'virtual-models': scenarioVirtual,
  'disabled-auto': scenarioDisabledAuto,
};

function summarizeResult(res) {
  return JSON.stringify(res, (k, v) => {
    if (typeof v === 'string' && v.length > 4000) return v.slice(0, 4000) + `…[truncated ${v.length}]`;
    return v;
  }, 2);
}

async function main() {
  const names = SCENARIO === 'all' ? Object.keys(SCENARIOS) : [SCENARIO];
  const summary = {};
  for (const name of names) {
    const fn = SCENARIOS[name];
    if (!fn) { console.error(`unknown scenario: ${name}`); process.exitCode = 2; return; }
    console.error(`\n=== scenario: ${name} ===`);
    const result = await fn();
    summary[name] = { passed: result.passed, error: result.error };
    const outDir = path.join(here, 'evidence');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, `${name}.json`), JSON.stringify(result, null, 2));
    const brief = {
      passed: result.passed,
      error: result.error,
      networkAllowedOnly: result.network?.allowedOnly,
      timelineTail: result.timeline?.slice(-8).map((e) => ({ seq: e.seq, source: e.source, type: e.type, reason: e.reason, action: e.action })),
    };
    console.error(summarizeResult(brief));
    if (!result.passed) process.exitCode = 1;
  }
  writeFileSync(path.join(here, 'evidence', 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify({ scenarios: summary }, null, 2));
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
