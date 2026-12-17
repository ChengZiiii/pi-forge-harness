import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions, checkExecutedSdk } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage6-g01-'));
const agent = path.join(root, 'agent'), work = path.join(root, 'work');
mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work);
writeFileSync(path.join(work, 'input.txt'), 'stage6 fixture input');
writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Stage6 G01 reader\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl'), dbPath = path.join(root, 'forge', 'ledger.sqlite');
const requests = [], records = [], timeline = []; let stderr = '', serverError, sequence = 0;
const mark = (type, extra = {}) => timeline.push({ n: ++sequence, type, ...extra });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const gates = new Map();
function gate(key) { if (!gates.has(key)) { let resolve; const promise = new Promise(r => { resolve = r; }); gates.set(key, { promise, resolve }); } return gates.get(key); }
const release = key => gate(key).resolve();
const setupOps = [
  { tool: 'swarm_begin', args: { object: 'g01-a', objective: 'G01 goal A', seats: 1, tasks: [{ id: 'a1', description: 'g01-a-task', dependencies: [], claims: [{ path: 'input.txt', mode: 'read' }], acceptance: ['result'], agent: 'fixture-reader' }] } },
  { tool: 'swarm_begin', args: { object: 'g01-b', objective: 'G01 goal B', seats: 1, tasks: [{ id: 'b1', description: 'g01-b-task', dependencies: [], claims: [{ path: 'input.txt', mode: 'read' }], acceptance: ['result'], agent: 'fixture-reader' }] } },
  { tool: 'swarm_begin', args: { object: 'g01-independent', objective: 'Independent task', seats: 1, tasks: [{ id: 'i1', description: 'g01-independent-task', dependencies: [], claims: [{ path: 'input.txt', mode: 'read' }], acceptance: ['result'], agent: 'fixture-reader' }] } },
];
function calledCount(messages, name) {
  let count = 0;
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const call of m.tool_calls) if (call.function?.name === name) count++;
  }
  return count;
}
function lastUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') {
    const c = messages[i].content;
    return typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p?.text ?? '').join('') : '';
  }
  return '';
}
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const c of req) body += c;
    const request = JSON.parse(body); requests.push(request); assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name), messages = request.messages || [];
    const parent = tools.includes('Agent') || tools.includes('swarm_begin');
    let response;
    if (parent) {
      const last = lastUser(messages);
      const body = JSON.stringify(messages);
      if (body.includes('SETUP-G01') && calledCount(messages, 'swarm_begin') < setupOps.length) {
        response = setupOps[calledCount(messages, 'swarm_begin')];
      } else if (body.includes('SETUP-G01')) {
        response = { text: 'g01-setup-complete' };
      } else {
        mark('parent-response', { last: last.slice(0, 80) });
        response = { text: 'g01-parent-settled' };
      }
    } else {
      assert.deepEqual(tools, ['read']);
      const input = JSON.stringify(messages);
      if (input.includes('g01-a-task')) { mark('a-worker-request'); await gate('a-worker').promise; mark('a-worker-release'); response = { text: 'g01-a-result' }; }
      else if (input.includes('g01-b-task')) { mark('b-worker-request'); response = { text: 'g01-b-result' }; }
      else { mark('independent-worker-request'); response = { text: 'g01-independent-result' }; }
    }
    const delta = response.tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] } : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`); res.end('data: [DONE]\n\n');
  } catch (e) { serverError = e; if (!res.headersSent) res.writeHead(500); res.end(String(e)); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r)); const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port), NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const session = randomUUID();
let child, childState = { records: [], stderr: '', exit: undefined };
function launch() {
  const args = ['--mode', 'rpc', '--session-id', session, '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const state = { child, records: [], stderr: '', exit: undefined }; childState = state; records.push({ state });
  let buffer = ''; child.stdout.on('data', c => { buffer += c; let n; while ((n = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue; try { const e = JSON.parse(line); state.records.push(e); if (e.type === 'extension_ui_request' && e.method === 'confirm') send({ type: 'extension_ui_response', id: e.id, confirmed: true }); else if (e.type === 'extension_ui_request' && e.method === 'input') send({ type: 'extension_ui_response', id: e.id, value: 'g01 input' }); } catch (e) { state.stderr += `\n${e}`; } } });
  child.stderr.on('data', c => { state.stderr += c; }); stderr = '';
  child.on('error', e => { state.stderr += String(e); }); child.on('exit', (code, signal) => { state.exit = { code, signal }; });
  state.send = o => child.stdin.write(JSON.stringify(o) + '\n');
  return state;
}
const send = o => childState.child.stdin.write(JSON.stringify(o) + '\n');
const wait = async (fn, what, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (serverError) throw serverError; const value = fn(); if (value) return value; if (childState.exit) throw new Error(`Pi exited during ${what}: ${childState.stderr}`); await sleep(40); } throw new Error(`timeout waiting for ${what}; stderr=${childState.stderr.slice(-1000)}`); };
const readWorkflows = () => { if (!existsSync(dbPath)) return []; for (let i = 0; i < 8; i++) { try { const db = new DatabaseSync(dbPath, { readOnly: true }); try { db.exec('PRAGMA busy_timeout=500'); return db.prepare('SELECT state FROM workflows ORDER BY rowid').all().map(r => JSON.parse(r.state)); } finally { db.close(); } } catch { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); } } return []; };
const stateOf = object => { for (let i = 0; i < 8; i++) { const found = readWorkflows().find(s => s.object === object); if (found) return found; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30); } return undefined; };
const waitState = (object, pred, what) => wait(() => { const s = stateOf(object); return s && pred(s) ? s : undefined; }, what);
async function rpcPrompt(id, message) { const from = childState.records.length; send({ id, type: 'prompt', message }); let response; await wait(() => { const r = childState.records.slice(from).find(e => e.type === 'response' && e.id === id); if (r) { if (!r.success) throw new Error(`${id} rejected: ${JSON.stringify(r)}`); response = r; return true; } return false; }, `response ${id}`); return response; }
async function command(id, message) { const response = await rpcPrompt(id, message); const notes = childState.records.slice(childState.records.findIndex(e => e.type === 'response' && e.id === id) + 1).filter(e => e.type === 'extension_ui_request' && e.method === 'notify'); return { response, notes }; }
let outcome;
try {
  const coverage = path.join(root, 'coverage'); const versions = checkVersions(pi, env, coverage); env.NODE_V8_COVERAGE = coverage;
  let state = launch();
  await rpcPrompt('goal-a-write', '/goal write g01-a {"description":"Goal A","checks":[{"kind":"contains","file":"input.txt","text":"stage6 fixture input"}],"maxTurns":20,"maxMinutes":4320}');
  await rpcPrompt('goal-b-write', '/goal write g01-b {"description":"Goal B","checks":[{"kind":"contains","file":"input.txt","text":"stage6 fixture input"}],"maxTurns":20,"maxMinutes":5760}');
  await rpcPrompt('setup', 'SETUP-G01');
  await waitState('g01-independent', s => s.swarm?.tasks?.[0]?.state === 'reported', 'independent task report');
  assert.equal(stateOf('g01-a').swarm.tasks[0].state, 'ready');
  assert.equal(stateOf('g01-b').swarm.tasks[0].state, 'ready');

  await rpcPrompt('approve-a', '/goal approve g01-a');
  await waitState('g01-a', s => s.goal?.authorization && s.goal?.activeSince !== undefined, 'goal A authorized active head');
  await wait(() => timeline.some(e => e.type === 'a-worker-request'), 'goal A worker started');
  await sleep(300);
  assert.equal(stateOf('g01-b').swarm.tasks[0].state, 'ready', 'non-head goal B dispatched');
  assert.equal(stateOf('g01-a').swarm.tasks[0].state, 'running');
  const aAttemptsBeforePause = stateOf('g01-a').swarm.tasks[0].attempts.length;

  await rpcPrompt('approve-b', '/goal approve g01-b');
  await sleep(400);
  assert.equal(stateOf('g01-b').swarm.tasks[0].state, 'ready', 'goal B dispatched while goal A was head');
  assert.equal(stateOf('g01-a').goal.activeSince !== undefined, true);

  await rpcPrompt('pause-a', '/goal pause g01-a');
  const pausedA = await waitState('g01-a', s => s.goal?.supervisionPaused === true, 'goal A supervision paused');
  assert.equal(pausedA.paused, false, 'goal pause changed execution pause');
  await waitState('g01-b', s => s.goal?.activeSince !== undefined, 'goal B became head after A supervision pause');
  await waitState('g01-b', s => s.swarm?.tasks?.[0]?.state === 'reported', 'goal B worker report');
  assert.equal(stateOf('g01-a').swarm.tasks[0].state, 'running', 'pausing supervision cancelled in-flight A worker');
  release('a-worker');
  await waitState('g01-a', s => s.swarm?.tasks?.[0]?.state === 'reported', 'in-flight A worker receipt accounted while paused');
  assert.equal(stateOf('g01-a').swarm.tasks[0].attempts.length, aAttemptsBeforePause);
  const turnsA = stateOf('g01-a').goal.turnsUsed, turnsB = stateOf('g01-b').goal.turnsUsed;
  mark('paused-settled', { elapsedA: stateOf('g01-a').goal.elapsedMinutes, elapsedB: stateOf('g01-b').goal.elapsedMinutes });

  await rpcPrompt('resume-a', '/goal resume g01-a');
  await waitState('g01-a', s => s.goal?.supervisionPaused === false && s.goal?.activeSince !== undefined, 'goal A resumed as head');
  assert.equal(stateOf('g01-b').goal.activeSince, undefined, 'goal B remained active after head switch back');
  assert(stateOf('g01-a').goal.turnsUsed >= turnsA, 'resume cleared consumed turns');
  assert(stateOf('g01-b').goal.turnsUsed >= turnsB, 'resume cleared considered turns');

  await rpcPrompt('pause-exec-a', '/swarm pause g01-a');
  await waitState('g01-a', s => s.paused === true, 'execution pause persisted');
  await waitState('g01-b', s => s.goal?.activeSince !== undefined, 'goal B head after execution pause');
  await rpcPrompt('pause-super-a', '/goal pause g01-a');
  await rpcPrompt('resume-super-a', '/goal resume g01-a');
  const blockedA = stateOf('g01-a');
  assert.equal(blockedA.goal.supervisionPaused, false);
  assert.equal(blockedA.paused, true, 'goal resume cleared independent execution pause');
  assert.equal(blockedA.goal.activeSince, undefined, 'execution-paused goal became queue head');
  assert.equal(stateOf('g01-b').goal.activeSince !== undefined, true, 'goal B did not remain head');
  await rpcPrompt('resume-exec-a', '/swarm resume g01-a');
  await waitState('g01-a', s => !s.paused && s.goal?.activeSince !== undefined, 'goal A head after execution resume');

  const beforeRestart = { a: structuredClone(stateOf('g01-a')), b: structuredClone(stateOf('g01-b')), independent: structuredClone(stateOf('g01-independent')) };
  const attemptsBeforeRestart = readWorkflows().map(s => ({ object: s.object, attempts: s.swarm?.tasks?.[0]?.attempts?.length ?? 0 }));
  const requestsBeforeRestart = requests.length;
  state.child.stdin.end(); await wait(() => state.exit, 'first Pi exit', 15000); assert.equal(state.exit.code, 0, state.stderr);
  state = launch();
  await rpcPrompt('post-restart', '/goal list');
  await wait(() => stateOf('g01-a')?.goal?.activeSince !== undefined, 'goal A still head after restart');
  const afterRestart = { a: stateOf('g01-a'), b: stateOf('g01-b'), independent: stateOf('g01-independent') };
  assert.equal(afterRestart.a.goal.maxMinutes, 4320); assert.equal(afterRestart.b.goal.maxMinutes, 5760);
  assert.equal(afterRestart.a.goal.turnsUsed, beforeRestart.a.goal.turnsUsed);
  assert.equal(afterRestart.b.goal.turnsUsed, beforeRestart.b.goal.turnsUsed);
  assert(afterRestart.a.goal.elapsedMinutes >= beforeRestart.a.goal.elapsedMinutes, 'goal A elapsed reset on restart');
  assert(afterRestart.b.goal.elapsedMinutes >= beforeRestart.b.goal.elapsedMinutes, 'goal B elapsed reset on restart');
  assert.deepEqual(readWorkflows().map(s => ({ object: s.object, attempts: s.swarm?.tasks?.[0]?.attempts?.length ?? 0 })), attemptsBeforeRestart);
  assert.equal(requests.length, requestsBeforeRestart, 'restart dispatched new workers');
  mark('restart-preserved', { elapsedA: afterRestart.a.goal.elapsedMinutes, elapsedB: afterRestart.b.goal.elapsedMinutes, turnsA: afterRestart.a.goal.turnsUsed, turnsB: afterRestart.b.goal.turnsUsed });

  await rpcPrompt('detach-a', '/goal detach g01-a');
  await waitState('g01-a', s => s.goal === undefined && s.swarm?.tasks?.length === 1, 'goal A detached with task graph retained');
  await waitState('g01-b', s => s.goal?.activeSince !== undefined, 'goal B head after detach');
  await rpcPrompt('stop-b', '/swarm stop g01-b');
  const stoppedB = await waitState('g01-b', s => s.stopped === true, 'goal B execution stopped');
  assert.equal(stoppedB.executionAuthorization, undefined);
  assert.equal(stoppedB.goal.activeSince, undefined);
  assert.equal(stateOf('g01-independent').swarm.tasks[0].state, 'reported', 'independent workflow changed by goal controls');
  assert(!state.records.some(e => e.type === 'extension_error'), 'extension error');
  const network = existsSync(networkLog) ? readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port));
  state.child.stdin.end(); await wait(() => state.exit, 'second Pi exit', 15000); assert.equal(state.exit.code, 0, state.stderr);
  const sdk = checkExecutedSdk(coverage);
  outcome = { scenario: 'G01', passed: true, versions, sdk, timeline, titles: ['g01-a', 'g01-b', 'g01-independent'], elapsedBeforeRestart: { a: beforeRestart.a.goal.elapsedMinutes, b: beforeRestart.b.goal.elapsedMinutes }, elapsedAfterRestart: { a: afterRestart.a.goal.elapsedMinutes, b: afterRestart.b.goal.elapsedMinutes }, budgets: { a: afterRestart.a.goal.maxMinutes, b: afterRestart.b.goal.maxMinutes }, turns: { a: afterRestart.a.goal.turnsUsed, b: afterRestart.b.goal.turnsUsed }, attempts: attemptsBeforeRestart, localConnections: network.length, outbound: 0, tokens: 0 };
} catch (e) {
  outcome = { scenario: 'G01', passed: false, error: String(e), stack: e.stack, timeline, requests: requests.length, requestSummaries: requests.map(r => ({ tools: (r.tools||[]).map(t=>t.function?.name), last: JSON.stringify(r.messages?.at(-1)?.content).slice(0,200) })), states: readWorkflows().map(s => ({ object: s.object, goal: s.goal, paused: s.paused, stopped: s.stopped, tasks: s.swarm?.tasks?.map(t => ({ id: t.id, state: t.state, attempts: t.attempts.length })) })), stderr, serverError: String(serverError || '') };
} finally {
  for (const g of gates.values()) g.resolve();
  for (const r of records) if (r.state?.child && r.state.exit === undefined) { try { r.state.child.stdin.end(); } catch {} spawnSync('taskkill', ['/pid', String(r.state.child.pid), '/T', '/F'], { windowsHide: true }); }
  server.closeAllConnections(); await new Promise(r => server.close(r)); rmSync(root, { recursive: true, force: true });
}
console.log(JSON.stringify(outcome)); if (!outcome.passed) process.exitCode = 1;
