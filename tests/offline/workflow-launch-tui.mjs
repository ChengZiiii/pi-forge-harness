import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import xterm from '@xterm/headless';
import { checkExecutedSdk, checkVersions } from './version-check.mjs';
import { assertLoopbackOnly, assertZeroRealTokens, createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, spawnPiRpc, until } from './rpc-harness.mjs';

// Real Pi interactive/TUI acceptance with a local scripted provider. It loads
// the built product entry and exercises public slash commands, the real worker
// manager, durable ledger, and the same-object read-only RPC projection.
const { Terminal } = xterm;
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const extension = path.join(repo, 'dist/index.js');
import { projectReports, projectScenario } from './workflow-launch-project.mjs';
const scenario = process.argv.find(arg => arg.startsWith('--scenario='))?.slice(11);
assert(!scenario || ['project', 'history-revoke', 'supervision'].includes(scenario), 'unknown incremental scenario');
const pi = defaultPi;
const root = mkdtempSync(path.join(here, '.workflow-launch-tui-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
const proofPath = path.join(work, 'workflow-launch-tui-tui-task-1.txt');
const proofText = 'workflow-launch-tui-proof: verified for tui-task-1';
const networkLog = path.join(root, 'network.jsonl');
const providerLog = path.join(root, 'provider.jsonl');
const providerCalls = [];
const providerUsage = [];
const confirmations = [];
const stages = [];
let expectedConfirmation;
let serverFailure;
let child;
let rpcProc;
let server;
let terminal = new Terminal({ cols: 120, rows: 160, allowProposedApi: true });
let stderr = '';
let raw = '';
let sequence = 0;

const publicSurface = {
  prepare(objectId, targetId, kind, proposal) { return `/workflow prepare ${objectId} ${targetId} ${kind} ${JSON.stringify(proposal)}`; },
  start(ref) { return `/workflow start ${ref}`; },
  defer(ref) { return `/workflow defer ${ref}`; },
  inspect(objectId) { return `/workflow inspect ${objectId}`; },
  control(action, objectId) { return `/workflow ${action} ${objectId}`; },
  legacyBegin(objectId) { return `/swarm begin ${objectId} ${JSON.stringify({ objective: 'tui worker proof', seats: 1, tasks: [{
    id: 'tui-task-1', description: 'workflow-launch-tui-worker-proof tui-task-1',
    dependencies: [], claims: [{ path: 'workflow-launch-tui-tui-task-1.txt', mode: 'write' }],
    acceptance: ['proof exists'], agent: 'fixture-reader',
    checks: [{ kind: 'contains', file: 'workflow-launch-tui-tui-task-1.txt', text: proofText }],
  }] })}`; },
};
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const readSafe = filename => { try { return readFileSync(filename, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; } };
function ledgerSnapshot() {
  const file = path.join(root, 'forge', 'ledger.sqlite');
  if (!existsSync(file)) return { workflows: [], attempts: [], receipts: [], claims: [], decisions: [] };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const read = table => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) ? db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all() : [];
    return Object.fromEntries(['workflows', 'attempts', 'receipts', 'claims', 'decisions'].map(table => [table, read(table)]));
  } finally { db.close(); }
}
function workflow(snapshot, objectId) {
  return snapshot.workflows.map(row => { try { return JSON.parse(row.state); } catch { return undefined; } }).find(state => state?.object === objectId);
}
async function screenText() { await delay(60); return screenHistoryText(); }
async function screenHistoryText() {
  return new Promise(resolve => terminal.write('', () => {
    const buffer = terminal.buffer.active;
    const lines = [];
    for (let i = 0; i < buffer.length; i++) lines.push((buffer.getLine(i)?.translateToString(true) ?? '').replace(/\s+$/, ''));
    resolve(lines.join('\n'));
  }));
}
async function waitFor(predicate, label, timeout = 15000) {
  const end = Date.now() + timeout;
  let last = '';
  while (Date.now() < end) {
    last = await screenText();
    if (typeof predicate === 'function' ? predicate(last) : predicate.test(last)) return last;
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`Pi exited while waiting for ${label} (code ${child.exitCode}): ${stderr}`);
    await delay(100);
  }
  const history = await screenHistoryText();
  throw new Error(`timeout waiting for ${label}\n--- screen ---\n${last}\n--- terminal history ---\n${history.slice(-10000)}\n--- stdout tail ---\n${raw.slice(-3500)}\n--- stderr ---\n${stderr.slice(-2500)}`);
}
function matchCount(text, pattern) {
  const flags = `${pattern.flags.replace(/[gy]/g, '')}g`;
  return [...text.matchAll(new RegExp(pattern.source, flags))].length;
}
function freshMatch(text, baseline, pattern) {
  return matchCount(text, pattern) > matchCount(baseline, pattern);
}
async function send(value) {
  if (!value.endsWith('\r')) { child.stdin.write(value); return; }
  const text = value.slice(0, -1);
  if (scenario === 'history-revoke' && text.startsWith('/')) {
    // Submit one complete command, never a partially edited slash completion.
    child.stdin.write(`\x1b[200~${text}\x1b[201~`);
    await waitFor(view => view.replace(/\s/g, '').includes(text.replace(/\s/g, '')), 'complete command in editor');
  } else for (const char of text) {
    child.stdin.write(char);
    await delay(2);
  }
  child.stdin.write('\r');
  await delay(140);
}
function jsonObjects(text) {
  const found = [];
  const sessionStart = text.indexOf('"sessionId"');
  if (sessionStart >= 0 && text.lastIndexOf('{', sessionStart) < 0) {
    let depth = 1, quoted = false, escaped = false;
    for (let index = sessionStart; index < text.length; index++) {
      const char = text[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{') depth++;
      else if (char === '}' && --depth === 0) {
        try { found.push(JSON.parse(`{${text.slice(sessionStart, index + 1)}`)); } catch { /* terminal viewport may include only a truncated projection */ }
        break;
      }
    }
  }
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{') continue;
    let depth = 0, quoted = false, escaped = false;
    for (let index = start; index < text.length; index++) {
      const char = text[index];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === '{') depth++;
      else if (char === '}' && --depth === 0) {
        try { found.push(JSON.parse(text.slice(start, index + 1))); } catch { /* not a complete JSON object */ }
        break;
      }
    }
  }
  return found;
}
function objectResult(text, objectId) {
  const parsed = jsonObjects(text).reverse().find(value => value?.objectId === objectId || value?.object === objectId);
  if (parsed) return parsed;
  const clean = stripTerminalControls(text);
  const marker = `"objectId": "${objectId}"`;
  const markerAt = clean.lastIndexOf(marker);
  if (markerAt < 0) return undefined;
  const start = clean.lastIndexOf('{', markerAt);
  if (start < 0) return undefined;
  let depth = 0, quoted = false, escaped = false;
  for (let index = start; index < clean.length; index++) {
    const char = clean[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) {
      try { return JSON.parse(clean.slice(start, index + 1)); } catch { return undefined; }
    }
  }
  return undefined;
}
function stripTerminalControls(text) {
  return text.replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-_]/g, '')
    .replace(/\r/g, '');
}
function visibleProjection(text, objectId) {
  const screen = stripTerminalControls(text);
  const marker = [...screen.matchAll(/"objectId"\s*:\s*"([^"]+)"/g)].filter(m => m[1] === objectId).at(-1);
  if (!marker) return undefined;
  const clean = screen.slice(marker.index).split(/(?="objectId"\s*:)/)[0];
  const value = (key) => clean.match(new RegExp(`"${key}"\\s*:\\s*"([^"]*)"`))?.[1];
  const number = (block, key) => {
    const match = block.match(new RegExp(`"${key}"\\s*:\\s*(null|[0-9]+)`));
    return match ? match[1] === 'null' ? null : Number(match[1]) : undefined;
  };
  const reasonsBlock = clean.match(/"reasons"\s*:\s*\[([\s\S]*?)\]/)?.[1];
  const reasons = reasonsBlock === undefined ? undefined : [...reasonsBlock.matchAll(/"([^"]*)"/g)].map(match => match[1]);
  const goalBlock = clean.match(/"goal"\s*:\s*\{([\s\S]*?)\}/)?.[1];
  const goalNull = /"goal"\s*:\s*null/.test(clean);
  if (!value('dispatch') || !value('supervision') || !value('stop') || (!goalBlock && !goalNull)) return undefined;
  return { objectId, supervision: value('supervision'), dispatch: value('dispatch'), stop: value('stop'),
    reasons, nextAction: value('nextAction'), goal: goalNull ? null : { turnsUsed: number(goalBlock, 'turnsUsed'), maxTurns: number(goalBlock, 'maxTurns'),
      activeSince: number(goalBlock, 'activeSince'), maxMinutes: number(goalBlock, 'maxMinutes'), noProgress: number(goalBlock, 'noProgress') } };
}
function stableProjection(projection) {
  if (!projection) return undefined;
  const goal = projection.goal;
  return { objectId: projection.objectId, supervision: projection.supervision, dispatch: projection.dispatch,
    stop: projection.stop, reasons: projection.reasons, nextAction: projection.nextAction,
    goal: goal ? { turnsUsed: goal.turnsUsed, maxTurns: goal.maxTurns, activeSince: goal.activeSince,
      maxMinutes: goal.maxMinutes, noProgress: goal.noProgress } : null };
}
async function issue(command, label, pattern, { confirmTitle, cancel = false, timeout = 20000, state, projectionFor, acceptProjection } = {}) {
  if (scenario === 'history-revoke') stages.push(label);
  const beforeCommand = await screenText();
  const beforeProjection = projectionFor ? visibleProjection(beforeCommand, projectionFor) : undefined;
  const projectionChanged = text => {
    if (!projectionFor) return false;
    const current = visibleProjection(text, projectionFor);
    return Boolean(current && JSON.stringify(current) !== JSON.stringify(beforeProjection));
  };
  const unknownCommand = command.startsWith('/workflow files view ')
    ? /Unknown command|not found|No such command|invalid workflow|file missing|"error"\s*:|"ok"\s*:\s*false|failed/i
    : /Unknown command|not found|No such command/i;
  expectedConfirmation = confirmTitle;
  await send(command + '\r');
  let visible;
  if (confirmTitle) {
    visible = await waitFor(text => freshMatch(text, beforeCommand, confirmTitle)
      || freshMatch(text, beforeCommand, unknownCommand), `${label} trusted user confirmation`, timeout);
    if (freshMatch(visible, beforeCommand, unknownCommand)) throw new Error(`${label}: expected product command is absent from real Pi TUI.\n${visible.slice(-1800)}`);
    const confirmed = !cancel;
    confirmations.push({ title: confirmTitle.source, confirmed, selection: confirmed ? 'Yes' : 'No', mode: 'interactive-terminal' });
    const beforeAnswer = visible;
    // Pi's native extension confirmation is a selector, not a y/n prompt.
    // Its first item is Yes; move to No before confirming a declined start.
    if (cancel) await send('j');
    await send('\r');
    expectedConfirmation = undefined;
    visible = await waitFor(text => freshMatch(text, beforeAnswer, pattern) || freshMatch(text, beforeAnswer, unknownCommand) || (state && state() === true) || projectionChanged(text), `${label} result`, timeout);
  } else {
    visible = await waitFor(text => {
      if (freshMatch(text, beforeCommand, unknownCommand)) return true;
      if (!projectionFor) return freshMatch(text, beforeCommand, pattern) || state?.() === true;
      const current = visibleProjection(text, projectionFor);
      return current && acceptProjection(current) && (projectionChanged(text) || freshMatch(text, beforeCommand, pattern));
    }, `${label} result`, timeout);
  }
  if (freshMatch(visible, beforeCommand, unknownCommand)) throw new Error(`${label}: public Pi command was not registered.\n${visible.slice(-1800)}`);
  return visible;
}
function listSessionFiles(dir) {
  const files = [];
  const walk = current => {
    if (!existsSync(current)) return;
    for (const item of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile() && item.name.endsWith('.jsonl')) files.push(full);
    }
  };
  walk(dir);
  return files.sort();
}
function persistedUsage(env) {
  const messages = [];
  for (const file of listSessionFiles(env.PI_CODING_AGENT_SESSION_DIR)) {
    for (const line of readSafe(file).split(/\r?\n/).filter(Boolean)) {
      try {
        const row = JSON.parse(line);
        if (row.message?.role === 'assistant' && row.message.usage) messages.push(row.message);
      } catch { /* a concurrently appended partial line is ignored here */ }
    }
  }
  return messages;
}
function startPi(env, sessionId = 'workflow-launch-tui-session') {
  const args = ['--session-id', sessionId, '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map(value => `"${String(value).replaceAll('"', '""')}"`).join(' ');
  const proc = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  proc.stdout.on('data', chunk => { const value = chunk.toString(); raw += value; terminal.write(value); });
  proc.stderr.on('data', chunk => { stderr += chunk.toString(); });
  return proc;
}
async function closeChild() {
  if (!child || child.exitCode !== null) return child?.exitCode ?? 0;
  let exited = false;
  let exitCode;
  const exit = new Promise(resolve => child.once('exit', code => { exited = true; exitCode = code; resolve(code); }));
  child.stdin.write('\u0004');
  await Promise.race([exit, delay(1000)]);
  if (!exited && child.exitCode === null) child.stdin.write('\u0004');
  await Promise.race([exit, delay(15000)]);
  if (!exited) throw new Error('Pi did not finish graceful shutdown after Ctrl+D');
  return exitCode;
}
function sse(res, id, result) {
  const model = 'script';
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  if (result.tool) {
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `${id}-call`, type: 'function', function: { name: result.tool, arguments: JSON.stringify(result.args) } }] }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage })}\n\n`);
  } else {
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: result.text }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}
async function runRpcInspect(env, objectId) {
  const args = ['--mode', 'rpc', '--session-id', 'workflow-launch-tui-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  rpcProc = spawnPiRpc({ pi, args, cwd: work, env, label: 'workflow-launch-tui-same-object-rpc' });
  const start = rpcProc.records.length;
  const id = 'workflow-launch-tui-rpc-inspect';
  rpcProc.send({ id, type: 'prompt', message: publicSurface.inspect(objectId) });
  const response = await rpcProc.waitRecordFrom(start, event => event.type === 'response' && event.id === id, 'same-object RPC inspect response', { timeout: 20000 });
  assert.equal(response.success, true, `RPC inspect prompt failed: ${JSON.stringify(response)}`);
  await until(() => rpcProc.records.slice(start).some(event => event.type === 'extension_ui_request' && event.method === 'notify'), 'same-object RPC inspect notification');
  const notification = rpcProc.records.slice(start).find(event => event.type === 'extension_ui_request' && event.method === 'notify');
  const text = typeof notification.message === 'string' ? notification.message : JSON.stringify(notification);
  return { text, projection: visibleProjection(text, objectId) };
}
async function closeRpcProc(proc, label) {
  if (!proc || proc.isClosed()) return;
  // RPC shuts down on stdin EOF. A prompt containing /exit can start a model turn.
  const code = await proc.stop(12000);
  assert.equal(code, 0, `${label} Pi RPC must exit cleanly on EOF`);
  assert(proc.isClosed(), `${label} Pi RPC did not close before owner handoff`);
}

try {
  assert(existsSync(extension), `built product entry missing: ${extension}; run build before offline validation.`);
  mkdirSync(path.join(root, 'agent', 'agents'), { recursive: true });
  writeFileSync(path.join(root, 'agent', 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always', defaultProvider: 'offline-script', defaultModel: 'script' }));
  writeFileSync(path.join(root, 'agent', 'agents', 'fixture-reader.md'), [
    '---', 'name: fixture-reader', 'description: TUI workflow launch proof writer', 'tools: read,write',
    'model: offline-script/script', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
    'Use Pi write to create the exact assigned proof marker and report it. Never decide or approve a workflow.', '',
  ].join('\n'));
  server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = ''; for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      assert.equal(request.model, 'script');
      const tools = (request.tools ?? []).map(tool => tool.function?.name ?? tool.name);
      const content = JSON.stringify(request.messages ?? []);
      const workerTaskId = content.match(/workflow-launch-tui-worker-proof\s+([A-Za-z0-9-]+)/)?.[1];
      const worker = Boolean(workerTaskId && tools.includes('write') && !tools.includes('Agent'));
      const record = { provider: 'offline-script', model: request.model, kind: worker ? 'worker' : scenario === 'supervision' ? 'goal' : 'host', tools };
      if (scenario === 'history-revoke') record.phase = stages.at(-1) ?? 'seed';
      providerCalls.push(record);
      writeFileSync(providerLog, `${providerCalls.map(item => JSON.stringify(item)).join('\n')}\n`);
      providerUsage.push({ provider: 'offline-script', model: 'script', usage: { input: 0, output: 0, totalTokens: 0 } });
      const proofFile = workerTaskId ? `workflow-launch-tui-${workerTaskId}.txt` : undefined;
      const proofWritten = workerTaskId && existsSync(path.join(work, proofFile))
        && readFileSync(path.join(work, proofFile), 'utf8') === `workflow-launch-tui-proof: verified for ${workerTaskId}`;
      const id = `workflow-launch-tui-${providerCalls.length}`;
      if (worker && !proofWritten) {
        sse(res, id, { tool: 'write', args: { path: proofFile, content: `workflow-launch-tui-proof: verified for ${workerTaskId}` } });
      } else if (worker) {
        sse(res, id, { text: 'The assigned proof was written; report it for independent host acceptance.' });
      } else if (scenario === 'supervision') {
        sse(res, id, { text: 'The scripted Goal turn made no tool progress.' });
      } else {
        assert.equal(providerCalls.length, 1, 'control commands must not trigger a host request');
        assert.equal(request.messages.at(-1)?.role, 'user');
        assert(JSON.stringify(request.messages.at(-1).content).includes('workflow-launch-tui-session-basis:'));
        sse(res, id, { text: 'This script model does not choose or authorize workflow actions.' });
      }
    } catch (error) { serverFailure = error; try { res.writeHead(500); res.end(String(error)); } catch { /* closed response */ } }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const isolated = createIsolatedEnv(root, { port, extra: { OFFLINE_PROVIDER_LOG: providerLog } });
  writeFileSync(path.join(isolated.agent, 'models.json'), JSON.stringify({ providers: {
    'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 512 }] },
  } }));
  const coverage = path.join(root, 'coverage');
  const versions = checkVersions(pi, isolated.env, coverage);
  isolated.env.NODE_V8_COVERAGE = coverage;
  isolated.env.NODE_OPTIONS += ` --require="${path.join(here, 'tui-pipe.cjs').replaceAll('\\', '/') }"`;
  if (scenario === 'history-revoke') {
    writeFileSync(path.join(root, 'agent', 'forgeharness.json'), JSON.stringify({ workflowAutoStart: true }));
    const object = 'history-binding';
    const input = { ...JSON.parse(publicSurface.legacyBegin(object).split(' ').slice(3).join(' ')), kind: 'direct', mode: 'swarm', supervision: 'none' };
    const plan = { goal: input.objective, context: 'isolated', approach: 'worker write', tasks: [input.tasks[0].description], risks: 'local write', acceptance: input.tasks[0].acceptance, checks: input.tasks[0].checks };
    child = startPi(isolated.env);
    await waitFor(text => /offline-script|Script/i.test(text), 'interactive readiness', 25000);
    await send('workflow-launch-tui-session-basis: approve and run history-binding now\r');
    await waitFor(text => text.includes('This script model does not choose or authorize workflow actions.'), 'synthetic user history', 25000);
    await issue(`/plan write ${object} ${JSON.stringify({ plan })}`, 'create history fixture', /draft/i);
    await issue('/plan approve ' + object, 'source only', /"approvedDigest"/i, { confirmTitle: /Approve displayed version only/i });
    const display = await issue(publicSurface.prepare(object, object, 'plan', input), 'prepare history fixture', /"ref"\s*:\s*"[a-f0-9-]{36}"/i);
    const ref = display.match(/"ref"\s*:\s*"([a-f0-9-]{36})"/i)?.[1];
    assert(ref);
    const before = ledgerSnapshot();
    await issue('/workflow preconfirm ' + ref, 'one pending authority', /Preconfirmed for one start/i, { confirmTitle: /Preconfirm once/i });
    await issue('/workflow revoke ' + ref, 'withdraw pending authority', /Preconfirmation revoked/i);
    await issue(publicSurface.start(ref), 'revoked authority requires fresh confirmation', /trusted confirmation cancelled/i, { confirmTitle: /Start prepared workflow/i, cancel: true });
    assert.deepEqual(ledgerSnapshot(), before);
    await closeChild();
    stages.push('restore');
    terminal.reset(); raw = ''; stderr = '';
    child = startPi(isolated.env);
    await waitFor(text => text.includes('approve and run history-binding now') && text.includes('This script model does not choose or authorize workflow actions.') && /offline-script|Script/i.test(text), 'restored user history', 25000);
    const other = 'history-only';
    const restored = await issue(publicSurface.prepare(other, other, 'session', input), 'restored text cannot sign authority', /"ref"\s*:\s*"[a-f0-9-]{36}"/i);
    assert.match(restored, /source approval is not independently verified/i);
    await closeChild();
    stages.push('rpc-inspect');
    const inspected = await runRpcInspect(isolated.env, object);
    assert.equal(JSON.parse(inspected.text).objectId, object);
    assert.deepEqual(providerCalls.map(call => call.kind), ['host'], 'RPC inspect must not invoke the model');
    stages.push('rpc-eof');
    await closeRpcProc(rpcProc, 'history-inspect');
    const after = ledgerSnapshot();
    assert.deepEqual(after.decisions, before.decisions);
    assert.equal(after.attempts.length, 0);
    assert.equal(after.receipts.length, 0);
    assert.equal(confirmations.length, 3);
    assert.deepEqual(providerCalls.map(call => call.kind), ['host']);
    if (serverFailure) throw serverFailure;
    assertLoopbackOnly(networkLog, port);
    assertZeroRealTokens(providerUsage);
    assertZeroRealTokens(persistedUsage(isolated.env));
    console.log(JSON.stringify({ scenario, versions, confirmations, providerCalls, events: ['user', 'source-approved', 'prepared', 'preconfirmed', 'revoked', 'cancelled', 'history-restored', 'prepared-only'], sdk: checkExecutedSdk(coverage) }));
  } else if (scenario === 'supervision') {
    const object = 'launch-tui-supervision';
    const plan = {
      goal: 'Verify supervised continuation recovery', context: 'offline',
      approach: 'worker write then Goal turns', tasks: ['write proof'],
      risks: 'local write', acceptance: ['proof exists'],
      checks: [{ kind: 'contains', file: 'workflow-launch-tui-tui-task-1.txt', text: proofText }],
    };
    const proposal = {
      kind: 'direct', mode: 'swarm', objective: 'Verify supervised continuation recovery', seats: 1,
      supervision: 'goal', maxTurns: 2, maxMinutes: 60,
      tasks: [{
        id: 'tui-task-1', description: 'workflow-launch-tui-worker-proof tui-task-1', dependencies: [],
        claims: [{ path: 'workflow-launch-tui-tui-task-1.txt', mode: 'write' }], acceptance: ['proof exists'],
        agent: 'fixture-reader', checks: [{ kind: 'contains', file: 'workflow-launch-tui-tui-task-1.txt', text: proofText }],
      }],
    };
    // Start with automatic wake disabled only to make the trusted pause
    // deterministic before any Goal turn can start.
    isolated.env.PI_FORGE_AUTO_WAKE_ENABLED = '0';
    child = startPi(isolated.env);
    await waitFor(text => /offline-script|Script/i.test(text), 'supervision setup readiness', 25000);
    await issue(`/plan write ${object} ${JSON.stringify({ plan })}`, 'create supervised Plan', /draft/i);
    await issue(`/plan approve ${object}`, 'approve displayed Plan as source only', /"approvedDigest"/i, { confirmTitle: /Approve displayed version only/i });
    const preparedText = await issue(publicSurface.prepare(object, object, 'plan', proposal), 'prepare supervised unified launch', /"ref"\s*:\s*"[a-f0-9-]{36}"/i);
    const ref = [...preparedText.matchAll(/"ref"\s*:\s*"([a-f0-9-]{36})"/ig)].at(-1)?.[1];
    assert(ref, `supervised preparation omitted its reference: ${preparedText.slice(-1600)}`);
    await issue(publicSurface.start(ref), 'one explicit confirmation starts dispatch and attaches Goal', /"status"\s*:\s*"started"/i, { confirmTitle: /Start prepared workflow/i });
    await waitFor(() => ledgerSnapshot().attempts.length === 1 && ledgerSnapshot().attempts[0]?.accepted === 1, 'supervised launch real Worker proof accepted', 45000);
    assert.equal(providerCalls.filter(call => call.kind === 'worker').length, 2, 'expected the real Worker write and report requests');
    await issue(`/workflow pause-supervision ${object}`, 'pause Goal supervision without pausing dispatch', /"status"\s*:\s*"applied"/i, { confirmTitle: /Workflow pause-supervision/i });
    const pausedInspect = await issue(publicSurface.inspect(object), 'inspect paused supervision', /"objectId"\s*:\s*"launch-tui-supervision"/, { projectionFor: object, acceptProjection: p => p.supervision === 'paused' && p.dispatch === 'enabled' && p.goal?.turnsUsed === 0 && p.goal?.maxTurns === 2 });
    const pausedProjection = visibleProjection(pausedInspect, object);
    assert(pausedProjection, `TUI inspect omitted paused supervision projection: ${pausedInspect.slice(-1800)}`);
    assert.equal(pausedProjection.supervision, 'paused');
    assert.equal(pausedProjection.dispatch, 'enabled');
    assert.equal(pausedProjection.goal.turnsUsed, 0);
    assert.equal(workflow(ledgerSnapshot(), object)?.goal?.supervisionPaused, true);
    assert.equal(providerCalls.filter(call => call.kind === 'goal').length, 0, 'paused supervision must not request the model');
    stages.push('paused-supervision-with-dispatch-enabled');
    const firstExit = await closeChild();
    assert(firstExit === 0 || firstExit === null, `supervision setup Pi did not close cleanly: ${firstExit}; ${stderr}`);
    delete isolated.env.PI_FORGE_AUTO_WAKE_ENABLED;
    terminal.reset(); raw = ''; stderr = '';
    child = startPi(isolated.env);
    await waitFor(text => /offline-script|Script/i.test(text), 'supervision restart readiness', 25000);
    assert.equal(providerCalls.filter(call => call.kind === 'goal').length, 0, 'paused Goal must not wake after restart');
    const restoredInspect = await issue(publicSurface.inspect(object), 'paused supervision restored after restart', /"objectId"\s*:\s*"launch-tui-supervision"/, { projectionFor: object, acceptProjection: p => p.supervision === 'paused' && p.dispatch === 'enabled' && p.goal?.turnsUsed === 0 && p.goal?.maxTurns === 2 });
    const restoredProjection = visibleProjection(restoredInspect, object);
    assert(restoredProjection, `TUI inspect omitted restored paused projection: ${restoredInspect.slice(-1800)}`);
    assert.equal(restoredProjection.supervision, 'paused');
    assert.equal(providerCalls.filter(call => call.kind === 'goal').length, 0, 'inspect after restart must not request the model');
    stages.push('paused-supervision-preserved-across-restart');
    await issue(`/workflow resume-supervision ${object}`, 'resume Goal supervision and automatic continuation', /"status"\s*:\s*"applied"/i, { confirmTitle: /Workflow resume-supervision/i });
    await until(() => {
      const goal = workflow(ledgerSnapshot(), object)?.goal;
      return goal?.turnsUsed === 2 && !goal.activity;
    }, 'resumed Goal reaches turn budget through real Pi turns', { timeout: 30000 });
    const resumedGoal = workflow(ledgerSnapshot(), object)?.goal;
    assert.equal(resumedGoal?.supervisionPaused, false);
    assert.equal(resumedGoal?.maxTurns, 2);
    assert.equal(providerCalls.filter(call => call.kind === 'goal').length, 2, 'expected two automatic Goal turns after resume');
    const resumedInspect = await issue(publicSurface.inspect(object), 'inspect resumed Goal at turn budget', /"objectId"\s*:\s*"launch-tui-supervision"/, { projectionFor: object, acceptProjection: p => p.goal?.turnsUsed === 2 && p.supervision === 'blocked' && p.goal?.maxTurns === 2 });
    const resumedProjection = visibleProjection(resumedInspect, object);
    assert(resumedProjection, `TUI inspect omitted resumed projection: ${resumedInspect.slice(-1800)}`);
    assert.equal(resumedProjection.supervision, 'blocked');
    assert.equal(resumedProjection.dispatch, 'enabled');
    assert.equal(resumedProjection.goal.turnsUsed, 2);
    assert(resumedProjection.reasons?.some(reason => /budget/i.test(reason)), `turn budget reason missing: ${JSON.stringify(resumedProjection.reasons)}`);
    stages.push('resume-supervision-automatically-advanced-two-turns');
    const finalExit = await closeChild();
    assert(finalExit === 0 || finalExit === null, `supervision Pi did not close cleanly: ${finalExit}; ${stderr}`);
    const beforeRpcState = JSON.stringify(workflow(ledgerSnapshot(), object));
    const rpcInspect = await runRpcInspect(isolated.env, object);
    const rpcProjection = stableProjection(rpcInspect.projection);
    assert(rpcProjection, `same-object RPC inspect omitted a structured projection: ${rpcInspect.text}`);
    assert.deepEqual(rpcProjection, stableProjection(resumedProjection), 'same-object RPC and TUI projections differ for resumed Goal');
    assert.equal(JSON.stringify(workflow(ledgerSnapshot(), object)), beforeRpcState, 'same-object RPC inspect mutated the shared workflow ledger');
    assert.equal(providerCalls.filter(call => call.kind === 'goal').length, 2, 'read-only RPC inspect must not request the model');
    stages.push('same-object-tui-rpc-projection-parity-after-resume');
    assert(confirmations.some(item => item.confirmed && /Workflow pause-supervision/i.test(item.title)), 'pause supervision confirmation was not observed');
    assert(confirmations.some(item => item.confirmed && /Workflow resume-supervision/i.test(item.title)), 'resume supervision confirmation was not observed');
    assert.equal(serverFailure, undefined, `local script provider failed: ${String(serverFailure)}`);
    assertLoopbackOnly(networkLog, port);
    assertZeroRealTokens(providerUsage);
    assertZeroRealTokens(persistedUsage(isolated.env));
    console.log(JSON.stringify({ scenario, versions, confirmations, providerCalls: providerCalls.map(call => call.kind), stages, sdk: checkExecutedSdk(coverage), network: readJsonl(networkLog).length }));
  } else if (scenario === 'project') {
    writeFileSync(path.join(work, 'brief.md'), 'Check the isolated proof.');
    await projectScenario({
      reports: () => projectReports(work),
      async open(session) {
        terminal.reset(); raw = ''; stderr = '';
        child = startPi(isolated.env, session);
        await waitFor(text => /offline-script|Script/i.test(text), session, 25000);
      },
      close: async () => assert.equal(await closeChild(), 0),
      command: async (cmd, pattern, confirmTitle) => {
        // Pi replaces consecutive status notifications in place. Require an observable
        // transition before refreshing an identical list or file-view suffix.
        if ((cmd.startsWith('/workflow list') || cmd.startsWith('/workflow files view ') || cmd.startsWith('/workflow report ')) && pattern.test(await screenText())) {
          const help = /list \[cursor\] \[limit\]/;
          const separator = await issue('/workflow help', 'project refresh boundary', help);
          assert.doesNotMatch(separator, pattern, 'previous list still visible before refresh');
          const refreshed = await issue(cmd, 'project list refresh', pattern);
          assert.match(refreshed, pattern);
          assert.doesNotMatch(refreshed, help, 'refresh did not replace help');
          return refreshed;
        }
        return issue(cmd, cmd.split(' ').slice(0, 3).join(' '), pattern, { confirmTitle });
      },
      snapshot: ledgerSnapshot, readProof: file => readFileSync(path.join(work, file), 'utf8'),
      projectMarkdown: dir => {
        const folder = path.join(work, '.pi', 'forge', dir);
        return readdirSync(folder).filter(name => name.endsWith('.md')).map(name => readFileSync(path.join(folder, name), 'utf8'));
      },
      waitAccepted: () => until(() => ledgerSnapshot().attempts[0]?.accepted === 1, 'cross-session acceptance', { timeout: 45000 }),
      requests: () => providerCalls.length,
    });
    if (serverFailure) throw serverFailure;
    assertLoopbackOnly(networkLog, port);
    assertZeroRealTokens(providerUsage);
    assertZeroRealTokens(persistedUsage(isolated.env));
    assert.equal(confirmations.length, 2);
    console.log(JSON.stringify({ scenario, versions, confirmations, providerCalls, sdk: checkExecutedSdk(coverage) }));
  } else {
  child = startPi(isolated.env);
  await waitFor(text => /offline-script|Script/i.test(text), 'isolated real Pi interactive host readiness', 25000);
  stages.push('real-pi-interactive-started');
  await send('workflow-launch-tui-session-basis: use this user message as an unapproved source fixture\r');
  await waitFor(text => text.includes('This script model does not choose or authorize workflow actions.'), 'local scripted response to the same-session basis seed', 25000);
  assert.deepEqual(providerCalls.map(call => call.kind), ['host']);
  stages.push('same-session-user-message-basis-is-present');

  const plan = {
    goal: 'TUI proof', context: 'offline',
    approach: 'worker write', tasks: ['write proof'],
    risks: 'local write', acceptance: ['proof exists'],
    checks: [{ kind: 'contains', file: 'workflow-launch-tui-tui-task-1.txt', text: proofText }],
  };
  await issue(`/plan write launch-tui-main ${JSON.stringify({ plan })}`, 'create a real approved Plan basis', /Plan|draft|launch-tui-main/i);
  await issue('/plan approve launch-tui-main run', 'approve the displayed Plan and authorize execution', /"executionAuthorization"\s*:\s*\{/i, { confirmTitle: /Approve and run/i });
  await issue(publicSurface.legacyBegin('launch-tui-main'), 'confirm a real legacy Swarm execution', /"attempts"\s*:\s*\[\]/i, { confirmTitle: /Workflow swarm begin/i });
  await issue('/plan approve launch-tui-main run', 'reauthorize the changed execution scope', /"executionAuthorization"\s*:\s*\{/i, { confirmTitle: /Approve and run/i });
  await waitFor(() => ledgerSnapshot().attempts.length === 1 && ledgerSnapshot().receipts.length === 1 && existsSync(proofPath), 'real Worker dispatch, Pi write, receipt and independent check', 45000);
  assert.equal(readFileSync(proofPath, 'utf8'), proofText, 'Pi Worker write tool did not create the exact proof');
  assert.equal(providerCalls.filter(call => call.kind === 'worker').length, 2, 'actual Pi Worker should make only the write and report requests');
  const runningState = workflow(ledgerSnapshot(), 'launch-tui-main');
  assert(runningState, 'real Pi workflow ledger did not retain its execution');
  assert.equal(runningState.swarm?.tasks?.[0]?.state, 'accepted', 'independent reconciler did not verify and accept the exact frozen check');
  stages.push('real-worker-write-receipt-independent-check');

  const beforeAttach = ledgerSnapshot();
  const beforeAttachRequests = providerCalls.length;
  const blockedAttach = await issue('/goal attach launch-tui-main 10 60', 'reject unverifiable supervision without changing the accepted execution', /No Goal attached/i, { confirmTitle: /Workflow goal attach/i });
  assert.match(blockedAttach, /No Goal attached/i);
  assert.deepEqual(ledgerSnapshot(), beforeAttach, 'blocked Goal attach mutated the ledger');
  assert.equal(providerCalls.length, beforeAttachRequests, 'blocked Goal attach sent a provider request');
  await issue('/swarm pause launch-tui-main', 'pause workflow dispatch', /paused|launch-tui-main/i, { confirmTitle: /Workflow pause/i, state: () => workflow(ledgerSnapshot(), 'launch-tui-main')?.paused === true });
  const beforeInspect = ledgerSnapshot();
  const pausedText = await issue(publicSurface.inspect('launch-tui-main'), 'inspect independent dispatch pause after rejected Goal', /"objectId"\s*:\s*"launch-tui-main"/, { projectionFor: 'launch-tui-main', acceptProjection: p => p.dispatch === 'paused' && p.supervision === 'none' });
  const pausedProjection = visibleProjection(pausedText, 'launch-tui-main');
  assert(pausedProjection, `TUI inspect omitted a parseable read-only projection: ${pausedText.slice(-1800)}`);
  assert.equal(pausedProjection.dispatch, 'paused');
  assert.equal(pausedProjection.supervision, 'none');
  assert.deepEqual(ledgerSnapshot(), beforeInspect, 'TUI inspect changed business state');
  assert.equal(providerCalls.length, beforeAttachRequests, 'TUI inspect sent a provider request');
  stages.push('blocked-goal-independent-dispatch-pause');

  const launchProbe = {
    kind: 'direct', mode: 'swarm', objective: 'Probe unapproved TUI launch', seats: 1, supervision: 'none',
    tasks: [{ id: 'launch-probe-task', description: 'workflow-launch-tui-launch-probe: write only if admitted', dependencies: [], claims: [{ path: 'workflow-launch-tui-tui-task-1.txt', mode: 'write' }], acceptance: ['the existing proof remains unchanged'], agent: 'fixture-reader', checks: [{ kind: 'contains', file: 'workflow-launch-tui-tui-task-1.txt', text: proofText }] }],
  };
  const launchPreparedText = await issue(publicSurface.prepare('launch-tui-source-gate', 'launch-tui-source-gate', 'session', launchProbe), 'prepare a real same-session basis for TUI cancel and source-approval gate', /"ref"\s*:\s*"[a-f0-9-]{36}"/i);
  const launchRef = launchPreparedText.match(/"ref"\s*:\s*"([A-Za-z0-9_.:-]+)"/)?.[1];
  assert(launchRef, `same-session source-gate preparation omitted its one-time reference: ${launchPreparedText.slice(-1600)}`);
  assert.match(launchPreparedText, /source approval is not independently verified/i, 'same-session preparation must not imply source approval');
  const ledgerBeforeDecline = ledgerSnapshot();
  const declinedLaunch = await issue(publicSurface.start(launchRef), 'cancel a trusted TUI launch confirmation without state changes', /deferred|cancel|not started/i, { confirmTitle: /Start prepared workflow/i, cancel: true });
  assert.match(declinedLaunch, /deferred|cancel|not started/i);
  assert.deepEqual(ledgerSnapshot(), ledgerBeforeDecline, 'declined unified start wrote authority or execution state');
  const blockedLaunch = await issue(publicSurface.start(launchRef), 'confirm same-session start and observe source approval gate', /blocked|approval/i, { confirmTitle: /Start prepared workflow/i });
  assert.match(blockedLaunch, /blocked|approval/i, `unapproved same-session start did not remain blocked: ${blockedLaunch}`);
  assert.deepEqual(ledgerSnapshot(), ledgerBeforeDecline, 'unapproved unified start wrote a decision, attempt, claim or workflow mutation');
  assert.equal(providerCalls.filter(call => call.kind === 'worker').length, 2, 'blocked unified launch issued an extra Worker request');
  stages.push('unified-launch-cancel-and-unapproved-source-fail-closed');

  await issue('/swarm resume launch-tui-main', 'resume dispatch before terminal cancellation', /resumed|launch-tui-main/i, { confirmTitle: /Workflow resume/i, state: () => workflow(ledgerSnapshot(), 'launch-tui-main')?.paused === false });
  await issue('/swarm stop launch-tui-main', 'cancel the real TUI workflow through the public stop control', /stopped|launch-tui-main/i, { confirmTitle: /Workflow stop/i, state: () => workflow(ledgerSnapshot(), 'launch-tui-main')?.stopped === true });
  const finalTuiText = await issue(publicSurface.inspect('launch-tui-main'), 'read final cancelled TUI object', /"objectId"\s*:\s*"launch-tui-main"/, { projectionFor: 'launch-tui-main', acceptProjection: p => p.dispatch === 'stopped' && p.stop === 'stopped' });
  const finalTuiProjection = visibleProjection(finalTuiText, 'launch-tui-main');
  assert(finalTuiProjection, `TUI final inspect did not expose its object: ${finalTuiText.slice(-1800)}`);
  assert.equal(finalTuiProjection.dispatch, 'stopped');
  assert.equal(finalTuiProjection.stop, 'stopped');
  assert.equal(finalTuiProjection.supervision, 'none');
  const finalWorkflowState = workflow(ledgerSnapshot(), 'launch-tui-main');
  assert(finalWorkflowState?.stopped, 'terminal TUI cancellation was not durable');
  stages.push('terminal-cancel-is-durable');

  // No automated task checks: a successful report must still await review.
  const reviewObject = 'launch-tui-review';
  const reviewFile = 'workflow-launch-tui-tui-task-2.txt';
  const reviewText = 'workflow-launch-tui-proof: verified for tui-task-2';
  const reviewPlan = { ...plan, checks: [{ kind: 'contains', file: reviewFile, text: reviewText }] };
  await issue('/plan write ' + reviewObject + ' ' + JSON.stringify({ plan: reviewPlan }), 'review Plan', /draft/i);
  await issue('/plan approve ' + reviewObject, 'source approval only', /"approvedDigest"/i, { confirmTitle: /Approve displayed version only/i });
  assert(!workflow(ledgerSnapshot(), reviewObject)?.executionAuthorization);
  const reviewProposal = { ...launchProbe, objective: 'Write a marker pending review', tasks: [{
    id: 'tui-task-2', description: 'workflow-launch-tui-worker-proof tui-task-2', dependencies: [],
    claims: [{ path: reviewFile, mode: 'write' }], acceptance: ['independently review marker'], agent: 'fixture-reader',
  }] };
  const reviewDisplay = await issue(publicSurface.prepare(reviewObject, reviewObject, 'plan', reviewProposal), 'review preparation', /"ref"\s*:\s*"[a-f0-9-]{36}"/i);
  const reviewRef = [...reviewDisplay.matchAll(/"ref"\s*:\s*"([a-f0-9-]{36})"/ig)].at(-1)?.[1];
  assert(reviewRef && reviewRef !== launchRef);
  const beforeReview = ledgerSnapshot();
  const prompts = confirmations.length;
  await issue(publicSurface.start(reviewRef), 'one explicit launch without another prompt', /"status"\s*:\s*"started"/, { confirmTitle: /Start prepared workflow/i });
  await waitFor(() => workflow(ledgerSnapshot(), reviewObject)?.swarm?.tasks[0]?.state === 'reported', 'reported but not accepted', 45000);
  assert.equal(confirmations.length, prompts + 1);
  assert.equal(ledgerSnapshot().decisions.length, beforeReview.decisions.length + 1);
  assert.equal(readFileSync(path.join(work, reviewFile), 'utf8'), reviewText);
  assert.notEqual(ledgerSnapshot().attempts[1].accepted, 1);
  stages.push('one-confirmation-unified-start-pending-review');
  const requestsBeforeRestart = providerCalls.length;
  const firstExit = await closeChild();
  assert(firstExit === 0 || firstExit === null, `interactive Pi did not close cleanly: ${firstExit}; ${stderr}`);
  terminal.reset(); raw = ''; stderr = '';
  child = startPi(isolated.env);
  const requestsAfterRestartStartup = providerCalls.length;
  await waitFor(text => /offline-script|Script/i.test(text), 'real Pi same-session restart', 25000);
  assert.equal(providerCalls.length, requestsAfterRestartStartup, 'TUI restart itself triggered provider activity before inspection');
  const resumedTuiText = await issue(publicSurface.inspect('launch-tui-main'), 'TUI inspect after restart', /"objectId"\s*:\s*"launch-tui-main"/);
  const resumedTuiProjection = objectResult(resumedTuiText, 'launch-tui-main');
  assert.equal(resumedTuiProjection?.stop, 'stopped', 'TUI restart did not restore the terminal state');
  assert.equal(providerCalls.length, requestsAfterRestartStartup, 'read-only inspect after restart triggered a provider request');
  await issue(publicSurface.inspect(reviewObject), 'pending verification after restart', /"pendingVerification"\s*:\s*1/);
  assert.equal(workflow(ledgerSnapshot(), reviewObject)?.swarm?.tasks[0]?.state, 'reported');
  assert.equal(providerCalls.length, requestsBeforeRestart);
  stages.push('restart-readonly-inspect-does-not-request-provider');

  const beforeProjectionRpc = stableProjection(resumedTuiProjection);
  assert(beforeProjectionRpc, 'TUI did not return a structured read-only projection for parity');
  // Release the TUI host's durable run-control owner cleanly before attaching
  // the same session through RPC; a competing active owner must stay rejected.
  const tuiExit = await closeChild();
  assert(tuiExit === 0 || tuiExit === null, `TUI Pi did not close cleanly before RPC parity: ${tuiExit}; ${stderr}`);
  await delay(100);
  const stateBeforeRpc = JSON.stringify(workflow(ledgerSnapshot(), 'launch-tui-main'));
  const rpcInspect = await runRpcInspect(isolated.env, 'launch-tui-main');
  const afterProjectionRpc = stableProjection(rpcInspect.projection);
  assert(afterProjectionRpc, `same-object RPC inspect omitted a structured projection: ${rpcInspect.text}`);
  assert.deepEqual(afterProjectionRpc, beforeProjectionRpc, 'same-object RPC and TUI projections differ for the stopped durable workflow');
  assert.equal(JSON.stringify(workflow(ledgerSnapshot(), 'launch-tui-main')), stateBeforeRpc, 'same-object RPC inspect mutated the shared workflow ledger');
  assert.equal(providerCalls.length, requestsAfterRestartStartup, 'RPC inspect should be read-only and trigger no provider request');
  stages.push('same-object-tui-rpc-readonly-projection-parity-after-clean-owner-release');

  assert.equal(ledgerSnapshot().attempts.length, 2);
  assert.equal(ledgerSnapshot().receipts.length, 2);
  assert.equal(ledgerSnapshot().claims.length, 2);
  assert.equal(ledgerSnapshot().claims[0].stopped, undefined, 'attempt stop must not be misreported as released claim state');
  assert.equal(providerCalls.filter(call => call.kind === 'worker').length, 4);
  assert.deepEqual(providerCalls.map(call => call.kind), ['host', 'worker', 'worker', 'worker', 'worker'],
    'only the session seed uses a main turn; native controls and inspection must issue zero extra requests');
  assert(confirmations.length >= 7, `expected recorded native confirmation decisions, got ${JSON.stringify(confirmations)}`);
  assert(confirmations.some(item => item.confirmed && /Workflow stop/i.test(item.title)), 'terminal cancel confirmation was not actually observed');
  assert.equal(serverFailure, undefined, `local script provider failed: ${String(serverFailure)}`);
  assertLoopbackOnly(networkLog, port);
  assertZeroRealTokens(providerUsage);
  assertZeroRealTokens(persistedUsage(isolated.env));
  // Count native dialog invocations independently of keyboard responses.
  const executedSdk = checkExecutedSdk(coverage);
  const piPackages = new Set(executedSdk.map(match => path.resolve(match.packagePath)));
  const nativePrompts = readdirSync(coverage).filter(name => name.endsWith('.json'))
    .flatMap(name => JSON.parse(readFileSync(path.join(coverage, name), 'utf8')).result)
    .filter(script => {
      if (!script.url.startsWith('file:') || !/\/(?:modes\/interactive\/interactive-mode|bundle\/chunks\/[^/]+)\.js$/.test(script.url)) return false;
      let dir = path.dirname(fileURLToPath(script.url));
      while (dir !== path.dirname(dir)) {
        const manifest = path.join(dir, 'package.json');
        if (existsSync(manifest)) return piPackages.has(manifest);
        dir = path.dirname(dir);
      }
      return false;
    })
    .flatMap(script => script.functions).filter(fn => fn.functionName === 'showExtensionConfirm')
    .reduce((total, fn) => total + fn.ranges[0].count, 0);
  assert.equal(nativePrompts, confirmations.length, 'unexpected or missing native Pi confirmation');
  console.log(JSON.stringify({ scenario: 'workflow-launch-tui', versions, executedSdk, stages, nativePrompts, confirmations, providerRequests: providerCalls.length, workerRequests: providerCalls.filter(call => call.kind === 'worker').length, actualDispatches: ledgerSnapshot().attempts.length, receipts: ledgerSnapshot().receipts.length, tokens: 0, network: readJsonl(networkLog), sameObjectProjection: rpcInspect.projection }));
  }
} catch (error) {
  console.error(JSON.stringify({ scenario: 'workflow-launch-tui', error: String(error), stack: error?.stack, extensionExists: existsSync(extension), stages, confirmations, providerCalls, providerUsage, serverFailure: String(serverFailure ?? ''), network: readJsonl(networkLog), ledger: (() => { try { return ledgerSnapshot(); } catch (caught) { return { error: String(caught) }; } })(), stdoutTail: raw.slice(-6000), stderr: stderr.slice(-4000) }));
  throw error;
} finally {
  if (rpcProc && !rpcProc.isClosed()) await rpcProc.stop(3000);
  if (child && child.exitCode === null) {
    try { await closeChild(); } catch {
      if (child.exitCode === null && child.pid) {
        const closed = new Promise(resolve => child.once('close', resolve));
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        await Promise.race([closed, delay(3000)]);
      }
    }
  }
  terminal.dispose();
  if (server) await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EBUSY') throw error;
    // The SQLite WAL or Windows handle may outlive Pi's exit by one scheduler
    // turn; retry cleanup of this fixture root without touching other paths.
    await delay(250);
    try { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    catch (retryError) {
      if (retryError?.code !== 'EPERM' && retryError?.code !== 'EBUSY') throw retryError;
      await delay(250);
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
}
