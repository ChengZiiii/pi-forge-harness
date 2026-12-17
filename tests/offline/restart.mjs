import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions } from './version-check.mjs';
import { ForgeLedger } from '../../src/forge/ledger.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(process.argv[2] || path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.restart-'));
const agent = path.join(root, 'agent'); mkdirSync(agent); mkdirSync(path.join(agent, 'agents'));
writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Restricted reader\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl');
const requests = [], children = new Set(), diagnostics = []; let serverFailure;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const part of req) body += part;
    const request = JSON.parse(body); assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name);
    const input = JSON.stringify(request.messages); const parent = tools.includes('Agent');
    requests.push({ tools, input });
    let response;
    if (parent && input.includes('start-background') && !input.includes('Agent ID:')) {
      response = { tool: 'Agent', args: { prompt: 'only-worker-fixture', description: 'restart fixture', subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } };
    } else if (input.includes('disabled-dispatch') && !(request.messages || []).some(m => m.role === 'tool')) {
      response = { tool: 'Agent', args: { prompt: 'forbidden-worker', description: 'must not dispatch', subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } };
    } else if (input.includes('only-worker-fixture') && !parent) {
      assert.deepEqual(tools, ['read']); response = { text: 'durable-worker-result' };
    } else response = { text: 'script-finished' };
    const delta = response.tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] } : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: `fixture-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: `fixture-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) { serverFailure = error; res.writeHead(500); res.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port), NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, label, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (serverFailure) throw serverFailure; const value = test(); if (value) return value; await wait(50); }
  throw new Error(`timeout waiting for ${label}`);
}
function snapshot() {
  try { const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true }); try { return Object.fromEntries(['runs', 'attempts', 'receipts'].map(t => [t, db.prepare(`SELECT * FROM ${t}`).all()])); } finally { db.close(); } }
  catch (e) { if (['ERR_SQLITE_ERROR', 'ERR_SQLITE_CANTOPEN'].includes(e.code)) return undefined; throw e; }
}
function launch(session, extra = []) {
  const args = ['--mode', 'rpc', '--session-id', session, '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension, ...extra];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  children.add(child); const state = { child, records: [], stderr: '', exit: undefined }; diagnostics.push(state);
  let buffer = ''; child.stdout.on('data', chunk => { buffer += chunk.toString(); let n; while ((n = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (line) { try { state.records.push(JSON.parse(line)); } catch { state.stderr += `\ninvalid RPC: ${line}`; } } } });
  child.stderr.on('data', chunk => { state.stderr += chunk; }); child.on('error', e => { state.stderr += String(e); }); child.on('exit', (code, signal) => { state.exit = { code, signal }; children.delete(child); });
  state.send = command => child.stdin.write(JSON.stringify(command) + '\n');
  return state;
}
async function prompt(state, message) {
  const before = state.records.length; state.send({ id: randomUUID(), type: 'prompt', message });
  await until(() => state.records.slice(before).some(e => e.type === 'agent_settled') || state.exit, 'agent settled');
  assert(!state.exit, `Pi exited: ${state.stderr}`);
  assert(!state.records.slice(before).some(e => e.type === 'extension_error'), `extension error: ${JSON.stringify(state.records)} ${state.stderr}`);
}
async function close(state) { state.child.stdin.end(); await until(() => state.exit, 'Pi exit'); assert.equal(state.exit.code, 0, state.stderr); }
let passed = false;
try {
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const cancelExtension = path.join(root, 'cancel-switch.mjs');
  writeFileSync(cancelExtension, 'export default function(pi) { pi.on("session_before_switch", () => ({cancel:true})); }');
  const session = randomUUID(); const first = launch(session, ['--extension', cancelExtension]);
  first.send({ id: 'cancel-switch', type: 'new_session' });
  const cancelled = await until(() => first.records.find(e => e.type === 'response' && e.id === 'cancel-switch'), 'cancelled session switch');
  assert.equal(cancelled.success, true); assert.equal(cancelled.data.cancelled, true);
  await prompt(first, 'start-background');
  const durable = await until(() => { const s = snapshot(); return s?.receipts.length === 1 && s.attempts.length === 1 && s.receipts[0].consumed === 0 && s; }, 'unconsumed durable receipt');
  assert.equal(JSON.parse(durable.receipts[0].result).result.trim(), 'durable-worker-result');
  spawnSync('taskkill', ['/pid', String(first.child.pid), '/T', '/F'], { windowsHide: true });
  await until(() => first.exit, 'crashed Pi exit');
  const count = requests.length; const restarted = launch(session);
  restarted.send({ id: 'state', type: 'get_state' });
  await until(() => restarted.records.some(e => e.type === 'response' && e.id === 'state') || restarted.exit, 'restart response');
  await wait(500);
  const after = snapshot();
  assert.equal(after.runs.length, 1, 'restart did not reuse the same run');
  assert.equal(after.attempts.length, 1, 'duplicate dispatch on restart');
  assert.equal(after.receipts.length, 1); assert.equal(after.receipts[0].consumed, 0);
  assert.equal(requests.length, count, 'restart silently issued model requests');
  const errors = restarted.records.filter(e => e.type === 'extension_error');
  const blocked = /run already controlled/i.test(JSON.stringify(errors) + restarted.stderr);
  assert(blocked, `restart must explicitly block stale owner or retrieve receipt: ${JSON.stringify(restarted.records)} ${restarted.stderr}`);
  if (!restarted.exit) await close(restarted);
  // Independent process exit above is the evidence required for explicit recovery.
  const oldRun = after.runs[0]; const recovery = new ForgeLedger(path.join(root, 'forge', 'ledger.sqlite'));
  const recoveredGeneration = recovery.recoverControl(oldRun.run_id, oldRun.owner, oldRun.generation, 'verified-recovery-fixture', 'taskkill process tree exited');
  const historicalId = randomUUID();
  recovery.reserve({ runId: oldRun.run_id, taskId: 'historical-writer', attempt: 1, dispatchId: historicalId, generation: recoveredGeneration }, [{ path: root, mode: 'write' }]);
  recovery.bind(historicalId, recoveredGeneration, 'historical-child'); recovery.start(historicalId, recoveredGeneration);
  recovery.retainForObservation(historicalId, 'fixture writer not independently verified stopped', Date.now() - 61000);
  recovery.releaseControl(oldRun.run_id, 'verified-recovery-fixture', recoveredGeneration); recovery.close();
  const resumed = launch(session); resumed.send({ id: 'resumed-state', type: 'get_state' });
  await until(() => resumed.records.some(e => e.type === 'response' && e.id === 'resumed-state') || resumed.exit, 'resumed response');
  const observed = await until(() => { const s = snapshot(); return s?.attempts.find(a => a.dispatch_id === historicalId)?.observation_state === 'blocked' && s; }, 'historical observation blocked');
  assert.equal(observed.attempts.find(a => a.dispatch_id === historicalId).stopped, 0); assert.equal(observed.attempts.length, 2);
  assert.equal(observed.receipts[0].consumed, 0); assert.equal(requests.length, count);
  assert(!resumed.records.some(e => e.type === 'extension_error'), JSON.stringify(resumed.records));
  await close(resumed);
  const normalSession = randomUUID(); const normal = launch(normalSession);
  await prompt(normal, 'normal-first'); await close(normal);
  const reload = launch(normalSession); await prompt(reload, 'normal-reload'); await close(reload);
  const disabled = launch(randomUUID(), ['--exclude-tools', 'Agent']); const before = requests.length;
  await prompt(disabled, 'disabled-dispatch'); await close(disabled);
  assert(requests.length > before); assert(requests.slice(before).every(r => !r.tools.includes('Agent')), 'Agent tool remained available when excluded');
  assert(disabled.records.some(e => e.type === 'tool_execution_end' && e.toolName === 'Agent' && e.isError), 'forged disabled dispatch was not explicitly rejected');
  const final = snapshot(); assert.equal(final.attempts.length, 2, 'reload or disabled dispatch started a worker');
  const network = readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port), `outbound attempt: ${JSON.stringify(network)}`);
  for (const state of diagnostics) for (const event of state.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) { assert.equal(event.message.provider, 'offline-script'); assert.equal(event.message.usage.totalTokens, 0); }
  console.log(JSON.stringify({ versions, session, receipt: durable.receipts[0].receipt_id, staleOwnerBlocked: blocked, duplicateDispatches: 0, normalReload: true, dispatchExcluded: true, loopbackConnections: network.length, realInference: 0 }));
  passed = true;
} catch (error) {
  const evidence = { error: String(error), stack: error.stack, root, serverError: String(serverFailure || ''), requests, ledger: snapshot(), processes: diagnostics.map(({ records, stderr, exit }) => ({ records, stderr, exit })) };
  writeFileSync(path.join(root, 'failure.json'), JSON.stringify(evidence, null, 2)); console.error(JSON.stringify({ error: String(error), evidence: path.join(root, 'failure.json') })); process.exitCode = 1;
} finally {
  for (const child of children) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => server.close(resolve));
  if (passed) rmSync(root, { recursive: true, force: true });
}
