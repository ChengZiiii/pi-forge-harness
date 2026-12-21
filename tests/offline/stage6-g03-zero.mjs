import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createIsolatedEnv, assertLoopbackOnly } from './hardened-env.mjs';
import { checkVersions, checkExecutedSdk } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(process.env.PI_FORGE_DIST || path.join(here, '../../src/index.ts'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
let active, serverError;
const requests = [], gates = new Map();
function gate(key) { if (!gates.has(key)) { let resolve; const promise = new Promise(r => { resolve = r; }); gates.set(key, { promise, resolve }); } return gates.get(key); }
const release = key => gate(key).resolve();
function lastUser(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') {
    const c = messages[i].content;
    return typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p?.text ?? '').join('') : '';
  }
  return '';
}
function agentCalls(messages) {
  let n = 0;
  for (const m of messages) if (m.role === 'assistant' && Array.isArray(m.tool_calls)) n += m.tool_calls.filter(c => c.function?.name === 'Agent').length;
  return n;
}
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const c of req) body += c;
    const request = JSON.parse(body); assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name), messages = request.messages || [];
    const scenario = active; assert(scenario, 'no active rounded scenario');
    requests.push({ scenario: scenario.name, tools, last: lastUser(messages) });
    let response;
    if (tools.includes('Agent')) {
      const last = lastUser(messages);
      if (last.includes('Continuation event: activate')) response = { text: 'activation-settled' };
      else if (/^SPAWN-/.test(last.trim())) {
        if (agentCalls(messages) === 0) response = { tool: 'Agent', args: { prompt: `g03-${scenario.name}-task`, description: `G03 ${scenario.name}`, subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } };
        else response = { text: `${scenario.name}-parent-settled` };
      } else response = { text: 'parent-idle' };
    } else {
      assert(tools.includes('read'), `worker missing read: ${tools}`);
      assert(!tools.some(t => ['Agent', 'get_subagent_result', 'bash', 'edit', 'write'].includes(t)), `unsafe worker tools: ${tools}`);
      assert(JSON.stringify(messages).includes(`g03-${scenario.name}-task`), 'worker task mismatch');
      await gate(scenario.name).promise;
      response = { text: `g03-${scenario.name}-result` };
    }
    const delta = response.tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] } : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`); res.end('data: [DONE]\n\n');
  } catch (error) { serverError = error; if (!res.headersSent) res.writeHead(500); res.end(String(error)); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const outcomes = []; let outbound = 0;

async function scenario(name, extraEnv, fn) {
  const root = mkdtempSync(path.join(here, `.stage6-g03-${name}-`));
  const fsState = createIsolatedEnv(root, { extra: extraEnv }); const agent = fsState.agent, work = path.join(root, 'work'); mkdirSync(work);
  writeFileSync(path.join(work, 'input.txt'), 'stage6 g03 input');
  mkdirSync(path.join(agent, 'agents'));
  writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Stage6 G03 reader\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
  const networkLog = path.join(root, 'network.jsonl');
  const env = { ...fsState.env, OFFLINE_LOCAL_PORT: String(port), OFFLINE_NETWORK_LOG: networkLog };
  active = { name };
  const coverage = path.join(root, 'coverage'); let versions;
  try {
    versions = checkVersions(pi, env, coverage); env.NODE_V8_COVERAGE = coverage;
    const session = randomUUID();
    const args = ['--mode', 'rpc', '--session-id', session, '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
    const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
    const records = [], timeline = []; let buffer = '', stderr = '', seq = 0;
    const mark = (type, extra = {}) => timeline.push({ n: ++seq, type, ...extra });
    const send = o => child.stdin.write(JSON.stringify(o) + '\n');
    const wait = async (pred, what, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { if (serverError) throw serverError; const v = pred(); if (v) return v; if (child.exitCode !== null && child.exitCode !== undefined) throw new Error(`Pi exited during ${what}: ${stderr}`); await sleep(40); } throw new Error(`timeout waiting for ${what}; stderr=${stderr.slice(-1000)}`); };
    const rpc = async (id, message) => { const from = records.length; send({ id, type: 'prompt', message }); return wait(() => { const r = records.slice(from).find(e => e.type === 'response' && e.id === id); if (r) { if (!r.success) throw new Error(`${id} rejected: ${JSON.stringify(r)}`); return r; } return undefined; }, `response ${id}`); };
    const snapshot = () => { const dbPath = path.join(env.PI_FORGE_DATA_DIR, 'ledger.sqlite'); if (!existsSync(dbPath)) return { receipts: [], wakes: [], states: [], attempts: [] }; try { const db = new DatabaseSync(dbPath, { readOnly: true }); try { db.exec('PRAGMA busy_timeout=500'); const wakes = db.prepare('SELECT * FROM wakes ORDER BY rowid').all(); const receipts = db.prepare('SELECT * FROM receipts ORDER BY rowid').all(); const attempts = db.prepare('SELECT * FROM attempts ORDER BY rowid').all(); const states = db.prepare('SELECT state FROM workflows ORDER BY rowid').all().map(r => JSON.parse(r.state)); return { receipts, wakes, attempts, states }; } finally { db.close(); } } catch { return { receipts: [], wakes: [], states: [], attempts: [] }; } };
    child.stderr.on('data', c => { stderr += c; });
    child.stdout.on('data', c => { buffer += c; let n; while ((n = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue; try {
      const e = JSON.parse(line); records.push(e);
      if (e.type === 'extension_ui_request' && e.method === 'confirm') send({ type: 'extension_ui_response', id: e.id, confirmed: true });
      if (e.type === 'message_end' && e.message?.customType === 'forge-wake') mark('forge-wake', { wakeId: e.message.details?.wakeId });
      if (e.type === 'agent_settled') mark('agent-settled', { aborted: e.aborted });
      if (e.type === 'message_end' && e.message?.role === 'assistant') mark('assistant', { text: JSON.stringify(e.message.content).slice(0, 80) });
    } catch (error) { serverError = error; } } });
    const requestCount = () => requests.filter(r => r.scenario === name && r.tools.includes('Agent')).length;
    const settleCount = () => timeline.filter(e => e.type === 'agent-settled').length;
    const wakeCount = () => timeline.filter(e => e.type === 'forge-wake').length;
    const extra = {};
    try { await fn({ rpc, wait, snapshot, timeline, requestCount, settleCount, wakeCount, mark, records, extra }); }
    finally {
      // Let Pi flush V8 coverage on normal RPC EOF. Killing after 200 ms
      // loses the executed SDK evidence on loaded Windows hosts.
      if (child.exitCode === null) {
        const closed = new Promise(resolve => child.once('exit', resolve));
        child.stdin.end();
        const deadline = setTimeout(() => {
          if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
        }, 15000);
        try { await closed; } finally { clearTimeout(deadline); }
      }
      assert.equal(child.exitCode, 0, `Pi shutdown failed: ${stderr.slice(-800)}`);
    }
    assert(!records.some(e => e.type === 'extension_error'), `${name}: extension error`);
    const network = existsSync(networkLog) ? readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port), `${name}: outbound attempt ${JSON.stringify(network)}`);
    assertLoopbackOnly(network, port);
    outbound += network.filter(e => e.kind !== 'allowed-loopback').length;
    for (const e of records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) { assert.equal(e.message.provider, 'offline-script'); assert.equal(e.message.usage.totalTokens, 0); }
    const workerRequests = requests.filter(r => r.scenario === name && !r.tools.includes('Agent')).length;
    assert.equal(workerRequests, name === 'plan-mode' ? 0 : 1);
    const sdk = checkExecutedSdk(coverage, 1 + workerRequests);
    extra.sdkCalls = sdk.reduce((total, item) => total + item.calls, 0);
    extra.workerRequests = workerRequests;
    const result = { scenario: name, passed: true, ...extra, timeline, localConnections: network.length, outboundAttempts: 0, tokens: 0 };
    outcomes.push(result); console.log(JSON.stringify({ scenario: name, passed: true, ...extra }));
  } finally {
    release(name);
    active = undefined;
    rmSync(root, { recursive: true, force: true });
  }
}

try {
  await scenario('no-goal', {}, async ({ rpc, wait, snapshot, timeline, requestCount, settleCount, wakeCount, mark, extra }) => {
    let before = settleCount();
    await rpc('spawn', 'SPAWN-NO-GOAL');
    await wait(() => timeline.some(e => e.type === 'assistant' && e.text.includes('no-goal-parent-settled')), 'no-goal parent settled');
    await wait(() => settleCount() > before, 'no-goal agent settled');
    assert.equal(requestCount(), 2, 'expected dispatch and parent final response only');
    const settledRequests = requestCount();
    release('no-goal');
    await wait(() => snapshot().receipts.length === 1, 'no-goal receipt persisted');
    await sleep(700);
    assert.equal(requestCount(), settledRequests, 'no-goal completion triggered extra main request');
    assert.equal(wakeCount(), 0, 'no-goal completion emitted wake');
    extra.mainRequestsAfterCompletion = requestCount() - settledRequests;
    extra.wakes = wakeCount();
    extra.receipts = snapshot().receipts.length;
  });

  await scenario('auto-wake-off', { PI_FORGE_AUTO_WAKE_ENABLED: '0' }, async ({ rpc, wait, snapshot, timeline, requestCount, settleCount, wakeCount, extra }) => {
    await rpc('goal-write', '/goal write g03-off {"description":"Auto wake off","checks":[{"kind":"contains","file":"input.txt","text":"stage6 g03 input"}],"maxTurns":10}');
    await rpc('goal-approve', '/goal approve g03-off');
    await sleep(700);
    assert.equal(requestCount(), 0, 'auto-wake-off activation sent main request');
    assert.equal(wakeCount(), 0, 'auto-wake-off emitted wake');
    await rpc('spawn', 'SPAWN-OFF');
    await wait(() => timeline.some(e => e.type === 'assistant' && e.text.includes('parent-settled')));
    await sleep(200);
    const before = requestCount();
    release('auto-wake-off');
    await wait(() => snapshot().receipts.length === 1, 'auto-wake-off receipt persisted');
    await sleep(700);
    assert.equal(requestCount(), before, 'auto-wake-off completion sent extra request');
    assert.equal(wakeCount(), 0, 'auto-wake-off emitted wake');
    assert(snapshot().wakes.every(w => w.state === 'pending' && !w.submitted_at), 'auto-wake-off submitted or claimed wakes');
    assert.equal(snapshot().receipts[0].consumed, 0, 'auto-wake-off consumed receipt');
    extra.activationRequests = 0; extra.mainRequestsAfterCompletion = requestCount() - before; extra.wakes = wakeCount(); extra.pendingWakes = snapshot().wakes.length; extra.receiptConsumed = snapshot().receipts[0].consumed;
  });

  await scenario('plan-mode', {}, async ({ rpc, wait, snapshot, timeline, requestCount, wakeCount, extra }) => {
    await rpc('goal-write', '/goal write g03-plan {"description":"Plan blocked","checks":[{"kind":"contains","file":"input.txt","text":"stage6 g03 input"}],"maxTurns":10}');
    await rpc('goal-pause', '/goal pause g03-plan');
    await rpc('goal-approve', '/goal approve g03-plan');
    await rpc('plan-new', '/plan new g03-plan-mode');
    await rpc('goal-resume', '/goal resume g03-plan');
    await sleep(900);
    assert.equal(requestCount(), 0, 'plan mode allowed main continuation');
    assert.equal(wakeCount(), 0, 'plan mode emitted wake');
    const s = snapshot().states.find(x => x.object === 'g03-plan');
    assert(s.goal.continuationEvents.some(id => id.startsWith('resume:g03-plan:')), 'resume continuation event missing');
    assert(snapshot().wakes.length === 0, 'plan mode queued goal wake');
    extra.mainRequests = requestCount(); extra.wakes = wakeCount(); extra.continuationQueued = true;
  });

  await scenario('paused', {}, async ({ rpc, wait, snapshot, timeline, requestCount, settleCount, wakeCount, extra }) => {
    await rpc('goal-write', '/goal write g03-paused {"description":"Paused goal","checks":[{"kind":"contains","file":"input.txt","text":"stage6 g03 input"}],"maxTurns":10}');
    await rpc('goal-approve', '/goal approve g03-paused');
    await wait(() => wakeCount() >= 1 && timeline.some(e => e.type === 'agent-settled'), 'activation wake settled');
    await sleep(250);
    await rpc('goal-pause', '/goal pause g03-paused');
    const beforeSpawn = wakeCount();
    await rpc('spawn', 'SPAWN-PAUSED');
    await wait(() => timeline.some(e => e.type === 'assistant' && e.text.includes('paused-parent-settled')));
    await sleep(250);
    const beforeReceipt = requestCount();
    release('paused');
    await wait(() => snapshot().receipts.length === 1, 'paused receipt persisted');
    await sleep(700);
    assert.equal(requestCount(), beforeReceipt, 'paused goal auto-woke on receipt');
    assert.equal(wakeCount(), beforeSpawn, 'paused goal emitted new wake');
    assert.equal(snapshot().receipts[0].consumed, 0, 'paused wake consumed receipt');
    assert(snapshot().wakes.find(w => w.wake_id === snapshot().receipts[0].receipt_id)?.state === 'pending', 'paused receipt notification not preserved');
    extra.mainRequestsAfterCompletion = requestCount() - beforeReceipt; extra.wakesAfterPause = wakeCount() - beforeSpawn; extra.receiptConsumed = snapshot().receipts[0].consumed;
  });

  console.log(JSON.stringify({ summary: { scenarios: outcomes.map(o => ({ scenario: o.scenario, passed: o.passed, ...Object.fromEntries(Object.entries(o).filter(([k]) => !['timeline','scenario','passed'].includes(k))) })), outboundAttempts: outbound, realInference: 0 } }));
} catch (e) {
  console.error(JSON.stringify({ error: String(e), stack: e.stack, serverError: String(serverError || ''), outcomes }));
  process.exitCode = 1;
} finally {
  for (const g of gates.values()) g.resolve();
  server.closeAllConnections(); await new Promise(r => server.close(r));
}
