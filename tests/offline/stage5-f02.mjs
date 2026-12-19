// Stage 5 F02 real-host gate: unified acceptance refuses empty executions,
// pre-existing target text, budget aborts and failed frozen checks.
//
// Four swarm tasks run in one object:
//   empty-read   -- outcome not_executed with the check target already present
//   pre-existing -- outcome executed, target text existed before the attempt
//   bad-check    -- read-only contains check fails twice (bounded auto retry)
//   budget-abort -- role max_turns=1 loops with a denied tool, then aborts
//
// Library/unit tests cover unconfirmed stops and missing outcomes; this fixture
// verifies the real host receipts, bounded retry, trusted interactive
// no-modification acceptance (`/swarm accept`), and refusal of manual
// acceptance when frozen checks failed.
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
const root = mkdtempSync(path.join(here, '.stage5-'));
const agent = path.join(root, 'agent');
const work = path.join(root, 'work');
mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work);
writeFileSync(path.join(work, 'proof.txt'), 'stage5 f02 proof');
writeFileSync(path.join(work, 'existing.txt'), 'already present proof\n');
writeFileSync(path.join(agent, 'agents', 'Explore.md'), '---\nname: Explore\ndescription: Offline read-only worker\ntools: read\nmodel: offline-script/script\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
writeFileSync(path.join(agent, 'agents', 'budget-worker.md'), '---\nname: budget-worker\ndescription: Offline turn-budget worker\ntools: read\nmodel: offline-script/script\nmax_turns: 1\nextensions: false\nskills: false\n---\nAttempt a denied tool until the turn budget cuts the run.\n');
const networkLog = path.join(root, 'network.jsonl');

const REVIEW_EVIDENCE = 'Independent reviewer inspected the artifact and verified delivery';
const requests = [], childRequests = [], events = [], prompts = [];
const phaseDone = new Map();
let confirmations = 0, inputs = 0, commandCounter = 0, serverError = '', stderr = '', budgetCalls = 0;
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
    if (timeoutHit) throw new Error(`f02 global timeout during ${label}`);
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
      childRequests.push({ tools, messages });
      assert(tools.includes('read'), `worker missing read: ${tools}`);
      assert(!tools.some(t => ['Agent', 'get_subagent_result', 'bash', 'edit', 'write', 'powershell'].includes(t)), `unsafe worker tools: ${tools}`);
      const input = JSON.stringify(messages);
      if (input.includes('STAGE5F02-WORKER-EMPTY')) {
        response = { text: '' };
      } else if (input.includes('STAGE5F02-WORKER-PRE')) {
        response = { text: 'worker-claims-wrote-existing.txt' };
      } else if (input.includes('STAGE5F02-WORKER-BAD')) {
        response = { text: 'bad-worker-returned-without-file' };
      } else if (input.includes('STAGE5F02-WORKER-BUDGET')) {
        budgetCalls++;
        assert(budgetCalls <= 12, 'budget worker did not abort under the turn budget');
        // bash is not in this role's tool list; no observable work executes.
        response = toolCall('bash', { command: 'echo should-not-run' });
      } else {
        assert.fail(`unexpected worker prompt: ${input.slice(-500)}`);
      }
    } else {
      const lastUserIdx = (() => { for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i; return -1; })();
      const lastUser = lastUserIdx >= 0 ? (typeof messages[lastUserIdx].content === 'string' ? messages[lastUserIdx].content : JSON.stringify(messages[lastUserIdx].content)) : '';
      prompts.push(lastUser);
      const tag = (lastUser.match(/STAGE5F02:([A-Z0-9-]+)/) || [])[1] || '';
      const turn = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : [];
      const called = new Set(turn.filter(x => x.role === 'assistant' && Array.isArray(x.tool_calls)).flatMap(x => x.tool_calls.map(c => c.function?.name)));
      if (tag === 'SETUP') {
        if (!called.has('swarm_begin')) response = toolCall('swarm_begin', { object: 'f02', objective: 'stage5 f02 acceptance cases', seats: 3, tasks: [
          { id: 'empty-read', description: 'STAGE5F02-WORKER-EMPTY produce nothing', dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['empty delivery proof'], checks: [{ kind: 'contains', file: 'existing.txt', text: 'already present proof' }] },
          { id: 'pre-existing', description: 'STAGE5F02-WORKER-PRE report existing text', dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['no-modification proof'], checks: [{ kind: 'contains', file: 'existing.txt', text: 'already present proof' }] },
          { id: 'bad-check', description: 'STAGE5F02-WORKER-BAD never create target', dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['required file proof'], checks: [{ kind: 'contains', file: 'bad.txt', text: 'required-missing' }] },
        ] });
        else response = { text: 'f02-setup-done' };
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
        if (e.type === 'extension_ui_request' && e.method === 'input') { inputs++; send({ type: 'extension_ui_response', id: e.id, value: REVIEW_EVIDENCE }); }
      } catch (error) { stderr += `\nparse: ${error}`; }
    }
  });
  const sendPrompt = async (id, message) => {
    const tag = (message.match(/STAGE5F02:([A-Z0-9-]+)/) || [])[1] || '';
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
      console.error(JSON.stringify({ error: 'f02 global timeout', stderr: stderr.slice(-800), serverError, budgetCalls, childRequests: childRequests.length, prompts: prompts.map(p => p.slice(0, 60)) }));
      process.exit(1);
    }, 180000);

    await sendPrompt('p1', 'STAGE5F02:SETUP begin the four acceptance cases');
    const settled = await waitUntil(() => {
      const s = stateFor('f02');
      if (!s?.swarm) return false;
      const byId = Object.fromEntries(s.swarm.tasks.map(t => [t.id, t]));
      return byId['empty-read']?.state === 'failed' &&
        byId['pre-existing']?.state === 'reported' &&
        byId['bad-check']?.state === 'reported' && byId['bad-check'].attempts.length === 2 ? s : false;
    }, 60000, 'F02 task outcomes');
    const tasks = Object.fromEntries(settled.swarm.tasks.map(t => [t.id, t]));
    const attempts = await readWithRetry('SELECT * FROM attempts ORDER BY rowid', 'f02 attempts');
    const receipts = await readWithRetry('SELECT * FROM receipts ORDER BY rowid', 'f02 receipts');
    const claims = await readWithRetry('SELECT * FROM claims ORDER BY rowid', 'f02 claims');
    const receiptOf = (a) => JSON.parse(receipts.find(r => r.dispatch_id === a.dispatch_id).result);
    const attemptsOf = (id) => attempts.filter(a => a.task_id === JSON.stringify(['f02', id]));

    // empty-read: completed + not_executed cannot be accepted even though target text exists.
    const emptyTask = tasks['empty-read'];
    const emptyAttempt = attemptsOf('empty-read')[0];
    assert.equal(emptyTask.state, 'failed', 'empty execution must not be reviewable');
    assert.equal(emptyTask.attempts[0].noModification, undefined, 'empty execution must never be marked no-modification');
    assert.equal(emptyAttempt.accepted, 0);
    assert.equal(emptyAttempt.stopped, 1);
    const emptyReceipt = receiptOf(emptyAttempt);
    assert.equal(emptyReceipt.status, 'completed');
    assert.equal(emptyReceipt.outcome, 'not_executed');
    assert.match(emptyReceipt.outcomeReason, /without producing output/);
    assert.equal(readFileSync(path.join(work, 'existing.txt'), 'utf8'), 'already present proof\n');

    // pre-existing: executed worker report + already-satisfied frozen check is
    // not accepted automatically; trusted no-modification review records it.
    const preTask = tasks['pre-existing'];
    const preAttempt = attemptsOf('pre-existing')[0];
    assert.equal(preTask.state, 'reported');
    assert.equal(preAttempt.accepted, 0);
    assert.equal(preAttempt.stopped, 1);
    assert.match(preTask.attempts[0].checkFailure, /^Pre-existing content already satisfied check: existing\.txt/);
    assert.equal(receiptOf(preAttempt).outcome, 'executed');
    assert.equal(preTask.attempts[0].report, 'worker-claims-wrote-existing.txt');

    // bad-check: one read-only auto retry (two attempts total), then no further retry.
    const badAttempts = attemptsOf('bad-check');
    assert.equal(badAttempts.length, 2, 'expected exactly one bounded read-only auto retry');
    assert(badAttempts.every(a => a.stopped === 1 && a.accepted === 0));
    const badTask = tasks['bad-check'];
    assert.equal(badTask.state, 'reported');
    assert.match(badTask.attempts[1].checkFailure, /^Contains check failed: bad\.txt/);
    assert.equal(badTask.attempts[1].evidence, undefined);

    // Claims are released for every stopped attempt; one attempt per task except bad-check.
    assert.equal(attemptsOf('empty-read').length, 1);
    assert.equal(attemptsOf('pre-existing').length, 1);
    assert.equal(claims.filter(c => !attempts.find(a => a.dispatch_id === c.dispatch_id)?.stopped).length, 0);

    // Manual accept of the failed empty task is rejected (not reviewable).
    const emptyNotify = await sendSlash('/swarm accept f02 empty-read', (notices) => notices.find(n => /no reviewable report/.test(n.message || '')), 'empty manual refusal');
    assert.match(emptyNotify.message, /Task has no reviewable report/);
    const emptyAfterRefusal = (await readWithRetry("SELECT accepted FROM attempts WHERE task_id = '[\"f02\",\"empty-read\"]'", 'empty refusal ledger'))[0];
    assert.equal(Number(emptyAfterRefusal.accepted), 0, 'refused empty task must remain unaccepted');

    // Manual accept of failed frozen checks is rejected even with UI approval.
    const badNotify = await sendSlash('/swarm accept f02 bad-check', (notices) => notices.find(n => /Frozen checks failed/.test(n.message || '')), 'failed-check manual refusal');
    assert.match(badNotify.message, /Frozen checks failed: Contains check failed: bad\.txt/);
    const badAfterRefusal = (await readWithRetry("SELECT accepted FROM attempts WHERE task_id = '[\"f02\",\"bad-check\"]'", 'bad-check refusal ledger'))[0];
    assert.equal(Number(badAfterRefusal.accepted), 0, 'refused failed-check task must remain unaccepted');
    const afterBadReject = await waitUntil(() => {
      const s = stateFor('f02'); const t = s?.swarm?.tasks.find(x => x.id === 'bad-check');
      return t?.state === 'reported' && t.attempts[1]?.evidence === undefined ? s : false;
    }, 15000, 'bad-check remains reported after refusal');

    // Trusted interactive acceptance of the pre-existing task records an explicit
    // no-modification decision with independent evidence (not the chat report).
    const inputBefore = inputs, confirmBefore = confirmations;
    const preNotify = await sendSlash('/swarm accept f02 pre-existing', (notices) => notices.find(n => {
      try { const j = JSON.parse(n.message || ''); return j.accepted === true && j.object === 'f02' && j.task === 'pre-existing' && j.mode === 'swarm'; } catch { return false; }
    }), 'trusted no-modification acceptance');
    const preAccepted = JSON.parse(preNotify.message);
    assert.equal(preAccepted.accepted, true); assert.equal(preAccepted.object, 'f02'); assert.equal(preAccepted.task, 'pre-existing'); assert.equal(preAccepted.mode, 'swarm');
    assert.equal(inputs, inputBefore + 1, 'expected one independent evidence prompt');
    assert.equal(confirmations, confirmBefore + 1, 'expected one explicit reviewer confirmation');
    const uiTitles = events.filter(e => e.type === 'extension_ui_request' && e.method === 'input').map(e => e.title);
    assert(uiTitles.at(-1).includes('Independent evidence for: no-modification proof'));
    const accepted = await waitUntil(() => {
      const s = stateFor('f02'); const t = s?.swarm?.tasks.find(x => x.id === 'pre-existing');
      return t?.state === 'accepted' ? s : false;
    }, 20000, 'pre-existing accepted after review');
    const acceptedTask = accepted.swarm.tasks.find(t => t.id === 'pre-existing');
    assert.deepEqual(acceptedTask.attempts[0].evidence, [REVIEW_EVIDENCE]);
    assert.notEqual(acceptedTask.attempts[0].evidence[0], acceptedTask.attempts[0].report);
    assert.equal(acceptedTask.attempts[0].noModification?.trusted, true);
    assert.match(acceptedTask.attempts[0].noModification?.reason, /^Pre-existing content already satisfied check: existing\.txt/);
    assert.deepEqual(acceptedTask.attempts[0].noModification?.checks, ['existing.txt']);
    assert.deepEqual(acceptedTask.attempts[0].noModification?.evidence, [REVIEW_EVIDENCE]);
    const preLedger = (await readWithRetry("SELECT * FROM attempts WHERE task_id = '[\"f02\",\"pre-existing\"]' ORDER BY rowid", 'pre ledger after acceptance'))[0];
    assert.equal(preLedger.accepted, 1);
    assert.deepEqual(JSON.parse(preLedger.evidence), [REVIEW_EVIDENCE]);
    assert.equal(readFileSync(path.join(work, 'existing.txt'), 'utf8'), 'already present proof\n');

    // Confirmed ledger detail: failed tasks remain unaccepted, bad-check evidence absent.
    const finalAttempts = await readWithRetry('SELECT * FROM attempts ORDER BY rowid', 'final f02 attempts');
    assert(finalAttempts.filter(a => a.accepted === 1).length === 1);
    assert.equal(finalAttempts.find(a => a.task_id === JSON.stringify(['f02', 'bad-check'])).accepted, 0);
    assert.equal(finalAttempts.find(a => a.task_id === JSON.stringify(['f02', 'empty-read'])).accepted, 0);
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
    const executedSdk = checkExecutedSdk(coverage);
    console.log(JSON.stringify({
      f02: {
        notExecutedRefused: true, failedCheckRefused: true,
        trustedNoModificationRecorded: true, boundedAutoRetry: 2, badTaskStateAfterRefusal: afterBadReject.swarm.tasks.find(t => t.id === 'bad-check').state,
      },
      receipts: { empty: emptyReceipt.outcome, pre: 'executed', badOutcome: receiptOf(badAttempts[1]).outcome },
      confirms: confirmations, inputs, localConnections: network.length, outboundAttempts: 0, tokens: 0,
      versions, executedSdk: executedSdk.map(m => ({ name: m.name, version: m.version, calls: m.calls })),
    }));
  } catch (error) {
    try { child.stdin.end(); } catch { /* ignore */ }
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    await sleep(500);
    let states = 'unreadable';
    try {
      states = openLedger('SELECT state FROM workflows ORDER BY rowid').map(r => JSON.parse(r.state)).map(s => ({ object: s.object, swarm: s.swarm ? { state: s.swarm.state, tasks: s.swarm.tasks.map(t => ({ id: t.id, state: t.state, attempts: t.attempts.map(a => ({ n: a.number, status: a.status, report: a.report?.slice?.(0, 120), checkFailure: a.checkFailure?.slice?.(0, 160), evidence: a.evidence })) })) } : null }));
    } catch (e) { states = `unreadable: ${String(e?.message || e)}`; }
    let ledger;
    try { ledger = { attempts: openLedger('SELECT * FROM attempts ORDER BY rowid'), receipts: openLedger('SELECT * FROM receipts ORDER BY rowid').map(r => ({ dispatch_id: r.dispatch_id, result: r.result.slice(0, 220) })) }; } catch (e) { ledger = String(e); }
    const notifications = events.filter(e => e.type === 'extension_ui_request').map(e => ({ method: e.method, title: e.title, message: e.message?.slice?.(0, 200) }));
    console.error(JSON.stringify({ error: String(error?.message || error), stderr: stderr.slice(-1500), serverError, budgetCalls, confirms: confirmations, inputs, childRequests: childRequests.length, prompts: prompts.map(p => p.slice(0, 80)), states, ledger, notifications }));
    throw error;
  }
} catch (error) {
  console.error(JSON.stringify({ error: String(error?.message || error), stack: error?.stack?.split('\n').slice(0, 4), stderr: stderr.slice(-800), serverError }));
  process.exitCode = 1;
} finally {
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
}
