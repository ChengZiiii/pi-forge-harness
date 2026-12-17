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
const delay = ms => new Promise(r => setTimeout(r, ms));
async function scenario(name) {
  const root = mkdtempSync(path.join(here, '.wake-race-'));
  const agent = path.join(root, 'agent'); mkdirSync(path.join(agent, 'agents'), { recursive: true });
  writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Restricted reader\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
  const log = path.join(root, 'network.jsonl'), dbPath = path.join(root, 'forge', 'ledger.sqlite');
  const events = [], timeline = [], requests = []; let serverError, stderr = '', child, seq = 0;
  const mark = (type, extra = {}) => timeline.push({ n: ++seq, type, ...extra });
  const gates = new Map();
  function gate(key) { if (!gates.has(key)) { let resolve; const promise = new Promise(r => { resolve = r; }); gates.set(key, { promise, resolve }); } return gates.get(key); }
  const release = key => gate(key).resolve();
  const wait = async (fn, what, ms = 90000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; if (serverError) throw serverError; if (child?.exitCode !== null && child?.exitCode !== undefined) throw Error(`Pi exited: ${stderr}`); await delay(25); } throw Error(`timeout waiting for ${what}`); };
  const snapshot = () => { if (!existsSync(dbPath)) return {}; const db = new DatabaseSync(dbPath, { readOnly: true }); try { return Object.fromEntries(['runs','attempts','receipts','wakes'].map(t => [t, db.prepare(`SELECT * FROM ${t}`).all()])); } finally { db.close(); } };
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
      let body = ''; for await (const c of req) body += c;
      const request = JSON.parse(body); requests.push(request); assert.equal(request.model, 'script');
      const tools = (request.tools || []).map(t => t.function?.name), messages = request.messages || [];
      let response;
      if (!tools.includes('Agent')) {
        assert.deepEqual(tools, ['read']); mark('worker-request'); await gate('worker').promise;
        mark('worker-response'); response = { text: 'worker-result-one' };
      } else {
        const results = messages.filter(m => m.role === 'tool');
        if (!results.length) response = { tool: 'Agent', args: { prompt: 'fixture-task-one', description: 'Fixture task one', subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true } };
        else if (!timeline.some(e => e.type === 'parent-held')) {
          mark('parent-held'); await gate('parent').promise; response = { text: 'initial-parent-response' };
        } else {
          mark('parent-followup', { hasUser: JSON.stringify(messages).includes('queued-user-input'), hasWorker: JSON.stringify(messages).includes('worker-result-one') });
          response = { text: 'followup-finished' };
        }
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
      if (e.type === 'response' && e.id === 'goal-write') { if (!e.success) throw new Error('goal write failed: ' + JSON.stringify(e)); send({ id: 'goal-approve', type: 'prompt', message: '/goal approve goal-race' }); }
      if (e.type === 'response' && e.id === 'goal-approve' && !e.success) throw new Error('goal approve failed: ' + JSON.stringify(e));
      if (e.type === 'agent_start' || e.type === 'agent_settled' || e.type === 'message_end' && (e.message?.customType === 'forge-wake' || e.message?.role === 'user')) mark(e.type, { aborted: e.aborted, message: e.message?.customType || e.message?.content });
    } catch (e) { serverError = e; } } });
    send({ id:'goal-write', type:'prompt', message:'/goal write goal-race {"description":"Run race fixture","checks":[{"kind":"contains","file":"x","text":"y"}],"maxTurns":100}' });
    await wait(() => timeline.some(e => e.type === 'parent-held') && timeline.some(e => e.type === 'worker-request'), 'parent and worker held');
    if (name === 'queued-user') {
      send({ id:'queued', type:'prompt', message:'queued-user-input', streamingBehavior:'followUp' });
      await wait(() => events.some(e => e.type === 'response' && e.id === 'queued'), 'queue response');
      assert(events.find(e => e.id === 'queued').success, 'user queue rejected'); mark('queue-accepted');
      release('worker'); await wait(() => (snapshot().receipts || []).length === 1, 'delayed receipt'); mark('receipt-persisted');
      release('parent'); await wait(() => timeline.some(e => e.type === 'parent-followup'), 'queued user followup');
      await wait(() => timeline.some(e => e.type === 'agent_settled'), 'settlement'); await delay(1500);
      assert(timeline.some(e => e.type === 'parent-followup' && e.hasUser), 'queued user input absent from model context');
      assert(timeline.find(e => e.type === 'receipt-persisted').n < timeline.find(e => e.type === 'parent-followup').n);
      assert(timeline.filter(e => e.type === 'message_end' && e.message === 'forge-wake').length <= 2, 'duplicate wake');
    } else {
      const wakeCountBeforeAbort = timeline.filter(e => e.type === 'message_end' && e.message === 'forge-wake').length;
      send({ id:'abort', type:'abort' });
      await wait(() => events.some(e => e.type === 'response' && e.id === 'abort'), 'abort response');
      assert(events.find(e => e.id === 'abort').success, 'abort failed'); mark('abort-confirmed');
      await wait(() => timeline.some(e => e.type === 'agent_settled' && e.aborted), 'aborted settlement');
      release('worker'); release('parent');
      await wait(() => (snapshot().receipts || []).length === 1, 'late receipt'); await delay(1500);
      assert.equal(snapshot().receipts[0].consumed, 0, 'late receipt was consumed');
      const receiptWake = snapshot().wakes.find(w => w.wake_id === snapshot().receipts[0].receipt_id); assert(receiptWake && receiptWake.state === 'pending', 'late wake not preserved');
      assert.equal(timeline.filter(e => e.type === 'message_end' && e.message === 'forge-wake').length, wakeCountBeforeAbort, 'late result woke aborted parent');
      assert(!timeline.some(e => e.type === 'parent-followup'), 'parent restarted after abort');
      send({ id:'resume', type:'prompt', message:'/goal resume goal-race' });
      await wait(() => events.some(e => e.type === 'response' && e.id === 'resume'), 'resume response');
      assert(events.find(e => e.id === 'resume').success, 'resume rejected');
      send({ id:'resume-prompt', type:'prompt', message:'Explicitly resume the session.' });
      await wait(() => events.some(e => e.type === 'response' && e.id === 'resume-prompt'), 'resume prompt response');
      assert(events.find(e => e.id === 'resume-prompt').success, 'resume prompt rejected');
      await wait(() => timeline.some(e => e.type === 'parent-followup'), 'explicit user resume');
      await wait(() => timeline.some(e => e.type === 'message_end' && e.message === 'forge-wake' && timeline.indexOf(e) > timeline.findIndex(x => x.type === 'abort-confirmed')), 'pending wake after resume');
      assert(timeline.filter(e => e.type === 'message_end' && e.message === 'forge-wake').length > wakeCountBeforeAbort, 'resume did not deliver a goal continuation wake');
    }
    assert(!events.some(e => e.type === 'extension_error'), 'extension error');
    const net = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    assert(net.every(e => e.kind === 'allowed-loopback' && e.port === port), 'outbound connection attempted');
    child.stdin.end(); await wait(() => child.exitCode !== null, 'Pi exit', 30000);
    assert.equal(child.exitCode, 0, `Pi exit: ${stderr}`);
    const sdk = checkExecutedSdk(coverage);
    outcome = { scenario:name, passed:true, timeline, ledger:snapshot(), versions, sdk, localConnections:net.length, realInference:0 };
  } catch (e) { outcome = { scenario:name, passed:false, error:String(e), timeline, ledger:snapshot(), stderr, serverError:String(serverError || '') }; }
  finally { for (const g of gates.values()) g.resolve(); if (child && child.exitCode === null) { child.stdin.end(); await delay(300); if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide:true }); } server.closeAllConnections(); await new Promise(r => server.close(r)); rmSync(root, { recursive:true, force:true }); }
  console.log(JSON.stringify(outcome)); return outcome.passed;
}
const results = []; for (const name of ['queued-user','abort-delayed-worker']) results.push(await scenario(name));
if (results.some(x => !x)) process.exitCode = 1;
