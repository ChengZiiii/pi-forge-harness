import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertLoopbackOnly, countProviderRequests, assertZeroRealTokens } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc, until } from './rpc-harness.mjs';

// Real Pi 1.10.0 RPC acceptance for the read-only `pi-forge-workers` widget.
// Local loopback provider holds worker streams open so the fixture controls
// direct dispatch, capacity queueing, queued->running, cancellation, completion,
// todo coexistence, session switching and shutdown ordering. Zero real model
// traffic; loopback only. Also checks print/json hosts do not emit widget data.

const pi = defaultPi;
const extension = path.resolve(offlineDir, '../../dist/index.js');
const root = mkdtempSync(path.join(offlineDir, '.workers-rpc-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
const networkLog = path.join(root, 'network.jsonl');

const pendingChildren = new Map();
const parentCalls = [];
const childRequests = [];
let failure;
let parentTurn = 0;
let childCounter = 0;

function sseToolCalls(res, id, calls) {
  const delta = {
    tool_calls: calls.map((call, index) => ({
      index,
      id: `${id}-call-${index}`,
      type: 'function',
      function: { name: call.name ?? call.tool, arguments: JSON.stringify(call.args) },
    })),
  };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function sseText(res, id, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function lastUserText(messages) {
  const users = (messages || []).filter(m => m.role === 'user');
  return JSON.stringify(users.at(-1)?.content ?? '');
}

function activeToolResultCount(messages) {
  let lastUser = -1;
  for (let i = 0; i < (messages || []).length; i++) if (messages[i].role === 'user') lastUser = i;
  return (messages || []).slice(lastUser + 1).filter(m => m.role === 'tool').length;
}

function workerCall(prompt, index, background) {
  return {
    tool: 'Agent',
    args: {
      prompt,
      description: `worker ${index}`,
      subagent_type: 'fixture-reader',
      isolated: true,
      model: 'offline-script/script',
      run_in_background: background,
    },
  };
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(t => t.function?.name);
    const messages = request.messages || [];
    const id = `req-${++parentTurn}`;
    const parent = tools.includes('Agent');
    if (!parent) {
      childCounter++;
      const text = JSON.stringify(messages);
      const tag = `held-${childCounter}`;
      childRequests.push({ tag, tools, prompt: text.slice(0, 300), body: text });
      pendingChildren.set(tag, res);
      res.on('close', () => { pendingChildren.delete(tag); });
      return;
    }
    const user = lastUserText(messages);
    const toolResultCount = activeToolResultCount(messages);
    const toolResults = messages.filter(m => m.role === 'tool');
    let reply;
    if (user.includes('DIRECT_ONE')) {
      if (toolResultCount === 0) reply = { tool: 'Agent', args: { prompt: 'direct-foreground-worker', description: 'direct worker', subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: false } };
      else reply = { text: 'direct finished' };
    } else if (user.includes('WORKERS_FOUR')) {
      if (toolResultCount < 4) {
        const n = toolResultCount + 1;
        reply = workerCall(`worker-task-${n}`, n, true);
      } else reply = { text: 'dispatched four' };
    } else if (user.includes('TODO_CREATE')) {
      if (toolResultCount === 0) reply = { tool: 'todo', args: { action: 'create', subject: '待办与子代理共存', status: 'pending', priority: 'high' } };
      else reply = { text: 'todo created' };
    } else if (user.includes('TODO_CLEAR')) {
      if (toolResultCount === 0) reply = { tool: 'todo', args: { action: 'clear' } };
      else reply = { text: 'todo cleared' };
    } else if (user.includes('WORKERS_TWO')) {
      if (toolResultCount < 2) {
        const n = toolResultCount + 1;
        reply = workerCall(`worker-task-${n + 4}`, n + 4, true);
      } else reply = { text: 'dispatched two' };
    } else if (user.includes('PRINT_JSON_TODO')) {
      if (toolResultCount === 0) reply = { tool: 'todo', args: { action: 'create', subject: 'printjson 待办', status: 'pending', priority: 'low' } };
      else reply = { text: 'printjson done' };
    } else {
      reply = { text: 'idle reply' };
    }
    parentCalls.push({ id, user: user.slice(0, 80), toolCount: toolResultCount, reply: reply.tool || reply.toolCalls?.map(c => c.tool) || 'text' });
    if (reply.toolCalls) sseToolCalls(res, id, reply.toolCalls);
    else if (reply.tool) sseToolCalls(res, id, [reply]);
    else sseText(res, id, reply.text);
  } catch (error) {
    failure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const fsState = createIsolatedEnv(root, {
  port,
  extra: {
    OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe'),
  },
});
const agent = fsState.agent;
const baseEnv = fsState.env;
mkdirSync(path.join(agent, 'agents'), { recursive: true });
writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Fixture reader\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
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
const versions = checkVersions(pi, baseEnv, path.join(root, 'coverage'));

const workerFrames = records => records.filter(e => e.type === 'extension_ui_request' && e.method === 'setWidget' && e.widgetKey === 'pi-forge-workers');
const todoFrames = records => records.filter(e => e.type === 'extension_ui_request' && e.method === 'setWidget' && e.widgetKey === 'pi-forge-todos');

function validateFrame(event) {
  assert.equal(event.type, 'extension_ui_request');
  assert.equal(event.method, 'setWidget');
  assert.equal(event.widgetKey, 'pi-forge-workers');
  assert.equal(event.widgetPlacement, 'aboveEditor');
  const hasLines = Object.prototype.hasOwnProperty.call(event, 'widgetLines') && event.widgetLines !== undefined;
  if (!hasLines) {
    assert(!Array.isArray(event.widgetLines) && event.widgetLines !== null, 'clear must omit widgetLines, never [] or null');
    assert(!Object.prototype.hasOwnProperty.call(event, 'widgetLines'), 'clear frame must not carry widgetLines property');
    return { clear: true };
  }
  assert(Array.isArray(event.widgetLines));
  assert(event.widgetLines.length > 0 && event.widgetLines.length <= 5);
  for (const line of event.widgetLines) {
    assert.equal(typeof line, 'string');
    assert(!/[\u001b\u0000-\u001f\u007f-\u009f]/.test(line), `control bytes in worker line: ${JSON.stringify(line)}`);
  }
  return { clear: false, lines: event.widgetLines };
}

function latestLines(records, key = 'pi-forge-workers') {
  let lines;
  for (const event of records.filter(e => e.type === 'extension_ui_request' && e.method === 'setWidget' && e.widgetKey === key)) {
    if (key === 'pi-forge-workers') {
      const frame = validateFrame(event);
      lines = frame.clear ? undefined : frame.lines;
    } else {
      const hasLines = Object.prototype.hasOwnProperty.call(event, 'widgetLines') && event.widgetLines !== undefined;
      lines = hasLines ? event.widgetLines : undefined;
    }
  }
  return lines;
}

async function prompt(p, id, message) {
  const start = p.records.length;
  p.send({ id, type: 'prompt', message });
  const response = await p.waitRecordFrom(start, e => e.type === 'response' && e.id === id, `response ${id}`);
  assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  await p.waitRecordFrom(start, e => e.type === 'agent_settled', `settled ${id}`);
  return { start, events: p.records.slice(start) };
}

async function releaseChild(promptMarker, text) {
  const deadline = Date.now() + 15000;
  let target;
  while (Date.now() < deadline) {
    target = [...pendingChildren.entries()].find(([, res]) => !res.writableEnded && res._workerMarker === promptMarker);
    if (target) break;
    // Identify by the recorded prompt content.
    for (const [tag, res] of pendingChildren) {
      const row = childRequests.find(r => r.tag === tag);
      if (row && row.body.includes(promptMarker)) {
        target = [tag, res];
        break;
      }
    }
    if (target) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert(target, `pending child for ${promptMarker} not found: ${JSON.stringify(childRequests.map(r => r.prompt))}`);
  const [tag, res] = target;
  if (!res.writableEnded && !res.destroyed) sseText(res, `child-${tag}`, text);
  pendingChildren.delete(tag);
}

const summary = { frames: {}, providers: {}, hosts: {} };
let proc;
try {
  const args = [
    '--mode', 'rpc', '--session-id', 'workers-main', '--offline', '--approve',
    '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
    '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script',
    '--extension', extension,
  ];
  proc = spawnPiRpc({ pi, args, cwd: work, env: baseEnv, label: 'workers-main' });
  const start = proc.records.length;
  proc.send({ id: 'commands', type: 'get_commands' });
  const commands = await proc.waitRecordFrom(start, e => e.type === 'response' && e.id === 'commands', 'commands');
  assert.equal(commands.success, true);
  const extensionCommands = commands.data.commands.filter(c => c.source === 'extension').map(c => c.name).sort();
  assert.deepEqual(extensionCommands, ['agent', 'agents', 'crew', 'dynamic', 'forge', 'goal', 'hooks', 'plan', 'swarm', 'todos', 'workflow']);
  await until(() => proc.extensionErrors().length === 0, 'no extension errors');

  // 1. Initial idle: no worker frames after a couple of refresh periods.
  await new Promise(r => setTimeout(r, 2600));
  assert.equal(workerFrames(proc.records).length, 0, 'idle session must not emit worker frames');

  // 2. Direct foreground dispatch appears while running, then cancel via abort clears it.
  proc.send({ id: 'direct', type: 'prompt', message: 'DIRECT_ONE run a direct worker' });
  await until(() => childRequests.length >= 1, 'direct worker request');
  await until(() => {
    const lines = latestLines(proc.records);
    return Array.isArray(lines) && lines.some(line => /^running fixture-reader \d\d:\d\d$/.test(line));
  }, 'direct running widget line');
  const directLines = latestLines(proc.records);
  assert.equal(directLines[0], 'Forge workers  running 1  queued 0');
  const framesBeforeAbort = workerFrames(proc.records).length;
  proc.send({ id: 'abort-direct', type: 'abort' });
  const abortResp = await proc.waitRecordFrom(proc.records.length - 1, e => e.type === 'response' && e.id === 'abort-direct', 'abort response');
  assert.equal(abortResp.success, true);
  await until(() => workerFrames(proc.records).slice(framesBeforeAbort).some(f => validateFrame(f).clear), 'clear after cancel');
  await until(() => pendingChildren.size === 0, 'cancelled child closed');
  const directFrames = workerFrames(proc.records).slice(framesBeforeAbort).map(validateFrame);
  assert.equal(directFrames.at(-1).clear, true);
  summary.frames.direct = { lines: directLines, clearedAfterAbort: true };

  // 3. Background batch of four: 3 running + 1 queued, capped at 5 lines.
  const fourRun = await prompt(proc, 'four', 'WORKERS_FOUR dispatch four');
  await until(() => pendingChildren.size >= 3, 'three running child requests');
  await until(() => {
    const lines = latestLines(proc.records);
    return Array.isArray(lines) && lines.length === 5 && lines[0] === 'Forge workers  running 3  queued 1';
  }, 'four-worker capped widget', { timeout: 10000 });
  const fourLines = latestLines(proc.records);
  assert.equal(fourLines.length, 5);
  assert.equal(fourLines[4], '1 more not shown');
  assert.equal(fourLines.slice(1, 4).every(line => /^running fixture-reader \d\d:\d\d$/.test(line)), true);
  assert.equal(childRequests.length, 4, `started children ${childRequests.length} (expected one queued waiting)`);
  assert.equal(pendingChildren.size, 3, 'only three children may hold streams while capacity is 3');
  summary.frames.four = { lines: fourLines };

  // 4. Release one running child -> queued worker transitions to running.
  await releaseChild('worker-task-1', 'worker-result-1');
  await until(() => pendingChildren.size >= 3, 'queued child transitioned to running');
  await until(() => {
    const lines = latestLines(proc.records);
    return Array.isArray(lines) && lines[0] === 'Forge workers  running 3  queued 0';
  }, 'transition widget 3 running 0 queued', { timeout: 10000 });
  const transitionLines = latestLines(proc.records);
  assert.equal(transitionLines.length, 4);
  assert.equal(transitionLines.every((line, i) => i === 0 || /^running fixture-reader \d\d:\d\d$/.test(line)), true);
  summary.frames.transition = { lines: transitionLines };

  // 5. Todo coexistence and independent withdrawal.
  const todoCreate = await prompt(proc, 'todo-create', 'TODO_CREATE add a todo');
  await until(() => todoFrames(proc.records).some(f => Array.isArray(f.widgetLines)), 'todo widget frame');
  assert.equal(latestLines(proc.records, 'pi-forge-todos')[0], 'Todos: 0/1 completed');
  assert(Array.isArray(latestLines(proc.records)), 'workers widget stays present');
  const beforeTodoClear = { workers: latestLines(proc.records), todo: latestLines(proc.records, 'pi-forge-todos') };
  const todoClearStart = proc.records.length;
  await prompt(proc, 'todo-clear', 'TODO_CLEAR clear the todo');
  await until(() => todoFrames(proc.records.slice(todoClearStart)).some(f => !Object.prototype.hasOwnProperty.call(f, 'widgetLines')), 'todo clear frame');
  await new Promise(r => setTimeout(r, 1300));
  assert.equal(latestLines(proc.records, 'pi-forge-todos'), undefined, 'todo cleared');
  assert(Array.isArray(latestLines(proc.records)), 'workers widget survived todo clear');
  assert.equal(todoFrames(proc.records.slice(todoClearStart)).length >= 1, true);

  // Recreate todo so workers can clear first while todo remains.
  const todoRecreate = await prompt(proc, 'todo-recreate', 'TODO_CREATE recreate a todo');
  await until(() => Array.isArray(latestLines(proc.records, 'pi-forge-todos')), 'todo recreated');
  const beforeWorkersClear = proc.records.length;
  await releaseChild('worker-task-2', 'worker-result-2');
  await releaseChild('worker-task-3', 'worker-result-3');
  await releaseChild('worker-task-4', 'worker-result-4');
  await until(() => pendingChildren.size === 0, 'last held child finished');
  await until(() => workerFrames(proc.records.slice(beforeWorkersClear)).some(f => validateFrame(f).clear), 'workers clear frame');
  await new Promise(r => setTimeout(r, 1300));
  assert.equal(latestLines(proc.records), undefined, 'workers cleared');
  assert(Array.isArray(latestLines(proc.records, 'pi-forge-todos')), 'todo widget survived workers clear');
  summary.frames.coexist = { beforeTodoClear, todoClearedFirst: true, workersClearedFirst: true };

  // 6. Session switch withdraws old worker key and starts clean.
  await prompt(proc, 'two', 'WORKERS_TWO dispatch two');
  await until(() => pendingChildren.size >= 2, 'two workers after switch prep');
  await until(() => Array.isArray(latestLines(proc.records)) && latestLines(proc.records)[0] === 'Forge workers  running 2  queued 0', 'two-worker frame');
  const switchStart = proc.records.length;
  proc.send({ id: 'new-session', type: 'new_session' });
  const switchResp = await proc.waitRecordFrom(switchStart, e => e.type === 'response' && e.id === 'new-session', 'new_session response');
  assert.equal(switchResp.success, true, JSON.stringify(switchResp));
  await until(() => workerFrames(proc.records.slice(switchStart)).some(f => validateFrame(f).clear), 'old widget withdrawn on session switch', { timeout: 10000 });
  await until(() => pendingChildren.size === 0, 'active workers cancelled on session switch', { timeout: 10000 });
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(latestLines(proc.records), undefined, 'new session has no workers widget');
  summary.frames.switch = { cleared: true, remainingChildren: pendingChildren.size };

  // 7. Shutdown withdraws nothing extra if already empty and emits no errors.
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `main exit ${exitCode}: ${proc.stderr()}`);
  for (const frame of workerFrames(proc.records)) validateFrame(frame);
  const outbound = readJsonl(networkLog);
  assertLoopbackOnly(networkLog, port);
  assert(outbound.length > 0);
  const mainMessages = proc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
  assertZeroRealTokens(mainMessages);
  summary.main = { exitCode, workerFrames: workerFrames(proc.records).length, requests: parentTurn, children: childRequests.length, loopback: outbound.length };

  // 8. print/json hosts: no worker widget protocol or ANSI output (scripted provider, no network).
  const providerExtension = path.join(offlineDir, 'todo-provider.js');
  for (const mode of ['print', 'json']) {
    const hostRoot = mkdtempSync(path.join(offlineDir, `.workers-${mode}-`));
    const hostWork = path.join(hostRoot, 'work'); mkdirSync(hostWork);
    const hostScript = path.join(hostRoot, 'script.json');
    writeFileSync(hostScript, JSON.stringify([
      { calls: [{ id: `${mode}-todo`, name: 'todo', args: { action: 'create', subject: `${mode} 模式待办`, status: 'pending', priority: 'low' } }] },
      { text: 'printjson done' },
    ]));
    const hostFs = createIsolatedEnv(hostRoot, { extra: { OFFLINE_SCRIPT_FILE: hostScript, OPENCODE_CUA_DRIVER_CMD: path.join(hostRoot, 'missing-driver.exe') } });
    writeFileSync(path.join(hostFs.agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
    const hostArgs = [
      '-p', ...(mode === 'json' ? ['--mode', 'json'] : []),
      '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills',
      '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools',
      '--provider', 'offline-script', '--model', 'script', '--extension', providerExtension, '--extension', extension, '--', 'PRINT_JSON_TODO',
    ];
    const quoted = [pi, ...hostArgs].map(v => `"${String(v).replaceAll('"', '""')}"`).join(' ');
    const run = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
      cwd: hostWork, env: hostFs.env, encoding: 'utf8', timeout: 45000, windowsHide: true, windowsVerbatimArguments: true,
    });
    try {
      assert.equal(run.error, undefined, String(run.error));
      assert.equal(run.status, 0, `${mode} exit ${run.status}: ${run.stderr}`);
      assert(!run.stdout.includes('pi-forge-workers'), `${mode} leaked workers widget key`);
      assert(!/widgetLines|extension_ui_request/.test(run.stdout), `${mode} leaked widget protocol`);
      assert(!/\u001b/.test(run.stdout), `${mode} leaked ANSI`);
      if (mode === 'json') {
        for (const line of run.stdout.split('\n').map(l => l.trim()).filter(Boolean)) assert.doesNotThrow(() => JSON.parse(line), `json non-json line: ${line}`);
      }
      summary.hosts[mode] = { exit: run.status, stdoutBytes: run.stdout.length };
    } finally { rmSync(hostRoot, { recursive: true, force: true }); }
  }
  assert.equal(failure, undefined, String(failure || ''));
  console.log(JSON.stringify({ versions, entry: extension, ...summary, network: { loopback: outbound.length, outboundAttempts: 0 }, realInference: 0 }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: String(error), stderr: proc?.stderr?.(), recent: proc?.records?.slice(-20), frames: proc ? workerFrames(proc.records).slice(-10) : [], childRequests, failure: String(failure || '') }, null, 2));
  await proc?.kill?.().catch(() => {});
  process.exitCode = 1;
} finally {
  try { await proc?.stop?.(); } catch { /* best effort */ }
  for (const res of pendingChildren.values()) { try { res.destroy(); } catch { /* best effort */ } }
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
