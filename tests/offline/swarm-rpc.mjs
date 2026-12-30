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
const extension = process.env.PI_FORGE_DIST || path.resolve(here, '../../src/index.ts');
const panel = process.argv.includes('--panel');
let panelStage = 0, panelDetails = '';
const mode = process.argv.includes('--crew') ? 'crew' : 'swarm';
const root = mkdtempSync(path.join(here, '.swarm-'));
const agent = path.join(root, 'agent'), work = path.join(root, 'work');
mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work); writeFileSync(path.join(work, 'proof.txt'), 'independent fixture proof');
writeFileSync(path.join(agent, 'agents', 'Explore.md'), '---\nname: Explore\ndescription: Offline read-only exploration\ntools: read\nmodel: offline-script/script\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl');
const requests = [], events = [], childRequests = []; let serverError, stderr = '', confirmations = 0;
let releaseFirst; const parentSettled = new Promise(resolve => { releaseFirst = resolve; });
const task = (id, dependencies) => ({ id, description: `swarm-fixture-${id}`, dependencies, ...(mode === 'crew' ? { wave: id === 'first' ? 1 : 2 } : {}), claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['independent proof'], checks: [{ kind: 'contains', file: 'proof.txt', text: 'independent fixture proof' }] });
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const c of req) body += c;
    const request = JSON.parse(body); requests.push(request); assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name), messages = request.messages || [];
    let response;
    if (tools.includes('run_start')) {
      const results = messages.filter(m => m.role === 'tool');
      if (results.length === 0) response = { tool: 'plan_write', args: { object: 'swarm-fixture', plan: { goal: 'offline dependency fixture', context: 'isolated fixture', approach: 'read proof', tasks: ['first', 'second'], risks: 'none', acceptance: ['independent proof'] } } };
      else if (results.length === 1) response = { tool: 'run_start', args: { mode, object: 'swarm-fixture', objective: 'offline dependency fixture', seats: mode === 'crew' ? 2 : 1, tasks: [task('first', []), task('second', mode === 'crew' ? [] : ['first'])] } };
      else response = { text: 'parent-idle' };
    } else {
      childRequests.push({ tools, messages });
      assert(tools.includes('read'), `Explore missing read: ${tools}`);
      assert(!tools.some(t => ['Agent', 'get_subagent_result', 'bash', 'edit', 'write', 'powershell'].includes(t)), `unsafe child tools: ${tools}`);
      const input = JSON.stringify(messages);
      assert(input.includes('swarm-fixture-first') || input.includes('swarm-fixture-second'), 'unexpected worker');
      if (input.includes('swarm-fixture-first')) await parentSettled;
      else {
        const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
        try { const rows = db.prepare('SELECT * FROM attempts ORDER BY rowid').all(); assert.equal(rows.length, 2); assert.equal(rows[0].accepted, 1, 'dependent started before predecessor acceptance'); assert.equal(rows[0].stopped, 1); assert.match(rows[0].evidence, /contains.*sha256=/); } finally { db.close(); }
      }
      // Simulate each worker's observable output so a pre-existing file cannot
      // satisfy the frozen contains check without execution.
      writeFileSync(path.join(work, 'proof.txt'), `independent fixture proof ${input.includes('swarm-fixture-first') ? 'first' : 'second'}`);
      response = { text: input.includes('swarm-fixture-first') ? 'first-worker-returned' : 'second-worker-returned' };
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
      if (e.type === 'extension_ui_request' && e.method === 'confirm') { confirmations++; assert(confirmations <= 2, 'unexpected extra approval'); if (confirmations === 1) { assert.match(e.title || '', new RegExp(`${mode} begin`, 'i')); assert.match(e.message, /"first"/); assert.match(e.message, /"second"/); } else { assert.match(e.title || '', /Approve and run/i); assert.match(e.message, /first/); assert.match(e.message, /second/); } child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: e.id, confirmed: true }) + '\n'); }
      if (e.type === 'agent_settled') { settled++; if (settled === 1) child.stdin.write(JSON.stringify({ id: 'authorize', type: 'prompt', message: '/plan approve swarm-fixture run' }) + String.fromCharCode(10)); }
      if (e.type === 'response' && e.id === 'authorize') {
        assert.equal(e.success, true);
        if (panel) child.stdin.write(JSON.stringify({ id: 'team-panel', type: 'prompt', message: `/${mode}` }) + '\n');
        else releaseFirst();
      }
      if (panel && e.type === 'extension_ui_request' && e.method === 'select') {
        const label = [/swarm-fixture/, /Back/, /Close status/][panelStage];
        const value = e.options.find(x => label?.test(x));
        console.log(JSON.stringify({ panelStage, title: e.title, options: e.options, at: Date.now() }));
        assert(value);
        if (panelStage === 1) panelDetails = e.title;
        panelStage++;
        child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: e.id, value }) + '\n');
      }
      // Hold the first worker through an actual RPC sampling cycle, even on fast hosts.
      if (panel && events.some(x => x.id === 'team-panel' && x.type === 'response' && x.success) &&
          events.some(x => x.widgetKey === 'pi-forge-workers' && x.widgetLines?.length)) releaseFirst();
      if (e.id === 'team-panel' && e.type === 'response') assert(e.success);
    } catch (error) { reject(error); } } });
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Pi exit ${code}: ${stderr}`)); });
    child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Run the scripted swarm fixture.' }) + '\n');
    const poll = setInterval(() => { if (childRequests.length >= 2) { clearInterval(poll); setTimeout(() => child.stdin.end(), 1500); } }, 100);
    child.on('exit', () => clearInterval(poll));
  });
  if (serverError) throw serverError;
  if (panel) {
    assert.equal(panelStage, 3);
    assert.match(panelDetails, /swarm-fixture-second/);
    assert.match(panelDetails, /Run: [0-9a-f-]{36}/);
    assert.match(panelDetails, mode === 'crew' ? /Wave 2/ : /Dependencies: first/);
    const widgets = events.filter(e => e.method === 'setWidget');
    for (const key of ['pi-forge-workflow-status', 'pi-forge-workflows', 'pi-forge-workers']) {
      const updates = widgets.filter(e => e.widgetKey === key);
      assert(updates.some(e => e.widgetPlacement === 'aboveEditor' && e.widgetLines?.length && !e.widgetLines.join('').includes('\x1b')), key);
      assert.equal(updates.at(-1).widgetLines, undefined, key);
      console.log(JSON.stringify({ key, updates: updates.length, cleared: true }));
    }
  }
  assert.equal(confirmations, 2); assert.equal(childRequests.length, 2);
  assert(!events.some(e => e.type === 'extension_error'));
  for (const e of events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) { assert.equal(e.message.provider, 'offline-script'); assert.equal(e.message.usage.totalTokens, 0); }
  const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
  try {
    const attempts = db.prepare('SELECT * FROM attempts ORDER BY rowid').all(), receipts = db.prepare('SELECT * FROM receipts ORDER BY rowid').all(), claims = db.prepare('SELECT * FROM claims ORDER BY rowid').all(), workflows = db.prepare('SELECT * FROM workflows').all();
    console.log(JSON.stringify({ observation: true, attempts, receipts, claims, workflows }));
    assert.equal(attempts.length, 2); assert.equal(receipts.length, 2); assert.equal(claims.length, 2); assert.equal(workflows.length, 1);
    const canonical = value => value.replaceAll('\\', '/').toLowerCase();
    for (const a of attempts) {
      const owned = claims.filter(c => c.dispatch_id === a.dispatch_id);
      assert.deepEqual(owned.map(c => c.path).sort(), [canonical(path.join(work, 'proof.txt'))]);
      assert(owned.every(c => c.mode === 'read'));
      assert.equal(a.stopped, 1, 'claims are released only by the corresponding stopped dispatch');
    }
    assert.equal(db.prepare('SELECT count(*) AS n FROM claims c JOIN attempts a USING(dispatch_id) WHERE a.stopped=0').get().n, 0);
    const state = JSON.parse(workflows[0].state); const [first, second] = state.swarm.tasks;
    if (panelStage) assert(panelDetails.includes(`Run: ${state.swarm.runId}`));
    assert.equal(state.mode, mode); assert.equal(first.state, 'accepted'); assert.equal(second.state, 'accepted');
    if (mode === 'crew') { assert.deepEqual(state.wave, { first: 1, second: 2 }); assert.deepEqual(second.dependencies, []); }
    for (const [i, a] of attempts.entries()) { assert.equal(a.stopped, 1); assert.equal(a.accepted, 1); assert(a.child_id); assert.match(a.evidence, /contains.*sha256=/); assert.equal(claims.find(c => c.dispatch_id === a.dispatch_id)?.mode, 'read'); assert.equal(JSON.parse(receipts.find(r => r.dispatch_id === a.dispatch_id).result).result.trim(), `${i ? 'second' : 'first'}-worker-returned`); }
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
