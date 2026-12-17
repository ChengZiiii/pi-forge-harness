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
const extension = path.resolve(here, '../../src/index.ts');
const mode = process.argv.includes('--crew') ? 'crew' : 'swarm';
const root = mkdtempSync(path.join(here, '.swarm-'));
const agent = path.join(root, 'agent'), work = path.join(root, 'work');
mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work); writeFileSync(path.join(work, 'proof.txt'), 'independent fixture proof');
writeFileSync(path.join(agent, 'agents', 'Explore.md'), '---\nname: Explore\ndescription: Offline read-only exploration\ntools: read\nmodel: offline-script/script\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl');
const requests = [], events = [], childRequests = []; let serverError, stderr = '', confirmations = 0;
let releaseFirst; const slow = new Promise(resolve => { releaseFirst = resolve; });
const ids = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
const seen = [];
const task = (id, i) => ({ id, description: `swarm-fixture-${id}`, dependencies: i === 5 ? ['second'] : [], ...(mode === 'crew' ? { wave: i < 3 ? 1 : 2 } : {}), claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['independent proof'], checks: [{ kind: 'contains', file: i === 1 ? 'retry.txt' : `out-${id}.txt`, text: 'independent fixture proof' }] });
writeFileSync(path.join(work, 'retry.txt'), 'initial mismatch');
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const c of req) body += c;
    const request = JSON.parse(body); requests.push(request); assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name), messages = request.messages || [];
    let response;
    if (tools.includes('swarm_begin')) {
      const results = messages.filter(m => m.role === 'tool');
      if (results.length === 0) response = { tool: `${mode}_begin`, args: { object: 'swarm-fixture', objective: 'offline six task fixture', seats: 2, tasks: ids.map(task) } };
      else response = { text: 'parent-idle' };
    } else {
      childRequests.push({ tools, messages });
      assert(tools.includes('read'), `Explore missing read: ${tools}`);
      assert(!tools.some(t => ['Agent', 'get_subagent_result', 'bash', 'edit', 'write', 'powershell'].includes(t)), `unsafe child tools: ${tools}`);
      const input = JSON.stringify(messages);
      const name = ids.find(id => input.includes(`swarm-fixture-${id}`)); assert(name, 'unexpected worker');
      seen.push(name);
      const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
      try {
        const state = JSON.parse(db.prepare('SELECT state FROM workflows').get().state);
        const second = state.swarm.tasks.find(t => t.id === 'second');
        if (name === 'sixth') assert.equal(second.state, 'accepted', 'dependency started before acceptance');
        if (mode === 'crew' && ids.indexOf(name) >= 3) assert(state.swarm.tasks.slice(0, 3).every(t => t.state === 'accepted'), 'crossed wave before acceptance');
      } finally { db.close(); }
      if (name === 'first') await slow;
      if (name === 'third') releaseFirst();
      if (name === 'second' && seen.filter(x => x === name).length === 2) writeFileSync(path.join(work, 'retry.txt'), 'independent fixture proof');
      if (name !== 'second') writeFileSync(path.join(work, `out-${name}.txt`), 'independent fixture proof');
      response = { text: `${name}-worker-returned` };
    }
    const id = `fixture-${requests.length}`;
    const delta = response.tool ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] } : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) { serverError = error; res.writeHead(500); res.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port), NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
let child, versions;
try {
  const coverage = path.join(root, 'coverage'); versions = checkVersions(pi, env, coverage); env.NODE_V8_COVERAGE = coverage;
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  let buffer = '', settled = 0;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { releaseFirst(); child.stdin.end(); }, 45000);
    child.on('error', reject); child.stderr.on('data', c => { stderr += c; });
    child.stdout.on('data', c => { buffer += c; let n; while ((n = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue; try {
      const e = JSON.parse(line); events.push(e);
      if (e.type === 'extension_ui_request' && e.method === 'confirm') { confirmations++; assert.equal(confirmations, 1, 'unexpected extra approval'); assert.match(e.title || '', new RegExp(`${mode} begin`, 'i')); assert.match(e.message, /"first"/); assert.match(e.message, /"second"/); child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: e.id, confirmed: true }) + '\n'); }
      if (e.type === 'agent_settled') settled++;
    } catch (error) { reject(error); } } });
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Pi exit ${code}: ${stderr}`)); });
    child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Run the scripted swarm fixture.' }) + '\n');
    const poll = setInterval(() => { if (childRequests.length >= 7) { clearInterval(poll); setTimeout(() => child.stdin.end(), 2000); } }, 100);
    child.on('exit', () => clearInterval(poll));
  });
  if (serverError) throw serverError;
  assert.equal(confirmations, 1); assert.equal(childRequests.length, 7);
  assert(seen.indexOf('third') > seen.indexOf('second'));
  console.log(JSON.stringify({ mode, workerStartOrder: seen, slowFirstReleasedBy: 'third' }));
  assert(!events.some(e => e.type === 'extension_error'));
  for (const e of events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) { if (e.message.provider) assert.equal(e.message.provider, 'offline-script'); if (e.message.usage) assert.equal(e.message.usage.totalTokens, 0); }
  const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
  try {
    const attempts = db.prepare('SELECT * FROM attempts ORDER BY rowid').all(), receipts = db.prepare('SELECT * FROM receipts ORDER BY rowid').all(), claims = db.prepare('SELECT * FROM claims ORDER BY rowid').all(), workflows = db.prepare('SELECT * FROM workflows').all();
    console.log(JSON.stringify({ observation: true, attempts: attempts.length, receipts: receipts.length, claims: claims.length, workflows: workflows.length }));
    assert.equal(attempts.length, 7); assert.equal(receipts.length, 7); assert(claims.length >= 7); assert.equal(workflows.length, 1);
    const state = JSON.parse(workflows[0].state); const second = state.swarm.tasks[1];
    assert.equal(state.mode, mode); assert(state.swarm.tasks.every(t => t.state === 'accepted'));
    assert.equal(second.attempts.length, 2); assert.match(second.attempts[0].checkFailure, /Contains check failed/); assert.equal(second.attempts[0].report, 'second-worker-returned');
    for (const a of attempts) { assert.equal(a.stopped, 1); assert(a.child_id); assert.equal(claims.find(c => c.dispatch_id === a.dispatch_id)?.mode, 'read'); if (a.accepted) assert.match(a.evidence, /contains.*sha256=/); }
    assert.equal(attempts.filter(a => a.accepted).length, 6);
  } finally { db.close(); }
  const network = existsSync(networkLog) ? readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port));
  console.log(JSON.stringify({ versions, executedSdk: checkExecutedSdk(coverage), confirmations, children: childRequests.length, localConnections: network.length, tokens: 0 }));
} catch (error) {
  let ledger;
  const dbPath = path.join(root, 'forge', 'ledger.sqlite');
  if (existsSync(dbPath)) { try { const db = new DatabaseSync(dbPath, { readOnly: true }); try { ledger = Object.fromEntries(['runs', 'attempts', 'receipts', 'claims', 'workflows'].map(t => [t, db.prepare(`SELECT * FROM ${t}`).all()])); } finally { db.close(); } } catch (e) { ledger = { error: String(e) }; } }
  console.error(JSON.stringify({ error: String(error), stderr, serverError: String(serverError || ''), requests: requests.map(r => ({ tools: (r.tools || []).map(t => t.function?.name), messages: r.messages?.map(m => ({ role: m.role, content: m.content })) })), confirmations, events: events.filter(e => ['tool_execution_end', 'extension_ui_request', 'extension_error', 'agent_settled'].includes(e.type)), ledger, childRequests: childRequests.map(r => ({ tools: r.tools, input: JSON.stringify(r.messages).slice(-2000) })) })); throw error;
}
finally { releaseFirst?.(); if (child && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); }
