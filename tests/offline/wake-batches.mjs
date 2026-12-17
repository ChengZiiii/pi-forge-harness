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
const extension = path.resolve(process.argv[2] || path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.wake-batches-'));
const agent = path.join(root, 'agent'); mkdirSync(path.join(agent, 'agents'), { recursive: true });
writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Restricted fixture reader\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl'), dbPath = path.join(root, 'forge', 'ledger.sqlite');
const events = [], timeline = [], requests = [], childTools = [], gates = new Map();
let failure, stderr = '', settles = 0, closing = false, sequence = 0;
const mark = (event, extra = {}) => timeline.push({ n: ++sequence, event, ...extra });
const gate = name => { if (!gates.has(name)) { let resolve; const promise = new Promise(r => { resolve = r; }); gates.set(name, { promise, resolve }); } return gates.get(name); };
const release = name => gate(name).resolve();
const snapshot = () => {
  if (!existsSync(dbPath)) return { wakes: [], receipts: [], attempts: [] };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return Object.fromEntries(['wakes', 'receipts', 'attempts'].map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])); } finally { db.close(); }
};
async function waitChildren(batch) {
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    if (timeline.filter(e => e.event === 'child-request' && e.batch === batch).length === 3) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for three child requests in batch ${batch}`);
}
async function waitReceipts(count) {
  const until = Date.now() + 15000;
  while (Date.now() < until) { const s = snapshot(); if (s.receipts.length >= count) return s; await new Promise(r => setTimeout(r, 25)); }
  throw new Error(`timed out waiting for ${count} persisted receipts: ${JSON.stringify(snapshot())}`);
}
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const c of req) body += c;
    const request = JSON.parse(body); requests.push(request); assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name), messages = request.messages || [];
    const parent = tools.includes('Agent'); let response;
    if (parent) {
      const results = messages.filter(m => m.role === 'tool');
      const dispatchResults = results.filter(m => JSON.stringify(m).includes('Agent ID:'));
      const retrieved = results.filter(m => /worker-result-[1-6]/.test(JSON.stringify(m)));
      const dispatch = number => ({ tool: 'Agent', args: { prompt: `fixture-task-${number}`, description: `Fixture task ${number}`, subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } });
      if (dispatchResults.length < 3) response = dispatch(dispatchResults.length + 1);
      else if (settles === 0) { await waitChildren(1); response = { text: 'first-batch-parent-settles' }; }
      else if (retrieved.length < 3) {
        if (retrieved.length === 0) {
          mark('wake-request-held', { batch: 1 }); release('rest-1');
          await waitReceipts(3); mark('all-receipts-during-wake', { batch: 1 });
        }
        const match = JSON.stringify(dispatchResults[retrieved.length]).match(/Agent ID: ([a-zA-Z0-9_-]+)/); assert(match);
        response = { tool: 'get_subagent_result', args: { agent_id: match[1], wait: true } };
      } else if (dispatchResults.length < 6) response = dispatch(dispatchResults.length + 1);
      else if (settles < 2) { await waitChildren(2); response = { text: 'second-batch-parent-settles' }; }
      else if (retrieved.length < 6) {
        if (retrieved.length === 3) {
          mark('wake-request-held', { batch: 2 }); release('rest-2');
          await waitReceipts(6); mark('all-receipts-during-wake', { batch: 2 });
        }
        const match = JSON.stringify(dispatchResults[retrieved.length]).match(/Agent ID: ([a-zA-Z0-9_-]+)/); assert(match);
        response = { tool: 'get_subagent_result', args: { agent_id: match[1], wait: true } };
      } else response = { text: 'all-six-consumed' };
    } else {
      childTools.push(tools); assert.deepEqual(tools, ['read']);
      const matches = JSON.stringify(messages).match(/fixture-task-([1-6])/g); assert(matches?.length);
      const number = Number(matches[0].at(-1)), batch = number <= 3 ? 1 : 2;
      mark('child-request', { number, batch });
      await gate(`batch-${batch}`).promise;
      // Release number 3/6 first. Other two are released together only after
      // the wake-triggered parent request is held open; 2/5 beats 1/4.
      if (number % 3 !== 0) { await gate(`rest-${batch}`).promise; if (number % 3 === 1) await new Promise(r => setTimeout(r, 150)); }
      mark('child-response', { number, batch }); response = { text: `worker-result-${number}` };
    }
    const id = `fixture-${requests.length}`;
    const delta = response.tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] } : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) { failure = error; mark('server-error', { error: String(error) }); res.writeHead(500); res.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT,
  HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
  XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
  PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
  OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port), NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const coverageDir = path.join(root, 'coverage');
let child;
try {
  const versions = checkVersions(pi, env, coverageDir); env.NODE_V8_COVERAGE = coverageDir;
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { for (const g of gates.values()) g.resolve(); spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error(`timeout: ${JSON.stringify({ settles, timeline, ledger: snapshot(), failure: String(failure || '') })}`)); }, 90000);
    let buffer = ''; child.on('error', reject); child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdout.on('data', chunk => { buffer += chunk.toString(); let n; while ((n = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
      try {
        const event = JSON.parse(line); events.push(event);
        if (event.type === 'extension_ui_request' && event.method === 'confirm') child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, confirmed: true }) + '\n');
        if (event.type === 'response' && event.id === 'goal-write') {
          if (!event.success) throw new Error('goal write failed: ' + JSON.stringify(event));
          child.stdin.write(JSON.stringify({ id: 'goal-approve', type: 'prompt', message: '/goal approve goal-batches' }) + '\n');
        }
        if (event.type === 'response' && event.id === 'goal-approve' && !event.success) throw new Error('goal approve failed: ' + JSON.stringify(event));
        if (event.type === 'message_end' && event.message?.customType === 'forge-wake') mark('forge-wake', { wakeId: event.message.details?.wakeId });
        if (event.type === 'agent_settled') {
          settles++; mark('agent-settled', { settles });
          if (settles <= 2) release(`batch-${settles}`);
          else if (!closing) { closing = true; setTimeout(() => child.stdin.end(), 2500); }
        }
      } catch (e) { reject(e); }
    }});
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Pi exit ${code}: ${stderr}`)); });
    child.stdin.write(JSON.stringify({ id: 'commands', type: 'get_commands' }) + '\n');
    child.stdin.write(JSON.stringify({ id: 'goal-write', type: 'prompt', message: '/goal write goal-batches {"description":"Run batches","checks":[{"kind":"contains","file":"x","text":"y"}],"maxTurns":100}' }) + '\n');
  });
  const ledger = snapshot(); const network = readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const wakeEvents = timeline.filter(e => e.event === 'forge-wake');
  console.log(JSON.stringify({ observation: true, versions, settles, timeline, ledger, network }));
  if (failure) throw failure;
  assert(!events.some(e => e.type === 'extension_error')); assert(!/failed to load extension|extension.*error/i.test(stderr), stderr);
  assert(events.some(e => e.type === 'response' && e.id === 'commands' && e.success && e.data.commands.some(c => c.name === 'agents' && path.resolve(c.sourceInfo?.path || '').toLowerCase() === extension.toLowerCase())));
  assert(events.some(e => e.type === 'response' && e.id === 'goal-write' && e.success));
  assert(events.some(e => e.type === 'response' && e.id === 'goal-approve' && e.success));
  assert.equal(settles, 3); assert.equal(wakeEvents.length, 3); assert.equal(new Set(wakeEvents.map(e => e.wakeId)).size, 3);
  assert.equal(ledger.attempts.length, 6); assert.equal(ledger.receipts.length, 6);
  assert.equal(ledger.wakes.filter(w => w.wake_id.startsWith('goal:goal-batches:activate:')).length, 1);
  assert.equal(ledger.wakes.filter(w => w.wake_id.startsWith('goal:goal-batches:receipt:')).length, 6);
  assert.equal(ledger.wakes.filter(w => ledger.receipts.some(r => r.receipt_id === w.wake_id)).length, 6);
  assert.equal(new Set(ledger.attempts.map(a => a.dispatch_id)).size, 6); assert.equal(new Set(ledger.attempts.map(a => a.child_id)).size, 6);
  for (const a of ledger.attempts) { const r = ledger.receipts.find(r => r.dispatch_id === a.dispatch_id); assert(r); assert.equal(r.consumed, 1); assert.equal(a.state, 'reported'); assert.equal(a.stopped, 1); assert.equal(a.accepted, 0); }
  for (const w of wakeEvents) assert(ledger.wakes.some(row => row.wake_id === w.wakeId && row.state === 'settled'));
  assert(ledger.wakes.every(w => w.state === 'settled'), `unsettled wakes: ${JSON.stringify(ledger.wakes)}`);
  assert.deepEqual(ledger.receipts.map(r => JSON.parse(r.result).result.trim()).sort(), Array.from({ length: 6 }, (_, i) => `worker-result-${i + 1}`).sort());
  for (const batch of [1, 2]) {
    const entries = timeline.filter(e => e.batch === batch), first = batch * 3;
    assert.deepEqual(entries.filter(e => e.event === 'child-response').map(e => e.number), [first, first - 1, first - 2]);
    assert.equal(entries.filter(e => e.event === 'child-request').length, 3);
    const initialSettle = timeline.find(e => e.event === 'agent-settled' && e.settles === batch);
    assert(entries.filter(e => e.event === 'child-request').every(e => e.n < initialSettle.n));
    assert(entries.find(e => e.event === 'child-response').n > initialSettle.n);
    assert(entries.find(e => e.event === 'wake-request-held').n > entries.find(e => e.event === 'child-response').n);
    assert(entries.find(e => e.event === 'all-receipts-during-wake').n > entries.findLast(e => e.event === 'child-response').n);
  }
  assert.equal(events.filter(e => e.type === 'tool_execution_end' && e.toolName === 'Agent' && !e.isError).length, 6);
  assert.equal(events.filter(e => e.type === 'tool_execution_end' && e.toolName === 'get_subagent_result' && !e.isError).length, 6);
  assert(events.some(e => e.type === 'message_end' && e.message?.role === 'assistant' && e.message.content?.some(c => c.text === 'all-six-consumed')));
  assert(events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').every(e => e.message.provider === 'offline-script' && e.message.usage.totalTokens === 0));
  assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port));
  const executedSdk = checkExecutedSdk(coverageDir);
  console.log(JSON.stringify({ passed: true, versions, executedSdk, settles, wakeCount: wakeEvents.length, receiptCount: ledger.receipts.length, wakeStates: ledger.wakes.map(w => w.state), childTools, localConnections: network.length, realInference: 0 }));
} catch (e) { console.error(JSON.stringify({ error: String(e), stack: e.stack, stderr, serverError: String(failure || ''), timeline, ledger: snapshot() })); throw e; }
finally { for (const g of gates.values()) g.resolve(); if (child && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); }
