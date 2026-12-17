// Stage 5 real-host gate: F01 §10 rework branch.
//
// Independent real-host run of the writable rework branch:
// - A succeeds and is accepted once; it must never be rerun by later rework.
// - B's first attempt produces a failing check report; without explicit
//   authorization the failed report cannot be replayed as acceptance and no
//   writable retry starts automatically.
// - A trusted `/swarm rework rw b 1` decision creates one bounded attempt; when
//   it fails again the exhausted budget blocks another automatic attempt.
// - A fresh trusted rework decision creates the final attempt; only the latest
//   independent check evidence can accept, while stale failure reports remain
//   preserved and unaccepted in the durable ledger.
// - Reworking accepted A is refused, and A's durable attempt count stays one.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions, checkExecutedSdk } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage5r-'));
const agent = path.join(root, 'agent');
const work = path.join(root, 'work');
mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work);
writeFileSync(path.join(agent, 'agents', 'fixture-writer.md'), '---\nname: fixture-writer\ndescription: Offline fixture writer\ntools: read,write\nmodel: offline-script/script\nextensions: false\nskills: false\n---\nWrite the requested file and return the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl');

const requests = [], childRequests = [], events = [], prompts = [];
const phaseDone = new Map();
let confirmations = 0, commandCounter = 0, serverError = '', stderr = '', scenario = 'setup';
let aRequests = 0, bRequests = 0;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

let timeoutHit = false;
const openLedger = (sql) => {
  const dbPath = path.join(root, 'forge', 'ledger.sqlite');
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare(sql).all(); }
  finally { db.close(); }
};
const readWithRetry = async (sql, label) => {
  let last;
  for (let i = 0; i < 8; i++) {
    if (timeoutHit) throw new Error(`stage5r global timeout during ${label}`);
    try { return openLedger(sql); } catch (e) { last = e; }
    await sleep(60);
  }
  throw new Error(`ledger read failed after retries (${label}): ${last}`);
};
const readStates = () => {
  try { return openLedger('SELECT state FROM workflows ORDER BY rowid').map(r => JSON.parse(r.state)); }
  catch { return []; }
};
const stateFor = (object) => readStates().find(s => s.object === object);
const stateForRetry = async (object) => {
  const rows = await readWithRetry('SELECT state FROM workflows ORDER BY rowid', `state ${object}`);
  return rows.map(r => JSON.parse(r.state)).find(s => s.object === object);
};
const taskFor = (state, id) => state?.swarm?.tasks?.find(t => t.id === id);
const waitUntil = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (serverError) throw new Error(`provider error: ${serverError}`);
    try { const value = await predicate(); if (value) return value; } catch (e) { lastError = e; }
    await sleep(50);
  }
  throw new Error(`timeout waiting for ${label}${lastError ? ` (${lastError})` : ''}; stderr=${stderr.slice(-1200)}`);
};
const waitFor = (predicate, timeoutMs, label) => waitUntil(predicate, timeoutMs, label);

const toolCall = (name, args) => ({ tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
const notificationSince = (start) => events.slice(start).filter(e => e.type === 'extension_ui_request' && e.method === 'notify');

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const c of req) body += c;
    const request = JSON.parse(body); requests.push(request);
    assert.equal(request.model, 'script');
    const tools = (request.tools || []).map(t => t.function?.name);
    const messages = request.messages || [];
    const parent = tools.includes('plan_tick') || tools.includes('Agent');
    let response;
    if (!parent) {
      childRequests.push({ tools, messages });
      assert(tools.includes('write'), `writer worker missing write: ${tools}`);
      assert(!tools.some(t => ['Agent', 'get_subagent_result', 'bash', 'edit'].includes(t)), `unsafe worker tools: ${tools}`);
      const input = JSON.stringify(messages);
      if (input.includes('STAGE5R-WORKER-A')) {
        aRequests++;
        writeFileSync(path.join(work, 'a-output.txt'), 'A-PROOF');
        response = { text: 'A-ACCEPTED-REPORT' };
      } else if (input.includes('STAGE5R-WORKER-B')) {
        bRequests++;
        if (bRequests === 1) {
          writeFileSync(path.join(work, 'b-output.txt'), 'B-BAD-1');
          response = { text: 'B-OLD-REPORT' };
        } else if (bRequests === 2) {
          writeFileSync(path.join(work, 'b-output.txt'), 'B-BAD-2');
          response = { text: 'B-SECOND-REPORT' };
        } else {
          writeFileSync(path.join(work, 'b-output.txt'), 'B-PROOF');
          response = { text: 'B-NEW-REPORT' };
        }
      } else {
        assert.fail(`unexpected worker prompt: ${input.slice(-500)}`);
      }
    } else {
      const lastUserIdx = (() => { for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i; return -1; })();
      const lastUser = lastUserIdx >= 0 ? (typeof messages[lastUserIdx].content === 'string' ? messages[lastUserIdx].content : JSON.stringify(messages[lastUserIdx].content)) : '';
      prompts.push(lastUser);
      const m = lastUser.match(/STAGE5R:([A-Z0-9-]+)/);
      const tag = m ? m[1] : '';
      const turn = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : [];
      const called = new Set(turn.filter(x => x.role === 'assistant' && Array.isArray(x.tool_calls)).flatMap(x => x.tool_calls.map(c => c.function?.name)));
      if (tag === 'R-SETUP') {
        if (!called.has('plan_write')) response = toolCall('plan_write', { object: 'rw', plan: { goal: 'stage5 rework', context: 'rework branch', approach: 'bounded attempts', tasks: ['produce a', 'rework b'], risks: 'none', acceptance: ['proof'], checks: [{ kind: 'contains', file: 'b-output.txt', text: 'B-PROOF' }] } });
        else if (!called.has('swarm_begin')) response = toolCall('swarm_begin', { object: 'rw', objective: 'stage5 rework branch', seats: 2, tasks: [
          { id: 'a', description: 'STAGE5R-WORKER-A produce accepted output', dependencies: [], claims: [{ path: 'a-output.txt', mode: 'write' }], acceptance: ['proof'], checks: [{ kind: 'contains', file: 'a-output.txt', text: 'A-PROOF' }], agent: 'fixture-writer' },
          { id: 'b', description: 'STAGE5R-WORKER-B produce and later rework output', dependencies: [], claims: [{ path: 'b-output.txt', mode: 'write' }], acceptance: ['proof'], checks: [{ kind: 'contains', file: 'b-output.txt', text: 'B-PROOF' }], agent: 'fixture-writer' },
        ] });
        else response = { text: 'rework-setup-done' };
      } else if (tag === 'R-RUN') {
        if (!called.has('plan_approve_run')) response = toolCall('plan_approve_run', { object: 'rw' });
        else response = { text: 'rework-run-done' };
      } else {
        response = { text: 'idle' };
      }
      if (tag && response && !response.tool_calls) phaseDone.set(tag, true);
    }
    const wire = response.tool_calls ? { tool_calls: response.tool_calls } : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id: `fixture-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...wire }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: `fixture-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) { serverError = String(error); res.writeHead(500); res.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port), NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };

let versions, executedSdk, child;
try {
  const coverage = path.join(root, 'coverage');
  versions = checkVersions(pi, env, coverage); env.NODE_V8_COVERAGE = coverage;
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const send = (value) => child.stdin.write(JSON.stringify(value) + '\n');
  let buffer = '';
  child.stderr.on('data', c => { stderr += c; });
  child.stdout.on('data', c => {
    buffer += c;
    let n;
    while ((n = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1);
      if (!line) continue;
      try {
        const e = JSON.parse(line); events.push(e);
        if (e.type === 'extension_ui_request' && e.method === 'confirm') { confirmations++; send({ type: 'extension_ui_response', id: e.id, confirmed: true }); }
        if (e.type === 'extension_ui_request' && e.method === 'input') { confirmations++; send({ type: 'extension_ui_response', id: e.id, value: 'Independent reviewer inspected the reworked artifact' }); }
      } catch (error) { stderr += `\nparse: ${error}`; }
    }
  });
  const sendPrompt = async (id, message) => {
    const tag = (message.match(/STAGE5R:([A-Z0-9-]+)/) || [])[1] || '';
    const deadline = Date.now() + 60000;
    let lastFailure = '';
    while (Date.now() < deadline) {
      if (phaseDone.has(tag)) return;
      send({ id, type: 'prompt', message });
      const start = events.length;
      const outcome = await new Promise((resolve) => {
        const poll = setInterval(() => {
          if (serverError) { clearInterval(poll); resolve({ rejected: { provider: serverError } }); return; }
          const failure = events.slice(start).find(e => e.type === 'response' && e.id === id && !e.success);
          if (failure) { clearInterval(poll); resolve({ rejected: failure }); return; }
          if (phaseDone.has(tag)) { clearInterval(poll); resolve({ settled: true }); }
        }, 50);
      });
      if (outcome.settled) return;
      lastFailure = JSON.stringify(outcome.rejected);
      await sleep(300);
    }
    throw new Error(`prompt ${id} never settled (${tag}): ${lastFailure}`);
  };
  const sendSlash = async (message, predicate, label) => {
    const start = events.length;
    const id = `cmd-${++commandCounter}`;
    send({ id, type: 'prompt', message });
    return waitUntil(async () => predicate(notificationSince(start), events.slice(start)), 30000, label);
  };
  try {
    const timer = setTimeout(() => {
      timeoutHit = true;
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      let states = 'unreadable';
      try { states = openLedger('SELECT state FROM workflows ORDER BY rowid').map(r => JSON.parse(r.state)); } catch { /* best effort */ }
      console.error(JSON.stringify({ error: 'stage5r global timeout', scenario, stderr: stderr.slice(-800), serverError, confirms: confirmations, aRequests, bRequests, states }));
      process.exit(1);
    }, 180000);

    scenario = 'F01-rework';
    await sendPrompt('p1', 'STAGE5R:R-SETUP draft plan and swarm rw');
    await sendPrompt('p2', 'STAGE5R:R-RUN approve and run rw');
    await waitFor(() => {
      const s = stateFor('rw');
      const a = taskFor(s, 'a'), b = taskFor(s, 'b');
      return taskFor(s, 'a')?.state === 'accepted' && b?.state === 'reported' && b.attempts.length === 1 && b.decision === 'needs-decision';
    }, 60000, 'A accepted and B first failed report awaiting decision');
    let state = await stateForRetry('rw');
    assert.equal(aRequests, 1, 'A must run once');
    assert.equal(bRequests, 1, 'B first attempt must not auto-retry');
    let aTask = taskFor(state, 'a'), bTask = taskFor(state, 'b');
    assert.equal(aTask.attempts.length, 1);
    assert.match(aTask.attempts[0].evidence?.[0] ?? '', /sha256=/);
    assert.equal(bTask.attempts.length, 1);
    assert.match(bTask.attempts[0].checkFailure ?? '', /Contains check failed/);
    assert.equal(bTask.attempts[0].report, 'B-OLD-REPORT');
    let rows = await readWithRetry("SELECT * FROM attempts WHERE task_id LIKE '%\"b\"%' ORDER BY rowid", 'B attempts initial');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].stopped, 1);
    assert.equal(rows[0].accepted, 0);

    // Old failed report cannot be accepted by manual report replay.
    await sendSlash('/swarm accept rw b', (notices) => notices.some(n => /Frozen checks failed/.test(n.message || '')), 'old report acceptance refusal');
    await sleep(400);
    state = await stateForRetry('rw');
    bTask = taskFor(state, 'b');
    assert.equal(bTask.state, 'reported');
    assert.equal(bTask.decision, 'needs-decision');
    assert.equal(bTask.attempts.length, 1);
    assert.equal(bRequests, 1, 'no authorization must not auto-create writable rework');
    rows = await readWithRetry("SELECT * FROM attempts WHERE task_id LIKE '%\"b\"%' ORDER BY rowid", 'B attempts after refusal');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].accepted, 0);

    // Accepted A cannot be reworked or rerun.
    const confirmsBeforeA = confirmations;
    await sendSlash('/swarm rework rw a 1', (notices) => notices.some(n => /Accepted tasks cannot be reworked/.test(n.message || '')), 'accepted A rework refusal');
    state = await stateForRetry('rw');
    aTask = taskFor(state, 'a');
    assert.equal(aTask.state, 'accepted');
    assert.equal(aTask.attempts.length, 1);
    assert.equal(aRequests, 1);
    assert.equal(confirmations, confirmsBeforeA, 'accepted rework refusal must not reach confirmation');

    // First trusted rework authorization grants exactly one bounded attempt.
    await sendSlash('/swarm rework rw b 1', (notices) => notices.some(n => /"decisionId"/.test(n.message || '') && /"budget":\s*1/.test(n.message || '')), 'first rework authorization');
    await waitFor(() => {
      const s = stateFor('rw'), b = taskFor(s, 'b');
      return b?.attempts?.length === 2 && b.state === 'reported' && b.decision === 'needs-decision' && /budget exhausted/i.test(b.waitReason ?? '');
    }, 60000, 'first authorized rework fails and budget exhausts');
    assert.equal(bRequests, 2);
    await sleep(500);
    state = await stateForRetry('rw');
    bTask = taskFor(state, 'b');
    assert.equal(bTask.attempts.length, 2, 'exhausted budget must block automatic retry');
    assert.equal(bTask.rework.used, 1);
    assert.equal(bTask.rework.budget, 1);
    assert.match(bTask.attempts[0].checkFailure ?? '', /Contains check failed/);
    assert.match(bTask.attempts[1].checkFailure ?? '', /Contains check failed/);
    assert.equal(bTask.attempts[0].report, 'B-OLD-REPORT');
    assert.equal(bTask.attempts[1].report, 'B-SECOND-REPORT');
    rows = await readWithRetry("SELECT * FROM attempts WHERE task_id LIKE '%\"b\"%' ORDER BY rowid", 'B attempts after exhausted');
    assert.equal(rows.length, 2);
    assert(rows.every(r => r.stopped === 1 && r.accepted === 0), 'failed rework attempts must remain stopped and unaccepted');

    // Fresh trusted rework decision creates final attempt; only latest evidence accepts.
    await sendSlash('/swarm rework rw b 1', (notices) => notices.some(n => /"decisionId"/.test(n.message || '') && /"budget":\s*1/.test(n.message || '')), 'second rework authorization');
    await waitFor(() => taskFor(stateFor('rw'), 'b')?.state === 'accepted' && taskFor(stateFor('rw'), 'b')?.attempts?.length === 3, 60000, 'final rework attempt accepted');
    state = await stateForRetry('rw');
    aTask = taskFor(state, 'a'); bTask = taskFor(state, 'b');
    assert.equal(aRequests, 1, 'accepted A was rerun');
    assert.equal(bRequests, 3);
    assert.equal(aTask.attempts.length, 1);
    assert.equal(aTask.state, 'accepted');
    assert.equal(bTask.attempts.length, 3);
    assert.match(bTask.attempts[0].checkFailure ?? '', /Contains check failed/);
    assert.equal(bTask.attempts[0].evidence, undefined);
    assert.match(bTask.attempts[1].checkFailure ?? '', /Contains check failed/);
    assert.equal(bTask.attempts[1].evidence, undefined);
    assert.match(bTask.attempts[2].evidence?.[0] ?? '', /sha256=/);
    assert(!JSON.stringify(bTask.attempts[2].evidence).includes('B-OLD-REPORT'), 'old report leaked into acceptance');
    assert(!JSON.stringify(bTask.attempts[2].evidence).includes('B-SECOND-REPORT'), 'second report leaked into acceptance');
    rows = await readWithRetry("SELECT * FROM attempts WHERE task_id LIKE '%\"b\"%' ORDER BY rowid", 'B attempts final');
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(r => r.accepted), [0, 0, 1]);
    assert(rows.every(r => r.stopped === 1), 'B attempts must all be stopped');
    assert.match(rows[2].evidence ?? '', /contains.*sha256=/);
    assert(!/B-OLD-REPORT|B-SECOND-REPORT/.test(rows[2].evidence ?? ''));
    const aRows = await readWithRetry("SELECT * FROM attempts WHERE task_id LIKE '%\"a\"%' ORDER BY rowid", 'A attempts final');
    assert.equal(aRows.length, 1);
    assert.equal(aRows[0].accepted, 1);

    clearTimeout(timer);
    const network = existsSync(networkLog) ? readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port), `unexpected network: ${JSON.stringify(network.slice(0, 3))}`);
    for (const e of events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) {
      if (e.message.provider) assert.equal(e.message.provider, 'offline-script');
      if (e.message.usage) assert.equal(e.message.usage.totalTokens, 0);
    }
    assert(!events.some(e => e.type === 'extension_error'), 'extension_error emitted');
    child.stdin.end();
    const exitCode = await new Promise(resolve => {
      let done = false;
      child.on('exit', code => { if (!done) { done = true; resolve(code); } });
      setTimeout(() => { if (!done) { done = true; spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); resolve(null); } }, 8000).unref?.();
    });
    assert.equal(exitCode, 0, `child did not exit cleanly (code ${exitCode}); stderr=${stderr.slice(-800)}`);
    executedSdk = checkExecutedSdk(coverage);
    const summary = {
      rework: {
        noAuthNoAutoRetry: true,
        oldReportReplayRefused: true,
        acceptedANotRerun: true,
        acceptedAReworkRefused: true,
        budgetExhaustionBlocked: true,
        finalAttemptEvidenceOnly: true,
        bAttempts: 3, aAttempts: 1, aRequests, bRequests,
      },
      confirms: confirmations, childRequests: childRequests.length, prompts: prompts.length,
      localConnections: network.length, outboundAttempts: 0, tokens: 0, versions,
      executedSdk: executedSdk.map(m => ({ name: m.name, version: m.version, calls: m.calls })),
    };
    console.log(JSON.stringify(summary));
  } catch (error) {
    try { child.stdin.end(); } catch { /* ignore */ }
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    await sleep(500);
    let states = 'unreadable';
    try { states = openLedger('SELECT state FROM workflows ORDER BY rowid').map(r => JSON.parse(r.state)); } catch (e) { states = `unreadable: ${String(e?.message || e)}`; }
    const toolCalls = events.filter(e => e.type === 'tool_execution_end').map(e => ({ tool: e.toolName, isError: e.isError, result: e.result?.content?.[0]?.text?.slice(0, 200) }));
    const notifications = events.filter(e => e.type === 'extension_ui_request').map(e => ({ method: e.method, title: e.title, message: e.message?.slice?.(0, 200) }));
    console.error(JSON.stringify({ error: String(error?.message || error), scenario, stderr: stderr.slice(-1500), serverError, confirms: confirmations, aRequests, bRequests, prompts: prompts.map(p => p.slice(0, 80)), states, toolCalls, notifications }));
    throw error;
  }
} catch (error) {
  console.error(JSON.stringify({ error: String(error?.message || error), stderr: stderr.slice(-800), serverError }));
  process.exitCode = 1;
} finally {
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
}
