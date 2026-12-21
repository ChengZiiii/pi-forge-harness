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
const enhanced = process.argv.includes('--enhanced');
const extension = process.env.PI_FORGE_DIST ? path.resolve(process.env.PI_FORGE_DIST) : path.resolve(here, '../../src/index.ts');
const delay = ms => new Promise(r => setTimeout(r, ms));
const root = mkdtempSync(path.join(here, '.compact-wake-'));
const agent = path.join(root, 'agent'); mkdirSync(path.join(agent, 'agents'), { recursive: true });
if (enhanced) writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ compaction: { reuseCache: false } }));
writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1, reserveTokens: 1 } }));
writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Restricted reader\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const log = path.join(root, 'network.jsonl'), dbPath = path.join(root, 'forge', 'ledger.sqlite');
const events = [], timeline = [], requests = [], summaries = []; let serverError, stderr = '', child, seq = 0, agentId;
const mark = (type, extra = {}) => timeline.push({ n: ++seq, type, ...extra });
const gates = new Map();
function gate(key) { if (!gates.has(key)) { let resolve; const promise = new Promise(r => { resolve = r; }); gates.set(key, { promise, resolve }); } return gates.get(key); }
const release = key => gate(key).resolve();
const wait = async (fn, what, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; if (serverError) throw serverError; if (child?.exitCode !== null && child?.exitCode !== undefined) throw Error(`Pi exited: ${stderr}`); await delay(25); } throw Error(`timeout waiting for ${what}`); };
const snapshot = () => { if (!existsSync(dbPath)) return {}; const db = new DatabaseSync(dbPath, { readOnly: true }); try { return Object.fromEntries(['runs','attempts','receipts','wakes'].map(t => [t, db.prepare(`SELECT * FROM ${t}`).all()])); } finally { db.close(); } };
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const c of req) body += c;
    const request = JSON.parse(body); requests.push(request); assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name), messages = request.messages || [];
    summaries.push({ tools, roles: messages.map(m => m.role), system: (messages[0]?.role === 'system' ? String(messages[0].content).slice(0, 80) : '') });
    let response;
    if (tools.includes('Agent')) {
      const body = JSON.stringify(messages);
      const idMatch = body.match(/Agent ID: ([a-zA-Z0-9_-]+)/);
      if (idMatch) agentId = idMatch[1];
      if (body.includes('Background worker results are ready')) {
        if (messages.some(m => m.role === 'tool' && JSON.stringify(m.content).includes('worker-result-one'))) { mark('parent-followup', { hasWorker: true }); response = { text: 'followup-finished' }; }
        else { assert(agentId, 'missing background agent ID'); mark('parent-retrieve'); response = { tool: 'get_subagent_result', args: { agent_id: agentId, wait: true } }; }
      } else if (!messages.some(m => m.role === 'tool')) response = { tool: 'Agent', args: { prompt: 'fixture-task-one', description: 'Fixture task one', subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } };
      else response = { text: 'initial-parent-response' };
    } else if (tools.includes('read')) {
      assert.deepEqual(tools, ['read']); mark('worker-request'); await gate('worker').promise; mark('worker-response'); response = { text: 'worker-result-one' };
    } else {
      mark('compact-request', { tools }); await gate('compact').promise; mark('compact-response'); if (enhanced) assert(JSON.stringify(messages).includes('Return ONLY a JSON object'));
      response = { text: enhanced ? JSON.stringify(Object.fromEntries('goal constraints decisions completed inProgress blockers evidence files next unanswered'.split(' ').map(k => [k, 'summary of fixture work']))) : 'summary of fixture work' };
    }
    const delta = response.tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] } : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`); res.end('data: [DONE]\n\n');
  } catch (e) { serverError = e; if (!res.headersSent) res.writeHead(500); res.end(String(e)); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r)); const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: log, OFFLINE_LOCAL_PORT: String(port), NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
let outcome;
try {
  const coverage = path.join(root, 'coverage'); const versions = checkVersions(pi, env, coverage); env.NODE_V8_COVERAGE = coverage;
  const args = ['--mode','rpc','--no-session','--offline','--approve','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--no-builtin-tools','--provider','offline-script','--model','script','--extension',extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d','/s','/c', `"${quoted}"`], { cwd: root, env, stdio: ['pipe','pipe','pipe'], windowsHide: true, windowsVerbatimArguments: true });
  let buffer = ''; const send = obj => child.stdin.write(JSON.stringify(obj) + '\n');
  child.stderr.on('data', c => stderr += c); child.stdout.on('data', c => { buffer += c; let n; while ((n = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0,n).trim(); buffer = buffer.slice(n+1); if (!line) continue; try {
    const e = JSON.parse(line); events.push(e);
    if (e.type === 'extension_ui_request' && e.method === 'confirm') send({ type: 'extension_ui_response', id: e.id, confirmed: true });
    if (e.type === 'response' && e.id === 'goal-write') { if (!e.success) throw new Error('goal write failed: ' + JSON.stringify(e)); send({ id: 'goal-approve', type: 'prompt', message: '/goal approve goal-compact' }); }
    if (e.type === 'response' && e.id === 'goal-approve' && !e.success) throw new Error('goal approve failed: ' + JSON.stringify(e));
    if (e.type === 'agent_start' || e.type === 'agent_settled' || e.type === 'compaction_start' || e.type === 'compaction_end' || (e.type === 'message_end' && (e.message?.customType === 'forge-wake' || e.message?.role === 'user'))) mark(e.type, { aborted: e.aborted, message: e.message?.customType || e.message?.content });
  } catch (e) { serverError = e; } } });
  send({ id:'goal-write', type:'prompt', message:'/goal write goal-compact {"description":"Run compact fixture","checks":[{"kind":"contains","file":"x","text":"y"}],"maxTurns":100}' });
  await wait(() => timeline.some(e => e.type === 'agent_settled') && timeline.some(e => e.type === 'worker-request'), 'initial settlement and gated worker');
  send({ id:'second', type:'prompt', message:'Run a second turn before compaction.' });
  await wait(() => events.some(e => e.type === 'response' && e.id === 'second'), 'second prompt response');
  await wait(() => timeline.filter(e => e.type === 'agent_settled').length >= 2, 'second settlement');
  send({ id:'compact', type:'compact' });
  await wait(() => timeline.some(e => e.type === 'compact-request'), 'compaction request');
  release('worker'); await wait(() => (snapshot().receipts || []).length === 1, 'delayed receipt'); mark('receipt-persisted');
  await delay(300);
  release('compact'); await wait(() => events.some(e => e.type === 'response' && e.id === 'compact'), 'compact response');
  await wait(() => timeline.some(e => e.type === 'parent-followup') || timeline.some(e => e.type === 'message_end' && e.message === 'forge-wake'), 'wake after compaction', 15000);
  await wait(() => timeline.some(e => e.type === 'parent-followup'), 'parent followup after compaction');
  await delay(500);
  assert(!events.some(e => e.type === 'extension_error'), 'extension error');
  assert(timeline.some(e => e.type === 'parent-followup' && e.hasWorker), 'worker result absent from parent followup');
  assert.equal(timeline.filter(e => e.type === 'message_end' && e.message === 'forge-wake').length, 2, 'forge-wake count');
  if (enhanced) {
    assert.equal(timeline.filter(e => e.type === 'compact-request').length, 1);
    assert.equal(events.find(e => e.type === 'response' && e.id === 'compact')?.success, true);
    assert.equal(events.filter(e => e.type === 'compaction_end' && !e.aborted).length, 1);
  }
  const snap = snapshot(); assert.equal(snap.receipts[0].consumed, 1);
  assert.equal(snap.wakes.find(w => w.wake_id.startsWith('goal:goal-compact:activate:')).state, 'settled');
  assert.equal(snap.wakes.find(w => w.wake_id === snap.receipts[0].receipt_id).state, 'settled');
  assert.equal(snap.wakes.find(w => w.wake_id.startsWith('goal:goal-compact:receipt:')).state, 'settled');
  const net = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  assert(net.every(e => e.kind === 'allowed-loopback' && e.port === port));
  child.stdin.end(); await wait(() => child.exitCode !== null, 'Pi exit', 30000);
  assert.equal(child.exitCode, 0, `Pi exit: ${stderr}`);
  assert.equal(snap.receipts.length, 1);
  outcome = { scenario:'compact-interleave', passed:true, timeline, ledger:snap, versions, executedSdk:checkExecutedSdk(coverage, 1 + snap.receipts.length), localConnections:net.length, realInference:0 };
} catch (e) { outcome = { scenario:'compact-interleave', passed:false, error:String(e), timeline, ledger:snapshot(), stderr, serverError:String(serverError || ''), summaries, compactResponse: events.find(x => x.type === 'response' && x.id === 'compact') }; }
finally { for (const g of gates.values()) g.resolve(); if (child && child.exitCode === null) { child.stdin.end(); await delay(300); if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide:true }); } server.closeAllConnections(); await new Promise(r => server.close(r)); rmSync(root, { recursive:true, force:true }); }
console.log(JSON.stringify(outcome)); if (!outcome.passed) process.exitCode = 1;
