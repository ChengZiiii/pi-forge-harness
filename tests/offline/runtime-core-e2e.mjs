import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertLoopbackOnly } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs';
import {
  RUNTIME_CORE_NEEDLE,
  RUNTIME_CORE_READ_CONTENT,
  RUNTIME_CORE_OUTSIDE_CONTENT,
  RUNTIME_CORE_READER_ROLE,
  RUNTIME_CORE_WORKER_ROLE,
  writeRuntimeCoreRoles,
  writeRuntimeCoreWorkFixture,
} from './runtime-core-fixtures.mjs';

// Real isolated Pi RPC acceptance for unify-worker-harness-runtime 2.2 / 3.1:
//  - shared core is injected into main session and workers even when external
//    extensions are disabled; a real compaction reaches the shared
//    session_before_compact hook exactly once on main and once on a worker.
//  - observable hook entry is Node diagnostics_channel "pi-forge:runtime"
//    subscribed by runtime-core-observer.cjs (test-side preload); no product
//    file/env backdoor is required.
//  - tool declaration counts and per-request uniqueness are asserted from
//    loopback scripted provider requests for main, read-only reader, and
//    normal worker roles, plus Bash timeout, authorized grep, and read-only
//    boundaries. No real model traffic (all provider usage is zero).
//
// Run baseline (0.5.0 source or built bundle):
//   node tests/offline/runtime-core-e2e.mjs --baseline
// Run candidate bundle strictly (hooks must be exactly once per surface):
//   PI_FORGE_DIST=archive/2026-12-21-runtime/candidate/dist/index.js \
//     node tests/offline/runtime-core-e2e.mjs
// Optional evidence output: --out=archive/2026-12-21-runtime/e2e/<name>.json

const baseline = process.argv.includes('--baseline');
const outArg = process.argv.find(arg => arg.startsWith('--out='))?.slice('--out='.length);
const pi = defaultPi;
const builtDefault = path.resolve(offlineDir, '../../dist/index.js');
const sourceDefault = path.resolve(offlineDir, '../../src/index.ts');
const extension = process.env.PI_FORGE_DIST
  ? path.resolve(offlineDir, process.env.PI_FORGE_DIST)
  : existsSync(builtDefault) ? builtDefault : sourceDefault;
const observer = path.join(offlineDir, 'runtime-core-observer.cjs');

const root = mkdtempSync(path.join(tmpdir(), 'pi-forge-runtime-core-'));
const hookLog = path.join(root, 'runtime-diagnostics.jsonl');
const sdkLog = path.join(root, 'runtime-sdk.jsonl');
const workFixture = writeRuntimeCoreWorkFixture(root);
const work = workFixture.work;
const requests = [];
let requestCounter = 0;
let serverFailure;
let failure;
const scenarioTiming = {};

function sse(res, id, payload) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...payload }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: payload.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function toolCall(name, args, id) {
  return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}
function textReply(text) { return { content: text }; }
function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
  return '';
}
function activeToolResults(messages) {
  let lastUser = -1;
  for (let i = 0; i < (messages || []).length; i++) if (messages[i].role === 'user') lastUser = i;
  return (messages || []).slice(lastUser + 1).filter(message => message.role === 'tool' || message.role === 'toolResult');
}
function lastUserText(messages) {
  const users = (messages || []).filter(message => message.role === 'user');
  return messageText(users.at(-1));
}

const readerPrompt = `READER_COMPACT_FIXTURE ${'x'.repeat(30000)}`;
const workerPrompt = `WORKER_TOOLS_FIXTURE ${'worker '.repeat(40)}`;

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(tool => tool.function?.name).filter(Boolean);
    const toolParameters = Object.fromEntries((request.tools || []).map(tool => {
      const name = tool.function?.name;
      return [name, Object.keys(tool.function?.parameters?.properties || {})];
    }).filter(([name]) => name === 'bash' || name === 'grep' || name === 'read'));
    const toolDescriptions = Object.fromEntries((request.tools || []).map(tool => {
      const name = tool.function?.name;
      return [name, String(tool.function?.description || '').slice(0, 240)];
    }).filter(([name]) => name === 'bash' || name === 'grep' || name === 'read'));
    const messages = request.messages || [];
    const active = activeToolResults(messages);
    const toolResultTexts = active.map(message => messageText(message).slice(0, 4000));
    const user = lastUserText(messages);
    const allText = JSON.stringify(messages);
    const duplicateTools = tools.length - new Set(tools).size;
    let kind = 'unknown';
    if (tools.length === 0) kind = 'summary';
    else if (tools.includes('Agent')) kind = 'main';
    else if (tools.length === 1 && tools[0] === 'read') kind = 'reader';
    else if (tools.every(name => ['read', 'bash', 'grep'].includes(name))) kind = 'worker';
    const id = `req-${++requestCounter}`;
    const record = {
      index: requestCounter,
      id,
      kind,
      tools,
      duplicateTools,
      userExcerpt: user.slice(0, 160),
      activeToolResults: active.length,
      toolResultTexts,
      toolParameters,
      toolDescriptions,
      mentionsReaderFixture: allText.includes('READER_COMPACT_FIXTURE'),
      mentionsMainWarmup: allText.includes('MEMORY_MAIN_ONE'),
    };
    requests.push(record);

    let response;
    if (kind === 'summary') {
      response = textReply('offline compaction summary: runtime-core fixture');
    } else if (kind === 'main') {
      if (user.includes('SPAWN_READER_FIXTURE')) {
        response = active.length === 0
          ? toolCall('Agent', {
              prompt: readerPrompt,
              description: 'reader compaction fixture',
              subagent_type: RUNTIME_CORE_READER_ROLE,
              run_in_background: false,
            }, `${id}-agent-reader`)
          : textReply('main reader completed');
      } else if (user.includes('SPAWN_WORKER_FIXTURE')) {
        response = active.length === 0
          ? toolCall('Agent', {
              prompt: workerPrompt,
              description: 'worker tools fixture',
              subagent_type: RUNTIME_CORE_WORKER_ROLE,
              run_in_background: false,
            }, `${id}-agent-worker`)
          : textReply('main worker completed');
      } else if (user.includes('MEMORY_MAIN_ONE')) {
        response = textReply('main warmup complete');
      } else {
        response = textReply('main fixture complete');
      }
    } else if (kind === 'reader') {
      response = active.length === 0
        ? toolCall('read', { path: 'local-read.txt' }, `${id}-read`)
        : textReply('reader worker compacted result');
    } else if (kind === 'worker') {
      if (active.length === 0) {
        response = toolCall('bash', { command: 'node helpers/runtime-core-wait.mjs 8000', timeout: 1 }, `${id}-bash`);
      } else if (active.length === 1) {
        response = toolCall('grep', { pattern: RUNTIME_CORE_NEEDLE, path: 'search-fixture' }, `${id}-grep-in`);
      } else if (active.length === 2) {
        response = toolCall('grep', { pattern: RUNTIME_CORE_NEEDLE, path: '../outside' }, `${id}-grep-out`);
      } else {
        response = textReply('worker fixture complete');
      }
    } else {
      response = textReply('unexpected fixture request handled');
    }
    sse(res, id, response);
  } catch (error) {
    serverFailure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const fsState = createIsolatedEnv(root, {
  port,
  extra: {
    PI_FORGE_DESKTOP_ENABLED: '0',
    OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe'),
    RUNTIME_CORE_E2E_LOG: hookLog,
    RUNTIME_CORE_SDK_LOG: sdkLog,
  },
});
const env = {
  ...fsState.env,
  NODE_OPTIONS: `${fsState.env.NODE_OPTIONS} --require="${observer.replaceAll('\\', '/')}"`,
};
const agent = fsState.agent;
writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({
  defaultProjectTrust: 'always',
  compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
}));
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({
  providers: {
    'offline-script': {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: 'openai-completions',
      apiKey: 'fixture-only',
      models: [
        {
          id: 'script', name: 'Script', reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100000, maxTokens: 512,
        },
        {
          id: 'compact', name: 'Compact', reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 2048, maxTokens: 512,
        },
      ],
    },
  },
}));
writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({
  subagentModel: 'offline-script/script',
  maxConcurrent: 4,
}));
writeRuntimeCoreRoles(agent);

const versions = checkVersions(pi, env, path.join(root, 'coverage'));
const summary = {
  scenario: baseline ? 'runtime-core-e2e-baseline' : 'runtime-core-e2e-strict',
  mode: baseline ? 'baseline-observe-hooks' : 'strict',
  extension,
  versions,
  passed: false,
  scenarios: scenarioTiming,
  requestCounts: {},
  toolDeclarations: {},
  toolBoundaries: {},
  compaction: {},
  hooks: { enforced: !baseline, observed: {}, events: [] },
  sessionManagers: {},
  workerRegistration: {},
  sdk: {},
  network: {},
  realInference: 0,
};

function readRuntimeEvents(file) {
  if (!existsSync(file)) return [];
  const events = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { events.push({ malformed: line }); }
  }
  return events;
}

function listFilesRecursive(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFilesRecursive(full));
    else files.push(full);
  }
  return files;
}

async function prompt(proc, id, message, { timeout = 120000 } = {}) {
  const start = proc.records.length;
  proc.send({ id, type: 'prompt', message });
  const response = await proc.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `response ${id}`, { timeout });
  assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  await proc.waitRecordFrom(start, event => event.type === 'agent_settled', `agent_settled ${id}`, { timeout });
  return { start, events: proc.records.slice(start), response };
}

let proc;
let initialExtensionCommands = [];
try {
  proc = spawnPiRpc({
    pi,
    args: [
      '--mode', 'rpc', '--session-id', 'runtime-core-main', '--offline', '--approve',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
      '--tools', 'read,bash,grep,Agent,get_subagent_result,steer_subagent,send_subagent_message',
      '--provider', 'offline-script', '--model', 'script',
      '--extension', extension,
    ],
    cwd: work,
    env,
    label: 'runtime-core-main',
    onEvent(event) {
      if (event.type !== 'extension_ui_request') return;
      if (!['confirm', 'select', 'input', 'editor'].includes(event.method)) return;
      if (!proc) return;
      try { proc.respond(event, event.method === 'confirm' ? { confirmed: false } : { cancelled: true }); } catch { /* best effort */ }
    },
  });

  // Command registration must stay unique (no duplicate background master
  // registration). Tool declarations are asserted from provider requests.
  const commandsStart = proc.records.length;
  proc.send({ id: 'commands', type: 'get_commands' });
  const commands = await proc.waitRecordFrom(commandsStart, event => event.type === 'response' && event.id === 'commands', 'commands response');
  assert.equal(commands.success, true, JSON.stringify(commands));
  const extensionCommands = commands.data.commands
    .filter(command => command.source === 'extension')
    .map(command => command.name);
  assert.equal(new Set(extensionCommands).size, extensionCommands.length, `duplicate extension commands: ${JSON.stringify(extensionCommands)}`);
  summary.scenarios.extensionCommands = extensionCommands;
  initialExtensionCommands = extensionCommands;

  // 1) Main session real manual compaction (one real session_before_compact).
  await prompt(proc, 'memory-main', 'MEMORY_MAIN_ONE runtime core warmup');
  const compactStart = proc.records.length;
  proc.send({ id: 'compact-main', type: 'compact' });
  const compactResponse = await proc.waitRecordFrom(compactStart, event => event.type === 'response' && event.id === 'compact-main', 'response compact-main', { timeout: 120000 });
  assert.equal(compactResponse.success, true, `compact-main: ${JSON.stringify(compactResponse)}`);
  const compactEnd = await proc.waitRecordFrom(compactStart, event => event.type === 'compaction_end' && event.reason === 'manual', 'main compaction_end', { timeout: 30000 });
  assert.notEqual(compactEnd.aborted, true, `main compaction aborted: ${JSON.stringify(compactEnd)}`);
  summary.compaction.main = {
    responseSuccess: compactResponse.success,
    eventTypes: proc.records.slice(compactStart).filter(event => event.type === 'compaction_start' || event.type === 'compaction_end').map(event => ({ type: event.type, reason: event.reason, aborted: event.aborted, willRetry: event.willRetry })),
    summaryPreview: typeof compactResponse.data?.summary === 'string' ? compactResponse.data.summary.slice(0, 160) : undefined,
  };

  // 2) Real foreground reader worker with extensions:false; huge prompt on a
  //    small-window role forces real automatic compaction, exercising read-only
  //    boundary and the worker session_before_compact hook.
  const readerStart = Date.now();
  const readerPromptResult = await prompt(proc, 'spawn-reader', 'SPAWN_READER_FIXTURE run read-only compaction task');
  summary.scenarios.readerSpawnMs = Date.now() - readerStart;
  const readerToolEnds = readerPromptResult.events.filter(event => event.type === 'tool_execution_end' && event.toolName === 'Agent');
  assert(readerToolEnds.length >= 1, `reader Agent tool did not complete: ${JSON.stringify(readerPromptResult.events.slice(-8))}`);

  // 3) Real foreground normal worker with extensions:false: Bash timeout,
  //    authorized in-workspace grep, denied external grep, exact declarations.
  const workerStart = Date.now();
  const workerPromptResult = await prompt(proc, 'spawn-worker', 'SPAWN_WORKER_FIXTURE run bounded tool task');
  summary.scenarios.workerSpawnMs = Date.now() - workerStart;
  const workerToolEnds = workerPromptResult.events.filter(event => event.type === 'tool_execution_end' && event.toolName === 'Agent');
  assert(workerToolEnds.length >= 1, `worker Agent tool did not complete: ${JSON.stringify(workerPromptResult.events.slice(-8))}`);

  // Master command registration must not be repeated or mutated by worker
  // sessions: re-query the main session after both workers finished.
  const commandsAfterStart = proc.records.length;
  proc.send({ id: 'commands-after', type: 'get_commands' });
  const commandsAfter = await proc.waitRecordFrom(commandsAfterStart, event => event.type === 'response' && event.id === 'commands-after', 'commands-after response');
  assert.equal(commandsAfter.success, true, JSON.stringify(commandsAfter));
  const extensionCommandsAfter = commandsAfter.data.commands
    .filter(command => command.source === 'extension')
    .map(command => command.name);
  assert.equal(new Set(extensionCommandsAfter).size, extensionCommandsAfter.length, `duplicate extension commands after workers: ${JSON.stringify(extensionCommandsAfter)}`);
  assert.deepEqual([...extensionCommandsAfter].sort(), [...initialExtensionCommands].sort(), `worker sessions changed master extension commands: ${JSON.stringify({ initial: initialExtensionCommands, after: extensionCommandsAfter })}`);
  summary.scenarios.extensionCommandsAfterWorkers = extensionCommandsAfter;

  assert.equal(proc.extensionErrors().length, 0, `extension errors: ${JSON.stringify(proc.extensionErrors())}`);
  assert(!serverFailure, `scripted provider failure: ${serverFailure?.stack || serverFailure}`);
  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `Pi exit ${exitCode}: ${proc.stderr().slice(-2000)}`);
  summary.scenarios.exitCode = exitCode;

  const runtimeEvents = readRuntimeEvents(hookLog);
  summary.hooks.events = runtimeEvents;
  const hookEvents = runtimeEvents.filter(event => event?.hook === 'session_before_compact');
  const mainHooks = hookEvents.filter(event => event?.surface === 'main');
  const workerHooks = hookEvents.filter(event => event?.surface === 'worker');
  summary.hooks.observed = { main: mainHooks.length, worker: workerHooks.length, total: hookEvents.length };

  const mainRequests = requests.filter(request => request.kind === 'main');
  const readerRequests = requests.filter(request => request.kind === 'reader');
  const workerRequests = requests.filter(request => request.kind === 'worker');
  const summaryRequests = requests.filter(request => request.kind === 'summary');
  const unknownRequests = requests.filter(request => request.kind === 'unknown');
  summary.requestCounts = {
    total: requests.length,
    main: mainRequests.length,
    reader: readerRequests.length,
    worker: workerRequests.length,
    summary: summaryRequests.length,
    unknown: unknownRequests.length,
  };
  assert.equal(unknownRequests.length, 0, `unexpected provider requests: ${JSON.stringify(unknownRequests)}`);
  assert.equal(requests.reduce((count, request) => count + request.duplicateTools, 0), 0, `duplicate tool declarations in provider requests: ${JSON.stringify(requests.filter(request => request.duplicateTools > 0))}`);

  // Real compaction actually happened on both surfaces: manual main summary and
  // automatic reader compaction summary (identified by its fixture text).
  assert.equal(mainRequests.length, 5, `main request count: ${JSON.stringify(summary.requestCounts)}`);
  assert.equal(readerRequests.length, 2, `reader request count: ${JSON.stringify(summary.requestCounts)}`);
  assert.equal(workerRequests.length, 4, `worker request count: ${JSON.stringify(summary.requestCounts)}`);
  assert(summaryRequests.some(request => request.mentionsMainWarmup), `missing main compaction summary request: ${JSON.stringify(summaryRequests.map(r => r.userExcerpt))}`);
  assert(summaryRequests.some(request => request.mentionsReaderFixture), `reader auto-compaction summary request missing: ${JSON.stringify(summaryRequests.map(r => r.userExcerpt))}`);

  // Tool declaration counts: every request declares each allowed tool once and
  // only the role's permitted surface.
  const mainExpected = ['Agent', 'bash', 'get_subagent_result', 'grep', 'read', 'send_subagent_message', 'steer_subagent'];
  const readerExpected = ['read'];
  const workerExpected = ['bash', 'grep', 'read'];
  summary.toolDeclarations = {
    main: {
      expected: mainExpected,
      perRequest: mainRequests.map(request => request.tools),
      countsPerRequest: mainRequests.map(request => Object.fromEntries(request.tools.map(name => [name, 1]))),
    },
    reader: {
      expected: readerExpected,
      perRequest: readerRequests.map(request => request.tools),
    },
    worker: {
      expected: workerExpected,
      perRequest: workerRequests.map(request => request.tools),
    },
    summaryRequests: summaryRequests.map(request => request.tools),
  };
  for (const request of mainRequests) {
    assert.deepEqual([...request.tools].sort(), mainExpected, `main declarations drifted: ${JSON.stringify(request.tools)}`);
  }
  for (const request of readerRequests) {
    assert.deepEqual([...request.tools].sort(), readerExpected, `read-only reader declarations drifted: ${JSON.stringify(request.tools)}`);
  }
  for (const request of workerRequests) {
    assert.deepEqual([...request.tools].sort(), workerExpected, `worker declarations drifted: ${JSON.stringify(request.tools)}`);
    for (const forbidden of ['Agent', 'get_subagent_result', 'steer_subagent', 'send_subagent_message', 'respond_to_coordinator', 'computer', 'computer_status']) {
      assert(!request.tools.includes(forbidden), `worker gained forbidden tool ${forbidden}: ${JSON.stringify(request.tools)}`);
    }
  }
  for (const request of summaryRequests) {
    assert.equal(request.tools.length, 0, `compaction summary request unexpectedly declared tools: ${JSON.stringify(request.tools)}`);
  }

  // Bash boundary: both main and worker see the bounded schema; worker timeout
  // actually fired near 1s without the 8s WAIT_DONE.
  const mainFirst = mainRequests[0];
  const workerFirst = workerRequests[0];
  const bashSchemaMain = (mainFirst?.toolParameters?.bash ?? []).slice().sort();
  const bashSchemaWorker = (workerFirst?.toolParameters?.bash ?? []).slice().sort();
  assert.deepEqual(bashSchemaMain, ['command', 'run_in_background', 'timeout'], `main bash schema not bounded: ${JSON.stringify(bashSchemaMain)}`);
  assert.deepEqual(bashSchemaWorker, ['command', 'run_in_background', 'timeout'], `worker bash schema not bounded: ${JSON.stringify(bashSchemaWorker)}`);
  assert.match(workerFirst.toolDescriptions.bash, /finite budget|timeout|budget/i, `worker bash description not bounded: ${workerFirst.toolDescriptions.bash}`);
  const timeoutResultText = workerRequests[1].toolResultTexts[0] ?? '';
  assert.match(timeoutResultText, /timeout|timed out|超时/i, `worker bash timeout not surfaced: ${timeoutResultText.slice(0, 500)}`);
  assert(!timeoutResultText.includes('WAIT_DONE'), `worker bash did not stop before helper finished: ${timeoutResultText.slice(0, 500)}`);
  assert(summary.scenarios.workerSpawnMs < 7000, `worker spawn took ${summary.scenarios.workerSpawnMs}ms; bash timeout likely not enforced`);

  // Authorized search: in-workspace grep succeeds; external target is denied
  // without approval; read-only reader actually read its in-workspace file.
  const grepInsideText = workerRequests[2].toolResultTexts[1] ?? '';
  const grepOutsideText = workerRequests[3].toolResultTexts[2] ?? '';
  assert(grepInsideText.includes(RUNTIME_CORE_NEEDLE), `in-workspace grep did not return needle: ${grepInsideText.slice(0, 500)}`);
  assert(/alpha\.txt|search-fixture/i.test(grepInsideText), `in-workspace grep did not identify hit file: ${grepInsideText.slice(0, 500)}`);
  assert.match(grepOutsideText, /External search denied/i, `external grep was not denied: ${grepOutsideText.slice(0, 500)}`);
  assert(!grepOutsideText.includes(RUNTIME_CORE_OUTSIDE_CONTENT), `external grep leaked outside file content: ${grepOutsideText.slice(0, 500)}`);
  const readerReadText = readerRequests[1].toolResultTexts[0] ?? '';
  assert(readerReadText.includes(RUNTIME_CORE_READ_CONTENT), `reader read tool did not return local content: ${readerReadText.slice(0, 500)}`);
  summary.toolBoundaries = {
    bashSchemaMain,
    bashSchemaWorker,
    bashDescription: workerFirst.toolDescriptions.bash,
    timeoutResultPreview: timeoutResultText.slice(0, 400),
    grepInsidePreview: grepInsideText.slice(0, 400),
    grepOutsidePreview: grepOutsideText.slice(0, 400),
    readerReadPreview: readerReadText.slice(0, 400),
  };

  // Hook count: baseline records the observed facts; strict acceptance requires
  // exactly one real session_before_compact hook on main and one on worker.
  if (baseline) {
    summary.compaction.hooksBaseline = {
      observed: summary.hooks.observed,
      expectation: 'New shared-core hook requirement is observe-only against 0.5.0 baseline.',
    };
  } else {
    assert.equal(mainHooks.length, 1, `main session_before_compact hook count: ${mainHooks.length}; events=${JSON.stringify(runtimeEvents)}`);
    assert.equal(workerHooks.length, 1, `worker session_before_compact hook count: ${workerHooks.length}; events=${JSON.stringify(runtimeEvents)}`);
    assert.equal(hookEvents.length, 2, `unexpected extra session_before_compact hooks: ${hookEvents.length}; events=${JSON.stringify(runtimeEvents)}`);
  }

  // No non-loopback network; scripted provider usage is all zero.
  const network = assertLoopbackOnly(fsState.networkLog, port);
  summary.network = { loopbackRows: network.length };
  for (const event of proc.records) {
    if (event.type !== 'message_end' || event.message?.role !== 'assistant') continue;
    const usage = event.message.usage;
    if (!usage) continue;
    assert.equal(usage.totalTokens ?? 0, 0, `scripted response reported real tokens: ${JSON.stringify(usage)}`);
    assert.equal(usage.input ?? 0, 0, `scripted response reported real input tokens: ${JSON.stringify(usage)}`);
    assert.equal(usage.output ?? 0, 0, `scripted response reported real output tokens: ${JSON.stringify(usage)}`);
  }
  summary.realInference = 0;

  // ---- SDK-side sessionManager + Worker registration acceptance ----------
  // Observed from the test preload's createAgentSession wrapper (no product
  // changes): actual worker SessionManager persistence facts/files and actual
  // extension registrations returned by the worker resource loader.
  const sdkRecords = readRuntimeEvents(sdkLog);
  const sdkSessionRecords = sdkRecords.filter(record => record?.phase === 'session_created');
  const sdkErrors = sdkRecords.filter(record => record?.phase === 'session_error' || record?.phase === 'hook_error');
  summary.sdk = {
    recordCount: sdkRecords.length,
    sessionCount: sdkSessionRecords.length,
    errors: sdkErrors,
    sessions: sdkSessionRecords,
  };
  assert.equal(sdkErrors.length, 0, `SDK observer recorded errors: ${JSON.stringify(sdkErrors)}`);
  assert.equal(sdkSessionRecords.length, 2, `expected exactly two Worker sessions via SDK createAgentSession: ${JSON.stringify(sdkSessionRecords.map(record => ({ tools: record.tools, persisted: record.sessionManager?.persisted, sessionFile: record.sessionManager?.sessionFile })))}`);
  const readerSessions = sdkSessionRecords.filter(record => {
    const tools = [...(record.tools || [])].sort();
    return tools.length === 1 && tools[0] === 'read';
  });
  const normalSessions = sdkSessionRecords.filter(record => {
    const tools = new Set(record.tools || []);
    return tools.has('read') && tools.has('bash') && tools.has('grep');
  });
  assert.equal(readerSessions.length, 1, `read-only reader Worker session not observed exactly once: ${JSON.stringify(sdkSessionRecords.map(record => ({ tools: record.tools, factoryNames: record.extensionFactories })))}`);
  assert.equal(normalSessions.length, 1, `normal Worker session not observed exactly once: ${JSON.stringify(sdkSessionRecords.map(record => ({ tools: record.tools, factoryNames: record.extensionFactories })))}`);

  const readerSession = readerSessions[0];
  const normalSession = normalSessions[0];
  assert.equal(readerSession.sessionManager?.present, true, `reader sessionManager missing: ${JSON.stringify(readerSession)}`);
  assert.equal(readerSession.sessionManager?.persisted, false, `read-only reader must use inMemory sessionManager: ${JSON.stringify(readerSession.sessionManager)}`);
  assert.equal(readerSession.resultSessionManager?.persisted, false, `read-only reader sessionManager changed after creation: ${JSON.stringify(readerSession.resultSessionManager)}`);
  assert(!readerSession.sessionManager?.sessionFile, `read-only reader must not allocate a session file: ${JSON.stringify(readerSession.sessionManager)}`);
  assert(!readerSession.resultSessionManager?.sessionFile, `read-only reader must not persist a session file: ${JSON.stringify(readerSession.resultSessionManager)}`);
  assert.equal(readerSession.resultExtensions?.available, true, `reader extensionsResult unavailable: ${JSON.stringify(readerSession)}`);
  assert.equal(readerSession.resultExtensions?.errors?.length ?? 0, 0, `reader extension errors: ${JSON.stringify(readerSession.resultExtensions?.errors)}`);
  assert(readerSession.resultSessionManager?.sessionId, `reader sessionManager id unavailable: ${JSON.stringify(readerSession.resultSessionManager)}`);

  assert.equal(normalSession.sessionManager?.present, true, `normal worker sessionManager missing: ${JSON.stringify(normalSession)}`);
  assert.equal(normalSession.sessionManager?.persisted, true, `normal worker must use persistent sessionManager: ${JSON.stringify(normalSession.sessionManager)}`);
  assert.equal(normalSession.resultSessionManager?.persisted, true, `normal worker sessionManager changed after creation: ${JSON.stringify(normalSession.resultSessionManager)}`);
  const normalSessionFile = normalSession.resultSessionManager?.sessionFile || normalSession.sessionManager?.sessionFile;
  assert.equal(typeof normalSessionFile, 'string', `normal worker did not allocate an actual sessionManager file: ${JSON.stringify(normalSession.resultSessionManager || normalSession.sessionManager)}`);
  assert.equal(path.basename(normalSessionFile).endsWith('.jsonl'), true, `normal worker sessionManager file is not JSONL: ${normalSessionFile}`);
  const normalSessionId = normalSession.resultSessionManager?.sessionId || normalSession.sessionManager?.sessionId;
  assert(normalSessionId && path.basename(normalSessionFile).includes(normalSessionId), `normal worker session file does not match its sessionManager id: ${normalSessionFile} / ${normalSessionId}`);
  const forgeSessionsDir = path.join(fsState.env.PI_FORGE_DATA_DIR, 'sessions');
  const resolvedNormalFile = path.resolve(normalSessionFile);
  const resolvedForgeDir = path.resolve(forgeSessionsDir) + path.sep;
  assert(resolvedNormalFile.toLowerCase().startsWith(resolvedForgeDir.toLowerCase()), `normal worker sessionManager file is outside forge sessions dir: ${normalSessionFile}`);
  assert.equal(existsSync(normalSessionFile), true, `normal worker sessionManager file was not written: ${normalSessionFile}`);
  const forgeSessionFiles = listFilesRecursive(forgeSessionsDir).filter(file => file.endsWith('.jsonl'));
  assert.equal(forgeSessionFiles.length, 1, `expected only one persisted Worker sessionManager file, got: ${JSON.stringify(forgeSessionFiles)}`);
  const normalSessionRaw = readFileSync(normalSessionFile, 'utf8');
  assert(!normalSessionRaw.includes('READER_COMPACT_FIXTURE') && !normalSessionRaw.includes(RUNTIME_CORE_READ_CONTENT), `read-only inMemory reader content leaked into a persisted session file: ${normalSessionFile}`);
  const normalSessionEntries = normalSessionRaw.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  const normalHeader = normalSessionEntries.find(entry => entry?.type === 'session');
  assert(normalHeader, `normal worker sessionManager file has no session header: ${normalSessionFile}`);
  assert.equal(normalHeader.id, normalSessionId, `normal worker session header id mismatch: ${JSON.stringify({ header: normalHeader.id, sessionManager: normalSessionId })}`);
  assert.equal(path.resolve(normalHeader.cwd).toLowerCase(), path.resolve(work).toLowerCase(), `normal worker session header cwd mismatch: ${JSON.stringify({ header: normalHeader.cwd, work })}`);
  assert(JSON.stringify(normalSessionEntries).includes('WORKER_TOOLS_FIXTURE'), `normal worker sessionManager file lacks its worker prompt: ${normalSessionFile}`);
  summary.sessionManagers = {
    forgeSessionsDir,
    persistedWorkerFiles: forgeSessionFiles.map(file => path.relative(forgeSessionsDir, file)),
    reader: {
      sessionId: readerSession.resultSessionManager?.sessionId,
      persisted: readerSession.sessionManager?.persisted,
      sessionFile: readerSession.sessionManager?.sessionFile ?? null,
      tools: readerSession.tools,
    },
    normal: {
      sessionId: normalSessionId,
      persisted: normalSession.sessionManager?.persisted,
      sessionFile: normalSessionFile,
      tools: normalSession.tools,
      header: { id: normalHeader.id, cwd: normalHeader.cwd },
      entryTypes: normalSessionEntries.map(entry => entry?.type),
    },
  };

  // Worker must not reload the main/master extension or duplicate-register
  // master commands, tools, renderers, shortcuts, flags or background owners.
  const masterCommands = new Set(initialExtensionCommands);
  const masterTools = new Set(mainExpected);
  const resolvedMainExtension = path.resolve(extension);
  const workerRegistrationSessions = [];
  for (const record of sdkSessionRecords) {
    const resultExtensions = record.resultExtensions;
    assert.equal(resultExtensions?.available, true, `Worker extensionsResult unavailable: ${JSON.stringify(record)}`);
    assert.equal(resultExtensions.errors.length, 0, `Worker extension load errors: ${JSON.stringify(resultExtensions.errors)}`);
    const summaryExtensions = [];
    for (const ext of resultExtensions.extensions) {
      const extPath = ext.path || '';
      const resolvedExtPath = extPath.startsWith('<inline:') ? null : path.resolve(extPath);
      assert.notEqual(resolvedExtPath ? resolvedExtPath.toLowerCase() : null, resolvedMainExtension.toLowerCase(), `Worker reloaded the main/master extension: ${extPath}`);
      const duplicateMasterCommands = ext.commands.filter(name => masterCommands.has(name));
      assert.equal(duplicateMasterCommands.length, 0, `Worker registered master commands: ${JSON.stringify(duplicateMasterCommands)} via ${extPath}`);
      const duplicateMasterTools = ext.tools.filter(name => masterTools.has(name));
      assert.equal(duplicateMasterTools.length, 0, `Worker registered master tools: ${JSON.stringify(duplicateMasterTools)} via ${extPath}`);
      assert.equal(ext.commands.length, 0, `Worker extension registered commands: ${JSON.stringify(ext.commands)} via ${extPath}`);
      assert.equal(ext.messageRenderers.length, 0, `Worker extension registered master UI renderers: ${JSON.stringify(ext.messageRenderers)} via ${extPath}`);
      assert.equal(ext.entryRenderers.length, 0, `Worker extension registered master entry renderers: ${JSON.stringify(ext.entryRenderers)} via ${extPath}`);
      assert.equal(ext.shortcuts.length, 0, `Worker extension registered shortcuts: ${JSON.stringify(ext.shortcuts)} via ${extPath}`);
      assert.equal(ext.flags.length, 0, `Worker extension registered flags: ${JSON.stringify(ext.flags)} via ${extPath}`);
      summaryExtensions.push({
        path: ext.path,
        commands: ext.commands,
        tools: ext.tools,
        messageRenderers: ext.messageRenderers,
        entryRenderers: ext.entryRenderers,
        shortcuts: ext.shortcuts,
        flags: ext.flags,
        handlers: ext.handlers,
      });
    }
    const registeredTools = resultExtensions.extensions.flatMap(ext => ext.tools);
    const registeredCommands = resultExtensions.extensions.flatMap(ext => ext.commands);
    assert.equal(new Set(registeredTools).size, registeredTools.length, `Worker registered duplicate tools across extensions: ${JSON.stringify(registeredTools)}`);
    assert.equal(new Set(registeredCommands).size, registeredCommands.length, `Worker registered duplicate commands across extensions: ${JSON.stringify(registeredCommands)}`);
    workerRegistrationSessions.push({
      tools: record.tools,
      factoryNames: record.extensionFactories,
      extensions: summaryExtensions,
      duplicateTools: registeredTools.length - new Set(registeredTools).size,
      duplicateCommands: registeredCommands.length - new Set(registeredCommands).size,
    });
  }
  summary.workerRegistration = {
    masterCommands: [...masterCommands],
    masterExtensions: [path.basename(extension)],
    sessions: workerRegistrationSessions,
  };

  summary.passed = true;
} catch (error) {
  failure = error;
  summary.error = error instanceof Error ? error.stack || error.message : String(error);
  if (serverFailure) summary.serverError = String(serverFailure?.stack || serverFailure);
  if (proc) summary.extensionErrors = proc.extensionErrors();
} finally {
  if (proc && !proc.isClosed()) {
    try { await proc.stop(); } catch { /* already stopping */ }
    if (!proc.isClosed()) { try { await proc.kill(); } catch { /* best effort */ } }
  }
  if (summary.hooks.events.length === 0 && existsSync(hookLog)) {
    summary.hooks.events = readRuntimeEvents(hookLog);
    if (summary.hooks.observed && Object.keys(summary.hooks.observed).length === 0) {
      const hookEvents = summary.hooks.events.filter(event => event?.hook === 'session_before_compact');
      summary.hooks.observed = {
        main: hookEvents.filter(event => event?.surface === 'main').length,
        worker: hookEvents.filter(event => event?.surface === 'worker').length,
        total: hookEvents.length,
      };
    }
  }
  try { server.closeAllConnections(); } catch { /* ignore */ }
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true });
  if (outArg) {
    const outPath = path.resolve(outArg);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify(summary));
  if (!summary.passed) process.exitCode = 1;
}
