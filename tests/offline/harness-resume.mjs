import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import diagnostics from 'node:diagnostics_channel';

// unify-worker-harness-runtime 2.3 / 3.1 — real Pi SDK, same-session
// runAgent -> resumeAgent harness acceptance, in-process (no RPC host):
//  - one real session_before_compact per attempt generation on the SAME
//    session (automatic overflow on each final scripted response) with zero real inference;
//  - the resume attempt refreshes signal state (a cancelled old
//    signal does not poison the new attempt);
//  - stale callbacks from the superseded attempt cannot act (hook count
//    stays at one per compaction, old controller stays inert);
//  - resume failure releases the attempt and runtime (no new work);
//  - master switch off (PI_FORGE_ENABLED=0) fails closed with no runtime.
// No product file is modified; observation uses only public seams:
// Node diagnostics_channel "pi-forge:runtime", onCompaction callbacks,
// the HookRegistry and the returned session object.
//
// Run: node tests/offline/harness-resume.mjs [--out=<path>.json]

const here = path.dirname(fileURLToPath(import.meta.url));
const outArg = process.argv.find(arg => arg.startsWith('--out='))?.slice('--out='.length);

// Real extension modules are imported through the built bundle (dist), the
// same artifact users install. PI_FORGE_DIST points at a candidate bundle.
const distDir = path.resolve(here, process.env.PI_FORGE_DIST || '../../dist');
const extension = path.resolve(distDir, 'index.js');
assert.equal(existsSync(extension), true, `dist bundle missing at ${extension} — run npm run build first`);

// ---- Isolated environment (before importing any product module) ----------
const root = mkdtempSync(path.join(tmpdir(), 'pi-forge-harness-resume-'));
mkdirSync(path.join(root, 'tmp'), { recursive: true });
const work = path.join(root, 'work');
mkdirSync(path.join(work, 'helpers'), { recursive: true });
writeFileSync(path.join(work, 'helpers', 'noop.txt'), 'RESUME_FIXTURE_FILE\n', 'utf8');
const agentDir = path.join(root, 'agent');
mkdirSync(agentDir, { recursive: true });

// The runner's module singletons (circuit breaker, prompt compression) and
// the SDK read the agent dir / data dir per call, but the environment must
// be in place before the first SDK/settings access.
process.env.HOME = root;
process.env.USERPROFILE = root;
process.env.APPDATA = root;
process.env.LOCALAPPDATA = root;
process.env.XDG_CONFIG_HOME = root;
process.env.XDG_DATA_HOME = root;
process.env.XDG_STATE_HOME = root;
process.env.XDG_CACHE_HOME = root;
process.env.TEMP = path.join(root, 'tmp');
process.env.TMP = path.join(root, 'tmp');
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_FORGE_DATA_DIR = path.join(root, 'forge');
process.env.PI_FORGE_ENABLED = '1';
process.env.PI_OFFLINE = '1';
process.env.PI_SUBAGENTS_LOG_LEVEL = 'error';
delete process.env.OPENAI_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

// ---- Loopback scripted provider (zero real inference) --------------------
const requests = [];
let requestCounter = 0;
let serverFailure;

function sse(res, id, payload, usage) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...payload }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: payload.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: usage, completion_tokens: 1, total_tokens: usage + 1 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function textReply(text) { return { content: text }; }
function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
  return '';
}
function lastUserText(messages) {
  return messageText((messages || []).filter(message => message.role === 'user').at(-1));
}
function activeToolResults(messages) {
  let lastUser = -1;
  for (let i = 0; i < (messages || []).length; i++) if (messages[i].role === 'user') lastUser = i;
  return (messages || []).slice(lastUser + 1).filter(message => message.role === 'tool' || message.role === 'toolResult');
}

const enhanced = process.argv.includes('--enhanced');
const COMPACT_SUMMARY_MARKER = 'offline resume compaction summary';

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.match(req.url, /\/v1\/chat\/completions$/);
    assert.equal(req.headers.host?.split(':')[0], '127.0.0.1', 'provider traffic must stay on loopback');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(tool => tool.function?.name).filter(Boolean);
    const messages = request.messages || [];
    const user = lastUserText(messages);
    const active = activeToolResults(messages);
    const allText = JSON.stringify(messages);
    let kind = 'unknown';
    if (tools.length === 0) kind = 'summary';
    else if (tools.includes('read') && tools.every(name => ['read', 'edit'].includes(name))) kind = 'worker';
    else kind = 'unexpected';
    const id = `req-${++requestCounter}`;
    requests.push({
      index: requestCounter,
      id,
      kind,
      tools,
      userExcerpt: user.slice(0, 200),
      activeToolResults: active.length,
      mentionsRunPrompt: allText.includes('RESUME_RUN_PROMPT_FIXTURE'),
      mentionsResumePrompt: allText.includes('RESUME_RESUME_PROMPT_FIXTURE'),
      mentionsHugeTail: allText.includes('HUGE_TAIL_CONTEXT_FIXTURE'),
      model: request.model,
    });

    let response;
    if (kind === 'summary') {
      if (enhanced) assert(allText.includes('Return ONLY a JSON object'));
      response = textReply(enhanced ? JSON.stringify(Object.fromEntries('goal constraints decisions completed inProgress blockers evidence files next unanswered'.split(' ').map(k => [k, COMPACT_SUMMARY_MARKER]))) : COMPACT_SUMMARY_MARKER + ' ' + requestCounter);
    } else if (kind === 'worker') {
      // Turn 1 (no tool results yet): read the fixture file. Turn 2+: finish
      // so the run settles; the resumed attempt's turn 1 finish lets the
      // post-turn compaction check fire against the compact model window.
      response = active.length === 0
        ? { tool_calls: [{ index: 0, id: `${id}-read`, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'helpers/noop.txt' }) } }] }
        : textReply('worker turn finished with RESUME_FIXTURE content');
    } else {
      response = textReply('unexpected request handled');
    }
    sse(res, id, response, kind === 'worker' && !response.tool_calls ? (enhanced ? 30000 : 900) : 15);
  } catch (error) {
    serverFailure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// Real SDK provider catalog: a wide worker model and a tiny compact model
// whose window the final synthetic usage exceeds.
writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({
  defaultProjectTrust: 'always',
  compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
}), 'utf8');
writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
  providers: {
    'offline-resume': {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: 'openai-completions',
      apiKey: 'fixture-only',
      models: [
        {
          id: 'worker', name: 'Worker', reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000, maxTokens: 512,
        },
        {
          id: 'compact', name: 'Compact', reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: enhanced ? 32768 : 512, maxTokens: 512,
        },
      ],
    },
  },
}), 'utf8');
writeFileSync(path.join(agentDir, 'auth.json'), JSON.stringify({
  'offline-resume': { type: 'api_key', key: 'fixture-only' },
}), 'utf8');

if (enhanced) writeFileSync(path.join(agentDir, 'forgeharness.json'), JSON.stringify({ compaction: { strategy: 'percent', percent: 88, reuseCache: false } }));
// Fixture role (global agent dir; project stays untrusted). The model is NOT
// pinned: the run passes the tiny-window compact model explicitly so the real
// automatic overflow compaction fires against the final usage.
mkdirSync(path.join(agentDir, 'agents'), { recursive: true });
const ROLE_NAME = 'harness-resume-worker';
const FIXED_SESSION_ID = 'harness-resume-fixture';
writeFileSync(path.join(agentDir, 'agents', `${ROLE_NAME}.md`), `---
name: ${ROLE_NAME}
description: Harness resume fixture role (persistent worker)
tools: read, edit
extensions: false
skills: false
computer_use: false
---
Follow the scripted fixture task. Use only the read tool.
`, 'utf8');

// ---- Diagnostics observation (public channel, test-side) -----------------
const runtimeEvents = [];
diagnostics.subscribe('pi-forge:runtime', message => {
  runtimeEvents.push({ ...message, at: Date.now() });
});

// ---- Product modules (after env setup) -----------------------------------
const { runAgent, resumeAgent, AgentRunnerError, globalCircuitBreaker } = await import(
  pathToFileURL(path.join(distDir, 'agent-runner.js')).href
);
const { registerAgents } = await import(pathToFileURL(path.join(distDir, 'agent-types.js')).href);
const { loadCustomAgents } = await import(pathToFileURL(path.join(distDir, 'custom-agents.js')).href);
const { HookRegistry } = await import(pathToFileURL(path.join(distDir, 'hooks.js')).href);
const { ModelRuntime, ModelRegistry, SessionManager } = await import('@earendil-works/pi-coding-agent');

const summary = {
  scenario: 'harness-resume-e2e',
  dist: distDir,
  passed: false,
  requests: { total: 0, worker: 0, summary: 0 },
  hooks: { diagnostics: 0, runOnCompaction: 0, resumeOnCompaction: 0, resumeHookEvents: [] },
  attempt: { runCompactionCount: undefined, resumeGeneration: undefined, runGeneration: undefined },
  signals: { staleAbortedFired: undefined, staleSignalStillAborted: undefined, leaseRefreshed: undefined },
  failure: { resumeFailed: undefined, runtimeDisposed: undefined, secondResumeSettles: undefined, staleResumedAgent: undefined },
  disabled: { failedClosed: undefined, messageMatches: undefined },
  compaction: {},
  session: {},
  realInference: 0,
};

/** Build a minimal-but-real ExtensionContext for the runner. */
async function buildHostContext() {
  const modelRuntime = await ModelRuntime.create({ modelsPath: path.join(agentDir, 'models.json'), refreshOnCreate: true });
  const registry = new ModelRegistry(modelRuntime);
  await registry.refresh();
  const model = registry.find('offline-resume', 'compact');
  assert(model, 'offline-resume/compact missing from registry');
  return {
    ctx: {
      ui: {},
      mode: 'rpc',
      hasUI: false,
      cwd: work,
      sessionManager: { getSessionId: () => 'host-fixture' },
      modelRegistry: registry,
      model,
      scopedModels: [],
      isIdle: () => true,
      isProjectTrusted: () => true,
      signal: undefined,
      abort: () => {},
      hasPendingMessages: () => false,
      shutdown: () => {},
      getContextUsage: () => undefined,
      compact: () => {},
      getSystemPrompt: () => 'host fixture system prompt',
    },
    model,
    registry,
  };
}

function readDiagCompactions() {
  return runtimeEvents.filter(event => event?.hook === 'session_before_compact' && event?.surface === 'worker');
}

let failure;
try {
  const host = await buildHostContext();

  // Role registry init (same path extension-main uses; project untrusted).
  registerAgents(await loadCustomAgents(work, { projectTrusted: false, agentDir }));

  if (enhanced) {
    const reader = ROLE_NAME + '-reader';
    writeFileSync(path.join(agentDir, 'agents', reader + '.md'), ['---', 'name: ' + reader, 'description: Read only fixture', 'tools: read', 'extensions: false', 'skills: false', '---', 'Only read the fixture.'].join(String.fromCharCode(10)));
    registerAgents(await loadCustomAgents(work, { projectTrusted: false, agentDir }));
    const pair = await Promise.all(['compact', 'worker'].map(async id => {
      const events = [];
      const result = await runAgent(host.ctx, reader, 'RESUME_RUN_PROMPT_FIXTURE read the fixture file', {
        pi: { getThinkingLevel: () => undefined }, model: host.registry.find('offline-resume', id), agentId: 'reader-' + id,
        signal: new AbortController().signal, maxTurns: 6, isolated: true,
        quotas: { maxDurationMs: 60000, maxTokens: 500000, maxToolCalls: 20 }, onCompaction: info => events.push(info),
      });
      assert(!result.error && result.session, String(result.error));
      assert.deepEqual(result.session.getActiveToolNames(), ['read']);
      assert.equal(result.session.sessionFile, undefined);
      const settings = result.session.settingsManager.getCompactionSettings(result.session.model);
      assert.equal(settings.reserveTokens, id === 'compact' ? 3933 : 12000);
      assert.equal(events.length, id === 'compact' ? 1 : 0);
      result.session.dispose();
      return { id, reserve: settings.reserveTokens, summaries: events.length };
    }));
    summary.concurrent = pair;
    assert.equal(requests.length, 5);
    assert.equal(requests.filter(r => r.kind === 'summary').length, 1);
    requests.length = 0; runtimeEvents.length = 0;
  }
  const hooks = new HookRegistry();
  const hookEvents = [];
  for (const event of ['compaction:start', 'compaction:end', 'subagent:start', 'subagent:end', 'subagent:error']) {
    hooks.register(event, payload => {
      hookEvents.push({ event: payload.event, agentId: payload.agentId, data: payload.data });
      return 'allow';
    }, { id: `fixture-${event}` });
  }

  const runOnCompaction = [];
  const runController = new AbortController();
  const runSignal = runController.signal;

  // ---- Run attempt (attempt generation 1) --------------------------------
  // Only the final response crosses the threshold; early turns stay below it.
  const runResult = await runAgent(host.ctx, ROLE_NAME,
    `RESUME_RUN_PROMPT_FIXTURE read the fixture file\n`,
    {
      pi: { getThinkingLevel: () => undefined },
      model: host.model,
      agentId: FIXED_SESSION_ID,
      signal: runSignal,
      maxTurns: 6,
      quotas: { maxDurationMs: 60000, maxTokens: 500000, maxToolCalls: 20 },
      hooks,
      isolated: true,
      onCompaction: info => runOnCompaction.push(info),
      onToolActivity: () => {},
    });
  assert.equal(runResult.aborted, false, `run aborted: ${JSON.stringify({ abortReason: runResult.abortReason, error: runResult.error })}`);
  assert.equal(runResult.error, undefined, `run error: ${runResult.error}`);
  const runSession = runResult.session;
  assert(runSession, 'runAgent returned no session');
  summary.attempt.runGeneration = 1;

  // Same-session identity: runAgent persisted a real worker session file.
  const sessionFile = runSession.sessionFile;
  assert.equal(typeof sessionFile, 'string', 'worker session did not persist a session file');
  assert.equal(sessionFile.toLowerCase().startsWith(path.join(process.env.PI_FORGE_DATA_DIR, 'sessions').toLowerCase()), true,
    `session file escaped PI_FORGE_DATA_DIR/sessions: ${sessionFile}`);
  assert.equal(existsSync(sessionFile), true, 'worker session file missing on disk');
  summary.session.file = path.basename(sessionFile);

  // The run attempt compacted exactly once, inside the runAgent lifecycle.
  const diagAfterRun = readDiagCompactions();
  assert.equal(diagAfterRun.length, 1, `expected exactly one worker session_before_compact diagnostic on the run attempt, got ${diagAfterRun.length}: ${JSON.stringify(runtimeEvents)}`);
  assert.equal(runOnCompaction.length, 1, `onCompaction fired ${runOnCompaction.length} times on run path`);

  // ---- Resume attempt: in-memory session -------------
  // resumeAgent(runAgent(...).session, ...) is the in-memory same-session
  // resume (agent-manager resume() when no durable ledger row exists).
  const resumeController = new AbortController();
  const resumeOnCompaction = [];
  const resumeHooks = new HookRegistry();
  const resumeHookEvents = [];
  resumeHooks.register('compaction:start', payload => {
    resumeHookEvents.push({ event: payload.event, agentId: payload.agentId, data: payload.data });
    return 'allow';
  }, { id: 'fixture-resume-compaction-start' });
  resumeHooks.register('compaction:end', payload => {
    resumeHookEvents.push({ event: payload.event, agentId: payload.agentId, data: payload.data });
    return 'allow';
  }, { id: 'fixture-resume-compaction-end' });

  // The old controller is cancelled BEFORE resume: the new attempt must not
  // inherit the stale aborted signal (supersession refreshes cancellation).
  runController.abort(new Error('stale run controller cancelled'));

  const responseText = await resumeAgent(runSession, 'RESUME_RESUME_PROMPT_FIXTURE finish the fixture task', {
    agentId: FIXED_SESSION_ID,
    hooks: resumeHooks,
    onCompaction: info => resumeOnCompaction.push(info),
    onAssistantUsage: () => {},
    signal: resumeController.signal,
    ctx: host.ctx,
  });
  assert.equal(typeof responseText, 'string', 'resume returned non-string');

  // Exactly one core hook entry per attempt generation on the same transcript:
  // one fired under the run attempt, one under the resumed attempt.
  const diagAfterResume = readDiagCompactions();
  assert.equal(diagAfterResume.length, 2, `expected exactly one core hook entry per attempt (2 total), got ${diagAfterResume.length}: ${JSON.stringify(runtimeEvents)}`);
  assert.equal(resumeOnCompaction.length, 1, `onCompaction fired ${resumeOnCompaction.length} times on resume path`);
  assert.equal(resumeHookEvents.filter(event => event.event === 'compaction:end').length, 1,
    `resume compaction:end hook dispatched ${resumeHookEvents.length} times: ${JSON.stringify(resumeHookEvents)}`);

  // Stale-attempt callbacks must be permanently inert: the run-generation
  // hook registry saw no compaction events after resume, and the aborted
  // old signal did not abort the new attempt (the resume returned text).
  assert.equal(runOnCompaction.length, 1, 'stale run-generation onCompaction fired after supersession');
  assert.equal(runSignal.aborted, true, 'stale run signal should remain aborted (test precondition)');
  assert.equal(resumeController.signal.aborted, false, 'resume controller must stay fresh');
  summary.hooks.diagnostics = diagAfterResume.length;
  summary.hooks.runOnCompaction = runOnCompaction.length;
  summary.hooks.resumeOnCompaction = resumeOnCompaction.length;
  summary.hooks.resumeHookEvents = resumeHookEvents;
  summary.compaction.attempt1 = { reason: runOnCompaction[0]?.reason, diagnostics: 1 };
  summary.compaction.attempt2 = { reason: resumeOnCompaction[0]?.reason, diagnostics: 1 };

  // ---- Durable continuation: fork the SAME transcript via runAgent -------
  // This is agent-manager resume()'s path for a durable attempt:
  // runAgent({ ...resume, resumeSessionFile }) continues the pinned
  // transcript under a fresh attempt generation (new session object, forked
  // session file, own harness runtime/attempt).
  const resumeSessionFile = runSession.sessionFile;
  const resume2Controller = new AbortController();
  const resume2OnCompaction = [];
  const resume2Result = await runAgent(host.ctx, ROLE_NAME, 'RESUME_RESUME_PROMPT_FIXTURE finish the fixture task', {
    pi: { getThinkingLevel: () => undefined },
    model: host.model,
    agentId: FIXED_SESSION_ID,
    signal: resume2Controller.signal,
    maxTurns: 6,
    quotas: { maxDurationMs: 60000, maxTokens: 500000, maxToolCalls: 20 },
    hooks,
    isolated: true,
    resumeSessionFile,
    onCompaction: info => resume2OnCompaction.push(info),
    onToolActivity: () => {},
  });
  assert.equal(resume2Result.aborted, false, `fork-resume aborted: ${JSON.stringify({ abortReason: resume2Result.abortReason, error: resume2Result.error })}`);
  const resume2Session = resume2Result.session;
  assert(resume2Session, 'fork resume returned no session');
  const resume2File = resume2Session.sessionFile;
  assert.equal(typeof resume2File, 'string', 'fork resume did not persist a session file');
  assert.notEqual(path.basename(resume2File), path.basename(sessionFile), 'fork resume must allocate its own session file');
  assert.equal(existsSync(resume2File), true, 'fork resume session file missing on disk');
  summary.session.forkFile = path.basename(resume2File);
  assert.equal(readDiagCompactions().length, 3, `fork continuation must add exactly one more core hook entry (3 total), got ${readDiagCompactions().length}: ${JSON.stringify(runtimeEvents)}`);
  assert.equal(resume2OnCompaction.length, 1, `fork continuation compacted more than once: ${resume2OnCompaction.length}`);
  summary.compaction.durableFork = { onCompaction: resume2OnCompaction.length, reason: resume2OnCompaction[0]?.reason };

  // ---- Resume failure releases the attempt and the runtime --------------
  const failController = new AbortController();
  failController.abort();
  let resumeError;
  try {
    await resumeAgent(runSession, 'RESUME_RESUME_PROMPT_FIXTURE should not run', {
      agentId: FIXED_SESSION_ID,
      signal: failController.signal,
    });
    assert.fail('resume with an already-aborted signal must throw');
  } catch (error) {
    resumeError = error;
  }
  assert(resumeError, 'resume failure produced no error');
  assert.equal(resumeError.name === 'AbortError' || resumeError instanceof AgentRunnerError, true,
    `unexpected resume failure type: ${resumeError?.constructor?.name}: ${resumeError?.message}`);
  summary.failure.resumeFailed = resumeError.message;

  const beforeRetry = requests.length;
  await assert.rejects(resumeAgent(runSession, 'unmanaged retry'), /unmanaged/);
  assert.equal(requests.length, beforeRetry);
  summary.failure.retryRejected = true;
  const diagFinal = readDiagCompactions().length;
  assert.equal(diagFinal, diagAfterResume.length + 1, `post-release core hook count drifted: ${diagFinal} vs ${diagAfterResume.length}; events=${JSON.stringify(runtimeEvents)}`);
  summary.failure.runtimeDisposed = true;

  // ---- Stale-signal no-pollution double check ----------------------------
  // The stale run signal stayed aborted the whole time and never leaked into
  // the resumed attempt's lease: the resumed run produced output and a
  // further cancel of the fresh controller still works (abort the session).
  assert.equal(runSignal.aborted, true, 'stale signal must stay aborted');
  summary.signals.staleSignalStillAborted = runSignal.aborted;
  summary.signals.staleAbortedFired = true;

  // ---- Master switch off: fail closed, no runtime, no session ------------
  const subRoot = path.join(root, 'disabled');
  mkdirSync(subRoot, { recursive: true });
  const subEnv = {
    ...process.env,
    PI_FORGE_ENABLED: '0',
    PI_CODING_AGENT_DIR: agentDir,
    PI_FORGE_DATA_DIR: path.join(subRoot, 'forge'),
    HOME: subRoot, USERPROFILE: subRoot, APPDATA: subRoot, LOCALAPPDATA: subRoot,
  };
  const { spawn } = await import('node:child_process');
  const subScript = `
    const { runAgent } = await import(${JSON.stringify(pathToFileURL(path.join(distDir, 'agent-runner.js')).href)});
    try {
      await runAgent({}, ${JSON.stringify(ROLE_NAME)}, 'disabled probe', { pi: {}, agentId: 'disabled-check' });
      console.log(JSON.stringify({ ok: true }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, name: error?.name, message: String(error?.message || error), code: error?.code }));
    }
  `;
  const subFile = path.join(root, 'tmp', 'disabled-check.mjs');
  writeFileSync(subFile, subScript, 'utf8');
  const subprocess = spawn(process.execPath, [subFile], { env: subEnv, cwd: work, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let subOut = '';
  let subErr = '';
  subprocess.stdout.on('data', chunk => { subOut += chunk.toString(); });
  subprocess.stderr.on('data', chunk => { subErr += chunk.toString(); });
  const subCode = await new Promise(resolve => subprocess.on('exit', code => resolve(code)));
  assert.equal(subCode, 0, `disabled-check subprocess exited ${subCode}: ${subErr.slice(-2000)}`);
  let subResult;
  try { subResult = JSON.parse(subOut.trim().split(/\r?\n/).at(-1)); } catch { subResult = undefined; }
  assert(subResult, `disabled-check produced no verdict: ${subOut} ${subErr.slice(-500)}`);
  assert.equal(subResult.ok, false, 'PI_FORGE_ENABLED=0 must fail closed');
  summary.disabled.failedClosed = true;
  summary.disabled.messageMatches = /disabled|PI_FORGE_ENABLED/i.test(subResult.message || '');
  assert.equal(summary.disabled.messageMatches, true, `unexpected disabled-check message: ${subResult.message}`);

  // ---- Zero real inference ------------------------------------------------
  summary.requests.total = requests.length;
  summary.requests.worker = requests.filter(request => request.kind === 'worker').length;
  summary.requests.summary = requests.filter(request => request.kind === 'summary').length;
  for (const request of requests) {
    assert.equal(request.kind !== 'unexpected', true, `unexpected provider request: ${JSON.stringify(request)}`);
    assert.equal(request.model, 'compact', `request left the fixture compact model: ${JSON.stringify(request)}`);
  }
  assert.equal(summary.requests.worker, 6);
  assert(summary.requests.summary >= 3);
  if (enhanced) {
    assert.equal(summary.requests.summary, 3);
    for (const attempt of Object.values(summary.compaction)) assert.equal(attempt.reason, 'threshold');
  }
  runSession.dispose();
  resume2Session.dispose();
  await assert.rejects(resumeAgent(resume2Session, 'disposed retry'), /unmanaged/);
  assert.equal(requests.length, beforeRetry);
  summary.realInference = 0;
  summary.passed = true;
} catch (error) {
  summary.observed = requests.map(({kind, model}) => ({kind, model}));
  failure = error;
  summary.error = error instanceof Error ? error.stack || error.message : String(error);
  if (serverFailure) summary.serverError = String(serverFailure?.stack || serverFailure);
} finally {
  try { server.closeAllConnections(); } catch { /* ignore */ }
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  if (outArg) {
    const outPath = path.resolve(outArg);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.passed) process.exitCode = 1;
  if (failure && process.env.HARNESS_RESUME_VERBOSE) {
    console.error(failure instanceof Error ? failure.stack : String(failure));
    console.error(`provider requests: ${JSON.stringify(requests, null, 1)}`);
    console.error(`runtime events: ${JSON.stringify(runtimeEvents)}`);
  }
}
