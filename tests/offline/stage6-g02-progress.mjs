import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions, checkExecutedSdk } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage6-g02-'));
const agent = path.join(root, 'agent'), work = path.join(root, 'work');
mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work);
writeFileSync(path.join(work, 'proof.txt'), 'initial');
writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Stage6 G02 reader\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl'), dbPath = path.join(root, 'forge', 'ledger.sqlite');
const requests = [], timeline = [], records = []; let stderr = '', serverError, sequence = 0, child, buffer = '';
const mark = (type, extra = {}) => timeline.push({ n: ++sequence, type, ...extra });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const gates = new Map();
function gate(key) { if (!gates.has(key)) { let resolve; const promise = new Promise(r => { resolve = r; }); gates.set(key, { promise, resolve }); } return gates.get(key); }
const release = key => gate(key).resolve();
function lastUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') {
    const c = messages[i].content;
    return typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p?.text ?? '').join('') : '';
  }
  return '';
}
function countCalls(messages, name, argNeedle) {
  let count = 0;
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const call of m.tool_calls) {
      if (call.function?.name !== name) continue;
      if (argNeedle && !String(call.function?.arguments ?? '').includes(argNeedle)) continue;
      count++;
    }
  }
  return count;
}
function agentIds(messages) {
  const ids = [];
  for (const m of messages) if (m.role === 'tool') {
    const text = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    for (const match of text.matchAll(/Agent ID: ([a-zA-Z0-9_-]+)/g)) ids.push(match[1]);
  }
  return ids;
}
function toolHas(messages, needle) {
  return messages.some(m => m.role === 'tool' && JSON.stringify(m).includes(needle));
}
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const c of req) body += c;
    const request = JSON.parse(body); requests.push(request); assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name), messages = request.messages || [];
    const parent = tools.includes('Agent'); let response;
    if (parent) {
      const last = lastUser(messages);
      const bodyText = JSON.stringify(messages);
      const ids = agentIds(messages);
      if (last.includes('Continuation event: activate:g02-budget:')) response = { text: 'budget-activated' };
      else if (last.includes('Continuation event: activate:g02:')) response = { text: 'activation-done' };
      else if (last === 'ROUND-ONE') {
        if (countCalls(messages, 'Agent', 'g02-task-1') === 0) response = { tool: 'Agent', args: { prompt: 'g02-task-1', description: 'G02 task one', subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } };
        else response = { text: 'round-one-settled' };
      } else if (last === 'ROUND-TWO') {
        if (countCalls(messages, 'Agent', 'g02-task-2') === 0) response = { tool: 'Agent', args: { prompt: 'g02-task-2', description: 'G02 task two', subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } };
        else response = { text: 'round-two-settled' };
      } else if (last === 'REPEAT-READ') {
        if (countCalls(messages, 'get_subagent_result', ids[1] ?? 'missing') === 0) response = { tool: 'get_subagent_result', args: { agent_id: ids[1], wait: true } };
        else response = { text: 'repeat-read-settled' };
      } else if (last === 'WRITE-ONE') {
        if (countCalls(messages, 'write', 'write-one') === 0) response = { tool: 'write', args: { path: path.join(work, 'proof.txt'), content: 'write-one' } };
        else if (countCalls(messages, 'Agent', 'g02-task-3') === 0) response = { tool: 'Agent', args: { prompt: 'g02-task-3', description: 'G02 task three', subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } };
        else response = { text: 'write-one-settled' };
      } else if (bodyText.includes('Background worker results are ready')) {
        let picked = false;
        for (let i = 0; i < ids.length; i++) {
          if (!toolHas(messages, `worker-result-${i + 1}`)) { response = { tool: 'get_subagent_result', args: { agent_id: ids[i], wait: true } }; picked = true; break; }
        }
        if (!picked) response = { text: toolHas(messages, 'worker-result-3') ? 'wake-three-done' : toolHas(messages, 'worker-result-2') ? 'wake-two-done' : toolHas(messages, 'worker-result-1') ? 'wake-one-done' : 'wake-fallback' };
      } else response = { text: 'parent-idle' };
      mark('parent-request', { last: last.slice(0, 100) });
    } else {
      assert(tools.includes('read'), `worker missing read: ${tools}`);
      assert(!tools.some(t => ['Agent', 'get_subagent_result', 'write'].includes(t)), `unsafe worker tools: ${tools}`);
      const input = JSON.stringify(messages);
      const n = /g02-task-(\d)/.exec(input)?.[1];
      assert(n, 'worker missing task marker');
      mark(`worker-${n}-request`);
      await gate(`worker-${n}`).promise;
      mark(`worker-${n}-response`);
      response = { text: `worker-result-${n}` };
    }
    const delta = response.tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] } : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`); res.end('data: [DONE]\n\n');
  } catch (e) { serverError = e; mark('server-error', { error: String(e) }); if (!res.headersSent) res.writeHead(500); res.end(String(e)); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r)); const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port), NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const send = o => child.stdin.write(JSON.stringify(o) + '\n');
const snapshot = () => {
  if (!existsSync(dbPath)) return { wakes: [], receipts: [], workflows: [] };
  for (let i = 0; i < 8; i++) try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=500');
      const rows = Object.fromEntries(['wakes', 'receipts', 'workflows', 'attempts'].map(t => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
      rows.states = rows.workflows.map(r => JSON.parse(r.state));
      return rows;
    } finally { db.close(); }
  } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); }
  return { wakes: [], receipts: [], workflows: [], attempts: [], states: [] };
};
const stateOf = object => snapshot().states.find(s => s.object === object);
const wait = async (fn, what, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (serverError) throw serverError; const v = fn(); if (v) return v; if (child?.exitCode !== null && child?.exitCode !== undefined) throw new Error(`Pi exited during ${what}: ${stderr}`); await sleep(40); } throw new Error(`timeout waiting for ${what}; stderr=${stderr.slice(-1200)}`); };
const settles = () => timeline.filter(e => e.type === 'agent-settled').length;
async function waitSettle(after, what = 'agent settle') { const target = settles() + after; await wait(() => settles() >= target, what); return target; }
async function rpc(id, message) {
  const from = records.length; send({ id, type: 'prompt', message });
  return wait(() => { const r = records.slice(from).find(e => e.type === 'response' && e.id === id); if (r) { if (!r.success) throw new Error(`${id} rejected: ${JSON.stringify(r)}`); return r; } return undefined; }, `response ${id}`);
}
let outcome;
try {
  const coverage = path.join(root, 'coverage'); const versions = checkVersions(pi, env, coverage); env.NODE_V8_COVERAGE = coverage;
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  child.stderr.on('data', c => { stderr += c; });
  child.stdout.on('data', c => { buffer += c; let n; while ((n = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue; try {
    const e = JSON.parse(line); records.push(e);
    if (e.type === 'extension_ui_request' && e.method === 'confirm') send({ type: 'extension_ui_response', id: e.id, confirmed: true });
    if (e.type === 'message_end' && e.message?.customType === 'forge-wake') mark('forge-wake', { wakeId: e.message.details?.wakeId });
    if (e.type === 'agent_settled') mark('agent-settled', { aborted: e.aborted });
  } catch (error) { serverError = error; } } });

  await rpc('goal-write', '/goal write g02 {"description":"G02 progress","checks":[{"kind":"contains","file":"proof.txt","text":"write-one"}],"maxTurns":20}');
  const beforeActivate = settles();
  await rpc('goal-approve', '/goal approve g02');
  await wait(() => settles() > beforeActivate, 'activation wake settle');
  await wait(() => stateOf('g02')?.goal?.turnsUsed >= 1, 'turn accounting after activation');

  let before = settles();
  await rpc('round-one', 'ROUND-ONE');
  await wait(() => timeline.some(e => e.type === 'worker-1-request'), 'worker 1 request');
  await wait(() => settles() > before, 'round one settle');
  const turnsWhileWaiting = stateOf('g02').goal.turnsUsed, requestsWhileWaiting = requests.length;
  await sleep(500);
  assert.equal(stateOf('g02').goal.turnsUsed, turnsWhileWaiting, 'waiting worker created main turns');
  assert.equal(requests.length, requestsWhileWaiting, 'waiting worker created main requests');
  before = settles(); release('worker-1');
  await wait(() => snapshot().receipts.length === 1, 'receipt 1 persisted');
  await wait(() => settles() > before, 'receipt 1 wake settle');
  let st = await wait(() => { const s = stateOf('g02'); return s?.goal?.turnsUsed >= 1 && s.goal.noProgress === 0 ? s : undefined; }, 'noProgress reset after receipt 1');
  assert.equal(snapshot().receipts[0].consumed, 1);

  before = settles();
  await rpc('round-two', 'ROUND-TWO');
  await wait(() => timeline.some(e => e.type === 'worker-2-request'), 'worker 2 request');
  await wait(() => settles() > before, 'round two settle');
  before = settles(); release('worker-2');
  await wait(() => snapshot().receipts.length === 2, 'receipt 2 persisted');
  await wait(() => settles() > before, 'receipt 2 wake settle');
  st = await wait(() => { const s = stateOf('g02'); return s?.goal?.progressEventIds?.filter(id => id.includes('receipt:g02:')).length >= 2 && s.goal.noProgress === 0 ? s : undefined; }, 'two distinct receipts counted without stall');
  const receiptEvents = st.goal.progressEventIds.filter(id => id.includes('receipt:g02:'));
  assert.equal(new Set(receiptEvents).size, receiptEvents.length);
  assert(snapshot().receipts.every(r => r.consumed === 1));

  before = settles(); const wakesBeforeRepeat = snapshot().wakes.length;
  await rpc('repeat-read', 'REPEAT-READ');
  await wait(() => settles() > before, 'repeated read settle');
  st = await wait(() => stateOf('g02')?.goal?.noProgress === 1 ? stateOf('g02') : undefined, 'repeated read is not progress');
  assert.equal(snapshot().receipts.length, 2);
  assert.equal(snapshot().wakes.length, wakesBeforeRepeat, 'repeated read created a wake');

  before = settles();
  await rpc('write-one', 'WRITE-ONE');
  await wait(() => timeline.some(e => e.type === 'worker-3-request'), 'worker 3 request');
  await wait(() => settles() > before, 'unrelated write settle');
  assert.equal(readFileSync(path.join(work, 'proof.txt'), 'utf8'), 'write-one');
  await wait(() => stateOf('g02')?.goal?.noProgress === 2 ? stateOf('g02') : undefined, 'two consecutive no-progress settlements');
  const requestsBlocked = requests.length, wakesBlocked = timeline.filter(e => e.type === 'forge-wake').length;
  release('worker-3');
  await wait(() => snapshot().receipts.length === 3, 'receipt 3 persisted while blocked');
  await sleep(700);
  assert.equal(requests.length, requestsBlocked, 'blocked Goal spawned main requests on new receipt');
  assert.equal(timeline.filter(e => e.type === 'forge-wake').length, wakesBlocked, 'blocked Goal emitted wake on new receipt');
  assert.equal(snapshot().receipts.find(r => r.receipt_id === snapshot().receipts[2].receipt_id).consumed, 0);

  const beforeResumeRequests = requests.length;
  const beforeResumeTurns = stateOf('g02').goal.turnsUsed;
  const resumeStart = timeline.length;
  before = settles();
  await rpc('resume-goal', '/goal resume g02');
  await wait(() => timeline.slice(resumeStart).some(e => e.type === 'forge-wake'), 'resume continuation wake');
  await wait(() => settles() > before, 'resume continuation settle');
  st = await wait(() => { const s = stateOf('g02'); return s?.goal?.turnsUsed > beforeResumeTurns ? s : undefined; }, 'resume continued with preserved budget');
  assert(st.goal.turnsUsed > beforeResumeTurns && st.goal.elapsedMinutes >= 0, 'explicit recovery cleared budget');
  assert(requests.length > beforeResumeRequests, 'resume continuation did not reach model');
  await rpc('pause-g02', '/goal pause g02');

  await rpc('budget-write', '/goal write g02-budget {"description":"G02 budget","checks":[{"kind":"contains","file":"proof.txt","text":"write-one"}],"maxTurns":1}');
  before = settles();
  await rpc('budget-approve', '/goal approve g02-budget');
  await wait(() => settles() > before, 'budget activation settle');
  await wait(() => stateOf('g02-budget')?.goal?.turnsUsed === 1, 'budget turn counted');
  const requestsAtBudget = requests.length;
  await rpc('budget-resume', '/goal resume g02-budget');
  await sleep(700);
  const budgetState = stateOf('g02-budget');
  assert.equal(budgetState.goal.turnsUsed, 1);
  assert.equal(budgetState.goal.maxTurns, 1);
  assert.equal(requests.length, requestsAtBudget, 'exhausted turn budget allowed extra main request');
  assert.equal(snapshot().wakes.filter(w => w.wake_id.startsWith('goal:g02-budget:resume:')).length, 0, 'exhausted budget queued resume wake');
  assert(!records.some(e => e.type === 'extension_error'), 'extension error');
  const network = existsSync(networkLog) ? readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port));
  child.stdin.end(); await wait(() => child.exitCode !== null, 'Pi exit', 15000); assert.equal(child.exitCode, 0, stderr);
  const sdk = checkExecutedSdk(coverage);
  outcome = { scenario: 'G02', passed: true, versions, sdk, timeline: timeline.filter(e => e.type !== 'parent-request'), receiptEvents, noProgressAfterStall: 2, receipts: snapshot().receipts.map(r => ({ id: r.receipt_id, consumed: r.consumed })), wakes: snapshot().wakes.map(w => ({ id: w.wake_id, state: w.state })), budget: { maxTurns: 1, turnsUsed: budgetState.goal.turnsUsed, resumeRequests: requests.length - requestsAtBudget }, localConnections: network.length, tokens: 0 };
} catch (e) {
  outcome = { scenario: 'G02', passed: false, error: String(e), stack: e.stack, timeline: timeline.slice(-40), states: snapshot().states, receipts: snapshot().receipts, wakes: snapshot().wakes, requests: requests.length, stderr, serverError: String(serverError || '') };
} finally {
  for (const g of gates.values()) g.resolve();
  if (child && child.exitCode === null) { try { child.stdin.end(); } catch {} spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); }
  server.closeAllConnections(); await new Promise(r => server.close(r)); rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(outcome)); if (!outcome.passed) process.exitCode = 1;
