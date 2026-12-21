// Stage 5 F02 budget-abort host fixture.
//
// A worker that ends its first turn silently with no output or tool activity is
// cut by the session turn limit before any observable work. The host receipt
// must classify it as blocked_budget (not executed / not_executed), reconcile
// marks the task failed, and acceptance is refused.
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
const extension = path.resolve(process.env.PI_FORGE_DIST || path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage5-'));
const agent = path.join(root, 'agent');
const work = path.join(root, 'work');
mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work);
writeFileSync(path.join(work, 'proof.txt'), 'stage5 budget proof');
writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ maxTotalTurnsPerSession: 1 }));
writeFileSync(path.join(agent, 'agents', 'Explore.md'), '---\nname: Explore\ndescription: Offline read-only worker\ntools: read\nmodel: offline-script/script\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl');

const requests = [], events = [], prompts = [];
const phaseDone = new Map();
let confirmations = 0, commandCounter = 0, serverError = '', stderr = '', workerRequests = 0;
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
    if (timeoutHit) throw new Error(`f02-budget global timeout during ${label}`);
    try { return openLedger(sql); } catch (e) { last = e; }
    await sleep(60);
  }
  throw new Error(`ledger read failed after retries (${label}): ${last}`);
};
const stateFor = (object) => {
  try { return openLedger('SELECT state FROM workflows ORDER BY rowid').map(r => JSON.parse(r.state)).find(s => s.object === object); }
  catch { return undefined; }
};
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
      workerRequests++;
      assert(workerRequests === 1, 'budget worker must be cut on its first turn');
      assert(tools.includes('read'), `worker missing read: ${tools}`);
      assert(!tools.some(t => ['Agent', 'get_subagent_result', 'bash', 'edit', 'write', 'powershell'].includes(t)), `unsafe worker tools: ${tools}`);
      assert(JSON.stringify(messages).includes('STAGE5F02B-WORKER-EMPTY'));
      response = { text: '' };
    } else {
      const lastUserIdx = (() => { for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i; return -1; })();
      const lastUser = lastUserIdx >= 0 ? (typeof messages[lastUserIdx].content === 'string' ? messages[lastUserIdx].content : JSON.stringify(messages[lastUserIdx].content)) : '';
      prompts.push(lastUser);
      const tag = (lastUser.match(/STAGE5F02B:([A-Z0-9-]+)/) || [])[1] || '';
      const turn = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : [];
      const called = new Set(turn.filter(x => x.role === 'assistant' && Array.isArray(x.tool_calls)).flatMap(x => x.tool_calls.map(c => c.function?.name)));
      if (tag === 'SETUP') {
        if (!called.has('swarm_begin')) response = toolCall('swarm_begin', { object: 'f02b', objective: 'stage5 budget acceptance case', seats: 1, tasks: [
          { id: 'budget-abort', description: 'STAGE5F02B-WORKER-EMPTY exhaust turns before work', dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['budget proof'], checks: [{ kind: 'contains', file: 'budget-output.txt', text: 'never-created' }] },
        ] });
        else response = { text: 'budget-setup-done' };
      } else response = { text: 'idle' };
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

let versions, child;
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
      } catch (error) { stderr += `\nparse: ${error}`; }
    }
  });
  const sendPrompt = async (id, message) => {
    const tag = (message.match(/STAGE5F02B:([A-Z0-9-]+)/) || [])[1] || '';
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
      console.error(JSON.stringify({ error: 'f02-budget global timeout', stderr: stderr.slice(-800), serverError, workerRequests, prompts: prompts.map(p => p.slice(0, 60)) }));
      process.exit(1);
    }, 120000);

    await sendPrompt('p1', 'STAGE5F02B:SETUP begin the budget acceptance case');
    const settled = await waitUntil(() => {
      const s = stateFor('f02b');
      const t = s?.swarm?.tasks?.[0];
      return t?.state === 'failed' && t.attempts.length === 1 ? s : false;
    }, 45000, 'budget task failed');
    const taskState = settled.swarm.tasks[0];
    const attempts = await readWithRetry('SELECT * FROM attempts ORDER BY rowid', 'budget attempts');
    const receipts = await readWithRetry('SELECT * FROM receipts ORDER BY rowid', 'budget receipts');
    const attempt = attempts[0];
    assert.equal(attempt.accepted, 0);
    // The abort cut the session before a clean stop was confirmed; the ledger
    // keeps that fact (stopped=0, observation unknown) alongside the receipt.
    assert.equal(attempt.stopped, 0);
    assert.equal(attempt.observation_state, 'unknown');
    assert.equal(attempts.length, 1, 'budget abort must not auto-retry');
    const receipt = JSON.parse(receipts[0].result);
    assert.equal(receipt.status, 'aborted');
    assert.equal(receipt.outcome, 'blocked_budget');
    assert.match(receipt.error, /^Session turn limit reached \(1\/1\)/);
    assert.match(receipt.outcomeReason, /^Session turn limit reached \(1\/1\)/);
    assert.match(taskState.attempts[0].report, /Session turn limit reached/);
    assert.equal(existsSync(path.join(work, 'budget-output.txt')), false);

    const notify = await sendSlash('/swarm accept f02b budget-abort', (notices) => notices.find(n => /no reviewable report/.test(n.message || '')), 'budget manual refusal');
    assert.match(notify.message, /Task has no reviewable report/);
    const afterBudgetRefusal = await readWithRetry("SELECT accepted FROM attempts WHERE task_id = '[\"f02b\",\"budget-abort\"]'", 'budget refusal ledger');
    assert.equal(Number(afterBudgetRefusal[0].accepted), 0, 'refused budget task must remain unaccepted');
    const afterReject = await waitUntil(() => {
      const s = stateFor('f02b'); const t = s?.swarm?.tasks?.[0];
      return t?.state === 'failed' && t.attempts[0].evidence === undefined ? s : false;
    }, 15000, 'budget task remains failed after refusal');
    // Even with a trusted rework authorization and budget, an unconfirmed
    // previous writer stop blocks creating another writable attempt.
    await sendSlash('/swarm rework f02b budget-abort 1', (notices) => notices.some(n => /"decisionId"/.test(n.message || '') && /"budget":\s*1/.test(n.message || '')), 'stop-unknown rework authorization');
    await sleep(600);
    const afterRework = await waitUntil(() => {
      const s = stateFor('f02b'); const t = s?.swarm?.tasks?.[0];
      return t?.decision === 'unknown' && /stop is not confirmed/i.test(t.waitReason ?? '') ? s : false;
    }, 15000, 'stop unknown blocks rework');
    const reworkTask = afterRework.swarm.tasks[0];
    assert.equal(reworkTask.attempts.length, 1, 'unconfirmed stop must block a new attempt');
    assert.equal(reworkTask.state, 'failed');
    assert.equal(reworkTask.rework.budget, 1);
    assert.equal(reworkTask.rework.used, 0);
    assert.equal(workerRequests, 1, 'no second worker request may start while stop is unconfirmed');
    const fresh = await readWithRetry('SELECT * FROM attempts ORDER BY rowid', 'budget final attempts');
    assert.equal(fresh.length, 1);
    assert(fresh.every(a => a.accepted === 0 && a.stopped === 0));
    assert.equal(existsSync(path.join(work, 'budget-output.txt')), false);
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
    // One main session and exactly one dispatched Worker; a second dispatch is forbidden.
    const executedSdk = checkExecutedSdk(coverage, 1 + fresh.length);
    console.log(JSON.stringify({
      f02Budget: { outcome: receipt.outcome, status: receipt.status, stopped: attempt.stopped, observation: attempt.observation_state, refusedManualAccept: true, taskState: afterReject.swarm.tasks[0].state, attempts: fresh.length, stopUnknownReworkBlocked: true, reworkDecision: reworkTask.decision },
      workerRequests, confirms: confirmations, localConnections: network.length, outboundAttempts: 0, tokens: 0,
      versions, executedSdk: executedSdk.map(m => ({ name: m.name, version: m.version, calls: m.calls })),
    }));
  } catch (error) {
    try { child.stdin.end(); } catch { /* ignore */ }
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    await sleep(500);
    let state;
    try { state = stateFor('f02b'); } catch { state = 'unreadable'; }
    let ledger;
    try { ledger = { attempts: openLedger('SELECT * FROM attempts ORDER BY rowid'), receipts: openLedger('SELECT * FROM receipts ORDER BY rowid').map(r => ({ dispatch_id: r.dispatch_id, result: r.result })) }; } catch (e) { ledger = String(e); }
    const notifications = events.filter(e => e.type === 'extension_ui_request').map(e => ({ method: e.method, title: e.title, message: e.message?.slice?.(0, 200) }));
    console.error(JSON.stringify({ error: String(error?.message || error), stderr: stderr.slice(-1500), serverError, workerRequests, prompts: prompts.map(p => p.slice(0, 80)), state, ledger, notifications }));
    throw error;
  }
} catch (error) {
  console.error(JSON.stringify({ error: String(error?.message || error), stderr: stderr.slice(-800), serverError }));
  process.exitCode = 1;
} finally {
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
}
