import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc, until } from './rpc-harness.mjs';
import {
  SEARCH_NEEDLE, SHELL_PROGRESS_WIDGET_KEY,
  writeWorkFixture, writeRoleFixtures, readTicks,
} from './bounded-shell-lib.mjs';

// Real Pi 1.10.0 RPC acceptance driver for the MAIN-SESSION leg of
// bound-shell-and-accelerate-search (tasks 2.2, 4.1, 6.2; part of 6.5).
//
// Contract encoded here (specs/pi-execution ADDED requirements):
//  - AI Bash time limits: short commands complete unaffected; explicit shorter
//    timeout is preserved; slow commands continue in the background
//    with a task receipt at the foreground deadline; user abort via RPC lands within 2s and the
//    final state settles exactly once.
//  - until the bounded-shell implementation lands, several assertions run in
//    "observe" mode: they record measured facts without failing the run, so the
//    same driver flips to enforce once tasks 2.x/4.x/6.x are implemented.
//    OBSERVE markers in the output make the current (unbounded) behavior
//    explicit instead of silently passing.
//  - tool declarations: every provider request's tool list is captured for
//    main and child sessions; grep/find descriptions must not recommend
//    unavailable tools.
//  - RPC progress: pi-forge-shell-progress widget frames (<=5 lines, no
//    control bytes, per-second cadence, withdrawn at terminal state) must not
//    interfere with the existing pi-forge-workers widget.
//  - manual `bash` RPC command and user `!` shell remain independent of AI
//    bash time limits.
//
// Zero real model traffic: loopback-only scripted provider; network guard
// preload blocks non-loopback sockets; isolated HOME/agent dir per run.

const pi = defaultPi;
// PI_FORGE_DIST lets an operator point the leg at a candidate bundle
// (e.g. archive/2026-12-21-shell/candidate4/dist/index.js) without editing.
const extension = path.resolve(offlineDir, process.env.PI_FORGE_DIST || '../../dist/index.js');
const root = mkdtempSync(path.join(offlineDir, '.bounded-shell-rpc-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
const { helpers, searchDir } = writeWorkFixture(work);
const evidenceDir = path.join(root, 'evidence');
mkdirSync(evidenceDir, { recursive: true });

const OBSERVE = []; // measured facts about not-yet-implemented behavior
function observe(key, detail) {
  OBSERVE.push({ key, detail });
  console.error(`[observe] ${key}: ${detail}`);
}

const childRequests = [];
const parentRequests = [];
let failure;
let requestCounter = 0;
const pendingLeaves = new Map(); // marker -> res, for silence/abort scenarios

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
  return (messages || []).slice(lastUser + 1).filter(message => message.role === 'tool');
}
function lastUserText(messages) {
  const users = (messages || []).filter(message => message.role === 'user');
  return messageText(users.at(-1));
}

const SILENT_WINDOW_MS = 30000; // leaf hard stop; tool timer (3s) must fire long before
const HELLO = 'node helpers/hello.mjs';
const ARGS = 'node helpers/args.mjs payload';
const BIGOUT = 'node helpers/big-output.mjs';
const SILENT = `node helpers/leaf-writer.mjs ${JSON.stringify(path.join(evidenceDir, 'silence.log')).replaceAll('\\', '\\\\')} silence ${SILENT_WINDOW_MS}`;
const LONGRUN = `node helpers/leaf-writer.mjs ${JSON.stringify(path.join(evidenceDir, 'abort.log')).replaceAll('\\', '\\\\')} abort ${SILENT_WINDOW_MS}`;
const GREP_PLAIN = `grep -rInF -- ${JSON.stringify(SEARCH_NEEDLE)} search-fixture`;

// Provider script: turn cursor persisted (Pi re-inits extensions per session).
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(tool => ({ name: tool.function?.name, description: tool.function?.description ?? '' })).filter(t => t.name);
    const messages = request.messages || [];
    const user = lastUserText(messages);
    const toolResults = activeToolResults(messages);
    const toolTexts = toolResults.map(messageText);
    const id = `req-${++requestCounter}`;
    const isParent = tools.some(t => t.name === 'Agent') || /MAIN_SCENARIO/.test(user);

    // Child sessions (Worker leg of the sibling driver) just finish instantly.
    if (!isParent) {
      childRequests.push({ id, tools: tools.map(t => t.name), descriptions: Object.fromEntries(tools.map(t => [t.name, t.description])) });
      sse(res, id, textReply('child fixture complete'));
      return;
    }

    parentRequests.push({ id, scenario: /MAIN_SCENARIO (\w+)/.exec(user)?.[1] ?? 'idle', tools: tools.map(t => t.name), descriptions: Object.fromEntries(tools.map(t => [t.name, t.description])), toolTexts });
    const scenario = /MAIN_SCENARIO (\w+)/.exec(user)?.[1] ?? '';
    const done = textReply('main fixture complete');
    let reply = done;
    const n = toolResults.length;
    if (scenario === 'HELLO') reply = n === 0 ? toolCall('bash', { command: HELLO }, `${id}-b0`) : done;
    else if (scenario === 'ARGS') reply = n === 0 ? toolCall('bash', { command: ARGS }, `${id}-b0`) : done;
    else if (scenario === 'BIGOUT') reply = n === 0 ? toolCall('bash', { command: BIGOUT }, `${id}-b0`) : done;
    else if (scenario === 'GREP_PLAIN') reply = n === 0 ? toolCall('bash', { command: GREP_PLAIN }, `${id}-b0`) : done;
    else if (scenario === 'SHORT_TIMEOUT') reply = n === 0 ? toolCall('bash', { command: `node helpers/manual.mjs`, timeout: 1 }, `${id}-b0`) : done;
    else if (scenario === 'BAD_TIMEOUT') reply = n === 0 ? toolCall('bash', { command: HELLO, timeout: 120000 }, `${id}-b0`) : done;
    else if (scenario === 'SILENT') reply = n === 0 ? toolCall('bash', { command: SILENT, timeout: 3 }, `${id}-b0`) : done;
    else if (scenario === 'ABORT') reply = n === 0 ? toolCall('bash', { command: LONGRUN }, `${id}-b0`) : done;
    else if (scenario === 'GREP_FAST') reply = n === 0 ? toolCall('bash', { command: `node -e "setTimeout(()=>{console.log('out');process.exit(0)},800)"` }, `${id}-b0`) : done;
    sse(res, id, reply);
  } catch (error) {
    failure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const fsState = createIsolatedEnv(root, { port, extra: { OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe') } });
const env = fsState.env;
const agent = fsState.agent;
writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({
  providers: {
    'offline-script': {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: 'openai-completions',
      apiKey: 'fixture-only',
      models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }],
    },
  },
}));
writeRoleFixtures(agent);
const versions = checkVersions(pi, env, path.join(root, 'coverage'));

const shellFrames = records => records.filter(e => e.type === 'extension_ui_request' && e.method === 'setWidget' && e.widgetKey === SHELL_PROGRESS_WIDGET_KEY);
const workerFrames = records => records.filter(e => e.type === 'extension_ui_request' && e.method === 'setWidget' && e.widgetKey === 'pi-forge-workers');

function validateShellFrame(event, { requireKey = true } = {}) {
  assert.equal(event.type, 'extension_ui_request');
  assert.equal(event.method, 'setWidget');
  if (requireKey) assert.equal(event.widgetKey, SHELL_PROGRESS_WIDGET_KEY);
  const hasLines = Object.prototype.hasOwnProperty.call(event, 'widgetLines') && event.widgetLines !== undefined;
  if (!hasLines) {
    // progress.ts withdraw calls setWidget(key, undefined) WITHOUT options, so
    // the host (rpc-mode.js options?.placement) emits no widgetPlacement on
    // clear frames — legal per host contract. Clear must carry no lines.
    assert(!Object.prototype.hasOwnProperty.call(event, 'widgetLines'), 'clear frame must not carry widgetLines property');
    return { clear: true };
  }
  assert.equal(event.widgetPlacement, 'aboveEditor', `display frame placement: ${JSON.stringify(event.widgetPlacement)}`);
  assert(Array.isArray(event.widgetLines));
  assert(event.widgetLines.length > 0 && event.widgetLines.length <= 5, `shell progress lines ${event.widgetLines.length}`);
  for (const line of event.widgetLines) {
    assert.equal(typeof line, 'string');
    assert(!/[\u001b\u0000-\u001f\u007f-\u009f]/.test(line), `control bytes in shell progress line: ${JSON.stringify(line)}`);
  }
  return { clear: false, lines: event.widgetLines };
}

function latestShellLines(records) {
  let lines;
  for (const event of shellFrames(records)) {
    const frame = validateShellFrame(event);
    lines = frame.clear ? undefined : frame.lines;
  }
  return lines;
}

async function prompt(p, id, message, { timeout = 180000 } = {}) {
  const start = p.records.length;
  p.send({ id, type: 'prompt', message });
  const response = await p.waitRecordFrom(start, e => e.type === 'response' && e.id === id, `response ${id}`, { timeout });
  assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  await p.waitRecordFrom(start, e => e.type === 'agent_settled', `settled ${id}`, { timeout });
  return { start, events: p.records.slice(start), response };
}

function assertHandoff(end, texts) {
  const { status, receipt, taskId, taskStatus } = end.result?.structuredContent ?? {};
  assert.equal(status, 'started');
  assert.equal(taskStatus, 'running');
  assert.equal(taskId, receipt);
  assert(receipt?.startsWith(`bg-${end.toolCallId}-`) && texts.includes(receipt), 'expected matching background receipt');
  return receipt;
}

function scenarioMessage(scenario) {
  return `MAIN_SCENARIO ${scenario} run the scripted fixture task`;
}

function toolResultTexts(events) {
  return events.filter(e => e.type === 'message_end' && e.message?.role === 'toolResult')
    .map(e => messageText(e.message))
    .filter(Boolean);
}

const summary = { scenarios: {}, widget: {}, declarations: {} };
let proc;
const pendingLeafKiller = () => { for (const [tag, res] of pendingLeaves) { try { res.destroy(); } catch { /* best effort */ } } pendingLeaves.clear(); };
try {
  proc = spawnPiRpc({
    pi,
    args: [
      '--mode', 'rpc', '--session-id', 'bounded-shell-main', '--offline', '--approve',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
      // Explicit allowlist: main-session AI bash (with the forge bounded bash
      // replacing the builtin of the same name) plus forge grep/find and todo.
      '--tools', 'read,bash,grep,find,todo',
      '--provider', 'offline-script', '--model', 'script', '--extension', extension,
    ],
    cwd: work,
    env,
    label: 'bounded-shell-main',
    onEvent(event) {
      if (event.type !== 'extension_ui_request') return;
      if (['confirm', 'input', 'editor', 'select'].includes(event.method)) {
        try { proc.respond(event, event.method === 'select' ? { cancelled: true } : { cancelled: true }); } catch { /* best effort */ }
      }
    },
  });

  // Warm-up: command surface sanity before scenario legs.
  const cmdStart = proc.records.length;
  proc.send({ id: 'commands', type: 'get_commands' });
  const commands = await proc.waitRecordFrom(cmdStart, e => e.type === 'response' && e.id === 'commands', 'commands');
  assert.equal(commands.success, true);
  const extensionCommands = commands.data.commands.filter(c => c.source === 'extension').map(c => c.name).sort();
  assert.deepEqual(extensionCommands, ['agent', 'agents', 'crew', 'dynamic', 'forge', 'goal', 'hooks', 'plan', 'swarm', 'todos', 'workflow'], `extension commands drifted: ${JSON.stringify(extensionCommands)}`);

  // ---- 2.2 HELLO: cwd + quotes + exit code, short command unaffected.
  // (This first prompt also feeds the provider request that carries the main
  // session tool declarations for the 4.1 capture below.) ----
  {
    const t0 = Date.now();
    const { events } = await prompt(proc, 'hello', scenarioMessage('HELLO'));
    const dur = Date.now() - t0;
    const results = toolResultTexts(events);
    assert(results.some(text => text.includes('hello-from-fixture')), `hello output visible: ${JSON.stringify(results.map(r => r.slice(0, 120)))}`);
    assert(dur < 30000, `short command took ${dur}ms`);
    summary.scenarios.hello = { ms: dur };
  }

  // ---- 4.1 declarations: capture the main session tool list (from the
  // HELLO provider request). Full descriptions are kept in evidence; content
  // must describe the right search semantics with narrow-scope examples. ----
  {
    const mainTools = parentRequests[0]?.tools;
    const mainDescriptions = parentRequests[0]?.descriptions ?? {};
    assert(Array.isArray(mainTools) && mainTools.length > 0, 'main session tool list captured');
    summary.declarations.main = mainTools;
    for (const name of ['grep', 'find']) {
      if (!mainTools.includes(name)) continue;
      const desc = mainDescriptions[name];
      // Missing description is a hard failure — no truthy-escape.
      assert(typeof desc === 'string' && desc.length > 20, `${name} description missing in main surface`);
      if (name === 'grep') {
        assert(/search file contents/i.test(desc), `grep description must describe content search: ${desc.slice(0, 160)}`);
        assert(/(?:path\s*=|narrow)/i.test(desc), `grep description must give a narrow-scope example: ${desc.slice(0, 160)}`);
      } else {
        assert(/file\s?names?|files by glob/i.test(desc), `find description must describe filename search: ${desc.slice(0, 160)}`);
        assert(/(?:path\s*=|pattern\s*=|narrow)/i.test(desc), `find description must give a narrow-scope example: ${desc.slice(0, 160)}`);
      }
      // Acceleration guidance must not recommend unavailable hosts.
      assert(!/bun\b/i.test(desc), `${name} description recommends unavailable tool: ${desc.slice(0, 120)}`);
    }
    if (mainTools.includes('bash')) {
      const bashDesc = mainDescriptions.bash;
      assert(typeof bashDesc === 'string' && bashDesc.length > 20, 'bash description missing in main surface');
      assert(/execute .* command/i.test(bashDesc), `bash description must describe execution: ${bashDesc.slice(0, 160)}`);
      assert(/budget|timeout|finite/i.test(bashDesc), `bash description must carry bounded-budget guidance: ${bashDesc.slice(0, 160)}`);
    }
    // Full text kept for review (4.1 evidence, not just lengths).
    summary.declarations.mainDescriptions = Object.fromEntries(
      ['bash', 'grep', 'find'].filter(n => mainTools.includes(n)).map(n => [n, mainDescriptions[n] ?? null]),
    );
  }

  // ---- 2.2 ARGS: quoted argument with spaces survives to the process. ----
  {
    const { events } = await prompt(proc, 'args', scenarioMessage('ARGS'));
    const results = toolResultTexts(events);
    const payloadText = results.find(text => text.includes('"argv"'));
    assert(payloadText, `args helper output missing: ${JSON.stringify(results.map(r => r.slice(0, 120)))}`);
    // The tool result may wrap the helper's JSON line; parse the first balanced object.
    const braceStart = payloadText.indexOf('{');
    let parsed = null;
    try {
      parsed = JSON.parse(payloadText.slice(braceStart));
    } catch {
      const lineMatch = /^\s*(\{.*\})/m.exec(payloadText.slice(braceStart));
      for (const candidate of (lineMatch ? [lineMatch[1]] : []).concat((payloadText.slice(braceStart).match(/\{[^]*\}/) ? [payloadText.slice(braceStart).match(/\{[^]*\}/)[0]] : []))) {
        try { parsed = JSON.parse(candidate); break; } catch { /* try next */ }
      }
    }
    assert(parsed && parsed.argv, `args helper JSON unparseable: ${payloadText.slice(0, 300)}`);
    // helper prints {argv: [node, args.mjs, payload]}; argv[1..] must carry the payload.
    assert.deepEqual(parsed.argv.filter(arg => arg === 'payload'), ['payload'], `argv preserved: ${JSON.stringify(parsed.argv)}`);
    assert.equal(path.resolve(parsed.cwd), path.resolve(work), `bash cwd drift: ${parsed.cwd}`);
    summary.scenarios.args = { cwd: parsed.cwd, provider: parsed.provider, argv: parsed.argv };
  }

  // ---- 2.2 BIGOUT: truncation notice visible on oversized output. Check
  // Pi's actual "Full output:" marker, details.truncation and
  // structuredContent.fullOutputPath. ----
  {
    const { events } = await prompt(proc, 'bigout', scenarioMessage('BIGOUT'));
    const results = toolResultTexts(events);
    // Native Pi truncates from the head; the kept window may start mid-stream.
    const big = results.find(text => text.includes('BIG_LINE_0000'))
      ?? results.find(text => /BIG_LINE_\d{4}/.test(text));
    assert(big, `big output missing: ${JSON.stringify(results.map(r => r.slice(0, 120)))}`);
    // Truncation contract (native bash.js formatOutput): kept-window note with
    // "Full output: <path>" plus details.truncation; structuredContent carries
    // truncated/fullOutputPath.
    const truncNotice = /Full output: /.test(big) || /truncat|省略|omitted/i.test(big);
    const end = events.find(e => e.type === 'tool_execution_end' && e.toolName === 'bash');
    const structured = end?.result?.structuredContent;
    const details = end?.result?.details;
    const structuredTruncated = structured?.truncated === true;
    const structuredPath = typeof structured?.full_output_path === 'string' || typeof structured?.fullOutputPath === 'string';
    const detailsTruncated = details?.truncation?.truncated === true;
    const truncationAny = truncNotice || structuredTruncated || detailsTruncated;
    if (!truncationAny) {
      observe('bigout-truncation-notice', `no truncation marker: text=${truncNotice} structured.truncated=${structuredTruncated} structured.fullOutputPath=${structuredPath} details.truncation=${detailsTruncated}`);
    }
    summary.scenarios.bigout = {
      truncNotice, structuredTruncated, structuredPath, detailsTruncated,
      outputChars: big.length,
      keptFrom: (/BIG_LINE_(\d{4})/.exec(big)?.[1]),
      structuredKeys: structured ? Object.keys(structured) : [],
    };
  }

  // ---- 2.2 SHORT_TIMEOUT: explicit 1s timeout measured on TOOL EVENTS
  // (tool_execution_start -> tool_execution_end), strictly <= 1s + 2s. ----
  {
    const start = proc.records.length;
    proc.send({ id: 'short-timeout', type: 'prompt', message: scenarioMessage('SHORT_TIMEOUT') });
    await proc.waitRecordFrom(start, e => e.type === 'response' && e.id === 'short-timeout', 'response short-timeout', { timeout: 60000 });
    // Tool window from real tool-execution events, not message envelopes:
    // tool_execution_start carries toolCallId/toolName; tool_execution_end
    // terminates the same call.
    const toolStart = Date.now();
    const execStart = await proc.waitRecordFrom(start, e => e.type === 'tool_execution_start' && e.toolName === 'bash', 'bash tool_execution_start', { timeout: 30000 });
    const execEnd = await proc.waitRecordFrom(start, e => e.type === 'tool_execution_end' && e.toolCallId === execStart.toolCallId, 'bash tool_execution_end', { timeout: 30000 });
    // Prefer the session's own monotonic measurement; wall clock is the fallback.
    const toolMs = typeof execEnd.durationMs === 'number' ? execEnd.durationMs : Date.now() - toolStart;
    await proc.waitRecordFrom(start, e => e.type === 'agent_settled', 'settled short-timeout', { timeout: 30000 });
    const events = proc.records.slice(start);
    const results = toolResultTexts(events);
    const receipt = assertHandoff(execEnd, results);
    // Strict contract: timer fires at 1s; cleanup grace 2s => hard 3s cap.
    assert(toolMs > 0, 'tool_execution_end missing durationMs and no wall-clock fallback');
    assert(toolMs <= 3000, `1s timeout tool window took ${toolMs}ms (contract: <= 1000 + 2000)`);
    assert(toolMs >= 900, `1s timeout returned in ${toolMs}ms — timer may not have engaged`);
    summary.scenarios.shortTimeout = { receipt, toolMs, isError: execEnd.isError, source: typeof execEnd.durationMs === 'number' ? 'session-monotonic' : 'wall-clock' };
  }

  // ---- 2.2 BAD_TIMEOUT: 120000 (ms-shaped) must clamp to the 600s cap,
  // and hello.mjs (instant exit) proves it did NOT become 120000s. ----
  {
    const t0 = Date.now();
    const { events } = await prompt(proc, 'bad-timeout', scenarioMessage('BAD_TIMEOUT'), { timeout: 30000 });
    const dur = Date.now() - t0;
    const results = toolResultTexts(events);
    assert(results.length > 0, 'bad-timeout scenario produced a tool result');
    const helloRan = results.some(text => text.includes('hello-from-fixture'));
    // If 120000 were accepted as seconds the call would hang ~33h; the driver
    // timeout (30s) would fire first. Fast completion + expected output
    // proves seconds-interpretation did not happen for this instant command.
    assert(helloRan, `bad-timeout scenario lost hello output: ${JSON.stringify(results.map(r => r.slice(0, 160)))}`);
    assert(dur < 25000, `120000 timeout took ${dur}ms — treated as seconds (would hang a long command)`);
    // Clamp visibility: post-implementation the result/tool text should
    // disclose the requested 120000 vs effective 600. Until then record it.
    const clampedNotice = results.some(text => /600|上限|cap|clamp|capped/i.test(text));
    if (!clampedNotice) observe('bad-timeout-no-clamp-notice', `no 600s-cap disclosure in result text (clamp disclosure pending implementation)`);
    summary.scenarios.badTimeout = { ms: dur, clampedNotice };
  }

  // ---- 2.2 SILENT: explicit 3s timeout, silent command (no output), leaf
  // hard window 30s. The TOOL timer (not the leaf) must end the wait; assert
  // tool duration against the requested seconds and the matching handoff receipt. ----
  {
    const silenceLog = path.join(evidenceDir, 'silence.log');
    const start = proc.records.length;
    proc.send({ id: 'silent', type: 'prompt', message: scenarioMessage('SILENT') });
    // Widget visibility: once the bash call is running, a shell progress
    // frame must appear within ~3s (1s cadence + spawn slack). Required, not
    // optional: this is the 6.2 visibility contract.
    const frameStart = Date.now();
    let firstRunningFrame = null;
    while (Date.now() - frameStart < 5000) {
      const frames = shellFrames(proc.records.slice(start)).map(f => validateShellFrame(f));
      firstRunningFrame = frames.find(f => !f.clear) ?? null;
      if (firstRunningFrame) break;
      if (proc.records.slice(start).some(e => e.type === 'agent_settled')) break;
      await new Promise(r => setTimeout(r, 150));
    }
    if (!firstRunningFrame) {
      observe('silent-widget-absent', 'no running shell progress frame within 5s of the silent call');
    }
    const response = await proc.waitRecordFrom(start, e => e.type === 'response' && e.id === 'silent', 'response silent', { timeout: 60000 });
    assert.equal(response.success, true, `silent: ${JSON.stringify(response)}`);
    await proc.waitRecordFrom(start, e => e.type === 'agent_settled', 'settled silent', { timeout: 60000 });
    const events = proc.records.slice(start);
    const results = toolResultTexts(events);
    const ticks = readTicks(silenceLog).filter(r => r.kind === 'TICK');
    const hardstop = readTicks(silenceLog).some(r => r.kind === 'HARDSTOP');
    // Tool duration from the session's monotonic measurement.
    const execEnd = events.find(e => e.type === 'tool_execution_end' && e.toolName === 'bash');
    assert(execEnd, 'silent scenario produced no tool_execution_end');
    const toolMs = typeof execEnd.durationMs === 'number' ? execEnd.durationMs : 0;
    assert(toolMs > 0, 'tool_execution_end missing durationMs');
    assert(toolMs <= 3000 + 2000, `silent 3s-timeout tool window took ${toolMs}ms (contract: <= 3000 + 2000)`);
    assert(toolMs >= 2500, `silent 3s-timeout returned in ${toolMs}ms — timer may not have engaged`);
    assert(!hardstop || toolMs < 30000, 'leaf hard stop ended the call before the tool timer — independent timer not effective');
    const receipt = assertHandoff(execEnd, results);
    assert(ticks.length > 0 && !hardstop, 'silent leaf must still be running at handoff');
    await until(() => readTicks(silenceLog).filter(r => r.kind === 'TICK').length > ticks.length,
      'silent leaf continues after receipt', { timeout: 2000 });
    const silentFrames = shellFrames(proc.records.slice(start));
    summary.scenarios.silent = { toolMs, receipt, ticks: ticks.length, hardstop, frames: silentFrames.length, hadRunningFrame: Boolean(firstRunningFrame), isError: execEnd.isError };
  }

  // ---- 2.2 ABORT: user abort during silent run; foreground wait ends fast. ----
  {
    const abortLog = path.join(evidenceDir, 'abort.log');
    const start = proc.records.length;
    proc.send({ id: 'abort-run', type: 'prompt', message: scenarioMessage('ABORT') });
    // Abort must land while the leaf is truly running: wait for actual TICK
    // progress, not a toolResult envelope.
    await until(() => readTicks(abortLog).filter(r => r.kind === 'TICK').length >= 3, 'abort leaf started writing ticks', { timeout: 45000 });
    const ticksBefore = readTicks(abortLog).filter(r => r.kind === 'TICK').length;
    const abortAt = Date.now();
    proc.send({ id: 'abort-cmd', type: 'abort' });
    const abortResp = await proc.waitRecordFrom(proc.records.length - 1, e => e.type === 'response' && e.id === 'abort-cmd', 'abort response');
    assert.equal(abortResp.success, true);
    await proc.waitRecordFrom(start, e => e.type === 'agent_settled', 'settled after abort', { timeout: 20000 });
    const waitMs = Date.now() - abortAt;
    // Stop-write check: sample twice with a gap; ticks must be stable.
    await new Promise(r => setTimeout(r, 2000));
    const ticksAt2s = readTicks(abortLog).filter(r => r.kind === 'TICK').length;
    await new Promise(r => setTimeout(r, 1500));
    const ticksAfter = readTicks(abortLog).filter(r => r.kind === 'TICK').length;
    const stopWriteConfirmed = ticksAfter === ticksAt2s;
    const lastTick = readTicks(abortLog).filter(r => r.kind === 'TICK').at(-1);
    const lastTickAfterAbortMs = (lastTick?.ts ?? 0) - abortAt;
    if (!stopWriteConfirmed) {
      observe('abort-descendants-keep-writing', `ticks ${ticksBefore} -> ${ticksAt2s} -> ${ticksAfter} after abort — tree stop not confirmed (expected pre-implementation)`);
    }
    assert(waitMs < 2000, `abort foreground wait ${waitMs}ms (contract: settle within 2s)`);
    summary.scenarios.abort = { waitMs, ticksBefore, ticksAt2s, ticksAfter, stopWriteConfirmed, lastTickAfterAbortMs };
  }

  // ---- 2.2 manual RPC bash command stays independent of AI limits. ----
  {
    const start = proc.records.length;
    proc.send({ id: 'manual-bash', type: 'bash', command: `node helpers/manual.mjs` });
    let lastUpdate;
    let finalRecord;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      for (const e of proc.records.slice(start)) {
        if (e.type === 'bash_execution_update') lastUpdate = e;
        if (e.type === 'response' && e.id === 'manual-bash') finalRecord = e;
      }
      if (finalRecord) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert(finalRecord, `manual bash command never finished: ${JSON.stringify(proc.records.slice(start, start + 30))}`);
    assert.equal(finalRecord.success, true, JSON.stringify(finalRecord));
    assert((finalRecord.data?.output ?? '').includes('manual-bash-ok'), `manual bash output: ${JSON.stringify(finalRecord.data)}`);
    assert.equal(finalRecord.data?.exitCode, 0);
    summary.scenarios.manualBash = { updates: Boolean(lastUpdate), exitCode: finalRecord.data?.exitCode };
  }

  // ---- 4.1 grep via bash: semantic compatibility baseline (needle found). ----
  {
    const { events } = await prompt(proc, 'grep-plain', scenarioMessage('GREP_PLAIN'));
    const results = toolResultTexts(events);
    const hits = results.filter(text => text.includes(SEARCH_NEEDLE));
    assert(hits.length > 0, `grep needle not found: ${JSON.stringify(results.map(r => r.slice(0, 200)))}`);
    summary.scenarios.grepPlain = { hits: hits.length };
  }

  // A receipt ends the foreground wait, not the background progress widget.
  await until(() => readTicks(path.join(evidenceDir, 'silence.log')).some(r => r.kind === 'HARDSTOP'),
    'silent leaf reaches its own end', { timeout: SILENT_WINDOW_MS });
  await until(() => latestShellLines(proc.records) === undefined, 'background progress withdrawn', { timeout: 5000 });

  // ---- 6.2 widget frames coexistence + final withdrawal. ----
  {
    const frames = shellFrames(proc.records);
    const workerFramesAll = workerFrames(proc.records);
    for (const frame of frames) validateShellFrame(frame);
    // Cadence: per-second refresh only when a slow call is running.
    const runningFrames = frames.filter(f => !validateShellFrame(f).clear);
    const cadenceOk = runningFrames.length === 0 || runningFrames.length <= 40;
    if (runningFrames.length > 0 && !cadenceOk) observe('shell-widget-cadence', `${runningFrames.length} running frames across the session`);
    summary.widget.shell = { total: frames.length, running: runningFrames.length, cleared: frames.length - runningFrames.length };
    summary.widget.workerCoexistence = { total: workerFramesAll.length };
    if (frames.length === 0) {
      observe('shell-widget-absent', 'no pi-forge-shell-progress frames emitted during slow commands');
    }
    // Terminal state must withdraw the widget: no lingering lines at settle.
    const lingering = latestShellLines(proc.records);
    if (lingering !== undefined) observe('shell-widget-lingering', `final frame still has ${lingering.length} lines after last settle`);
  }

  // ---- exit hygiene. ----
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `main exit ${exitCode}: ${proc.stderr()}`);

  const outbound = assertLoopbackOnly(path.join(root, 'network.jsonl'), port);
  assertZeroRealTokens(proc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message));
  assert(outbound.length > 0, 'loopback provider traffic must be recorded');

  // Child (worker) requests, if any surfaced in this run, must not gain tools.
  for (const child of childRequests) {
    assert(!child.tools.includes('Agent'), 'child must not inherit Agent');
    assert(!child.tools.includes('bash') || summary.declarations.childBash === true, 'child bash exposure recorded');
  }
  if (childRequests.length) summary.declarations.child = childRequests[0].tools;

  // No blind kill: leaves self-stop via their hard window; cleanup only
  // observes. (stop-write evidence stays file-based.)

  console.log(JSON.stringify({
    versions,
    entry: extension,
    scenarios: summary.scenarios,
    widget: summary.widget,
    declarations: { main: summary.declarations.main, mainDescriptions: summary.declarations.mainDescriptions ?? null, child: summary.declarations.child ?? null },
    observe: OBSERVE,
    loopbackRequests: outbound.length,
    realInference: 0,
    outboundAttempts: 0,
  }, null, 2));
  if (OBSERVE.length > 0) {
    process.exitCode = 1;
    console.error(`DRIVER_FAILED bounded-shell-rpc observe entries (contract gaps are final failures): ${JSON.stringify(OBSERVE)}`);
  } else {
    console.log('DRIVER_OK bounded-shell-rpc observe=0');
  }
} catch (error) {
  console.error(error.stack || String(error));
  console.error(JSON.stringify({
    observe: OBSERVE,
    parentRequests: parentRequests.map(r => ({ scenario: r.scenario, tools: r.tools })),
    childRequests: childRequests.map(r => ({ tools: r.tools })),
    recent: proc?.records?.slice(-15),
    stderr: proc?.stderr?.(),
    failure: String(failure || ''),
  }, null, 2));
  process.exitCode = 1;
} finally {
  pendingLeafKiller();
  try { await proc?.stop?.(); } catch { /* best effort */ }
  // No blind kill on the error path either: leaves self-stop.
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
