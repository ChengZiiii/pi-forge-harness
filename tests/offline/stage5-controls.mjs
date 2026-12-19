// Stage 5 real-host gate: F03 close order / early close, F04 commands, 5.2 digests.
//
// Scenario A (F03): two-task swarm (five-first slow, five-second depends on
// five-first). After approval while five-first runs and five-second is ready,
// the parent ticks task 1 and calls plan_close early. The early close must
// return explicit gaps, must not mark the plan done, must not break dispatch of
// five-second, and must not write planCompletion. After both tasks are accepted
// the legal close order (execution layer -> Plan -> Goal) succeeds.
//
// Scenario B (F04): `/swarm pause|resume|stop` drive a live object while
// `/crew pause` on that swarm is rejected by ownership. Pause stops new
// dispatch, the in-flight worker still writes its receipt but does not accept
// while paused; resume accepts without rerunning; stop affects only the owned
// object, revokes authorization and blocks late approve_run. `/swarm help`
// matches the real registration.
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
writeFileSync(path.join(work, 'proof.txt'), 'stage5 fixture proof');
writeFileSync(path.join(agent, 'agents', 'Explore.md'), '---\nname: Explore\ndescription: Offline controls worker\ntools: read\nmodel: offline-script/script\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
const networkLog = path.join(root, 'network.jsonl');

const requests = [], childRequests = [], events = [], prompts = [];
const phaseDone = new Map(); // STAGE5 tag -> provider emitted final text for it
let confirmations = 0, commandCounter = 0, serverError = '', stderr = '', scenario = 'setup';
let releaseFirst = false; // A: release the slow first worker after early close
let pauseIssued = false; // B: release the in-flight worker after pause committed
let crewPauseIssued = false; // C: release the crew in-flight worker after /crew pause
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// While the child pi holds the WAL ledger, a readOnly open can transiently
// fail on Windows (SQLITE_IOERR_SHMOPEN -> "disk I/O error"). Pollers treat a
// failed read as "not yet"; strict callers use readWithRetry.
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
    if (timeoutHit) throw new Error(`stage5 global timeout during ${label}`);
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
const attempts = () => {
  try { return openLedger('SELECT * FROM attempts ORDER BY rowid'); }
  catch { return []; }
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
      assert(tools.includes('read'), `worker missing read: ${tools}`);
      assert(!tools.some(t => ['Agent', 'get_subagent_result', 'bash', 'edit', 'write'].includes(t)), `unsafe worker tools: ${tools}; last=${JSON.stringify(messages.at(-1)?.content).slice(0, 300)}; request=${requests.length}`);
      const input = JSON.stringify(messages);
      if (input.includes('STAGE5-WORKER-FIRST')) {
        const until = Date.now() + 30000;
        while (!releaseFirst && Date.now() < until) await sleep(50);
        assert(releaseFirst, 'first worker released by early-close phase');
        writeFileSync(path.join(work, 'five-first.txt'), 'stage5 fixture proof');
        response = { text: 'first-worker-returned' };
      } else if (input.includes('STAGE5-WORKER-SECOND')) {
        // 5.2: the dependent prompt carries only the accepted first summary and
        // the ledger proves first was accepted and stopped before this request.
        const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
        try {
          const rows = db.prepare('SELECT * FROM attempts ORDER BY rowid').all();
          assert.equal(rows.length, 2, 'second dispatch must follow first attempt');
          assert.equal(rows[0].accepted, 1, 'second started before first acceptance');
          assert.equal(rows[0].stopped, 1, 'second started before first stop confirmation');
          assert.match(rows[0].evidence, /contains.*sha256=/);
        } finally { db.close(); }
        assert(input.includes('five-first [accepted]'), 'second prompt lacks accepted dependency state');
        assert(input.includes('first-worker-returned'), 'second prompt lacks accepted dependency summary');
        assert(!/five-first \[(ready|running|reported)\]/.test(input), 'second prompt leaked unaccepted dependency');
        writeFileSync(path.join(work, 'five-second.txt'), 'stage5 fixture proof');
        response = { text: 'second-worker-returned' };
      } else if (input.includes('STAGE5-WORKER-CTRL')) {
        const until = Date.now() + 30000;
        while (!pauseIssued && Date.now() < until) await sleep(50);
        assert(pauseIssued, 'ctrl worker released by pause');
        writeFileSync(path.join(work, 'ctrl-output.txt'), 'stage5 fixture proof');
        response = { text: 'ctrl-worker-returned' };
      } else if (input.includes('STAGE5-WORKER-CREW')) {
        const until = Date.now() + 30000;
        while (!crewPauseIssued && Date.now() < until) await sleep(50);
        assert(crewPauseIssued, 'crew worker released by crew pause');
        writeFileSync(path.join(work, 'crew-output.txt'), 'stage5 fixture proof');
        response = { text: 'crew-worker-returned' };
      } else if (input.includes('STAGE5-WORKER-OTHER')) {
        response = { text: 'other-worker-returned' };
      } else {
        assert.fail(`unexpected worker prompt: ${input.slice(-500)}`);
      }
    } else {
      const lastUserIdx = (() => { for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return i; return -1; })();
      const lastUser = lastUserIdx >= 0 ? (typeof messages[lastUserIdx].content === 'string' ? messages[lastUserIdx].content : JSON.stringify(messages[lastUserIdx].content)) : '';
      prompts.push(lastUser);
      const m = lastUser.match(/STAGE5:([A-Z0-9-]+)/);
      const tag = m ? m[1] : '';
      const turn = lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : [];
      const called = new Set(turn.filter(x => x.role === 'assistant' && Array.isArray(x.tool_calls)).flatMap(x => x.tool_calls.map(c => c.function?.name)));
      const turnCallNames = turn.filter(x => x.role === 'assistant' && Array.isArray(x.tool_calls)).flatMap(x => x.tool_calls.map(c => c.function?.name));
      const tickCount = turnCallNames.filter(n => n === 'plan_tick').length;
      if (tag === 'A-SETUP') {
        if (!called.has('plan_write')) response = toolCall('plan_write', { object: 'five', plan: { goal: 'stage5', context: 'controls', approach: 'graph', tasks: ['prove first', 'prove second'], risks: 'none', acceptance: ['proof'], checks: [{ kind: 'contains', file: 'five-second.txt', text: 'stage5 fixture proof' }] } });
        else if (!called.has('swarm_begin')) response = toolCall('swarm_begin', { object: 'five', objective: 'stage5 controls', seats: 2, tasks: [
          { id: 'five-first', description: 'STAGE5-WORKER-FIRST prove first', dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['proof'], checks: [{ kind: 'contains', file: 'five-first.txt', text: 'stage5 fixture proof' }] },
          { id: 'five-second', description: 'STAGE5-WORKER-SECOND prove second', dependencies: ['five-first'], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['proof'], checks: [{ kind: 'contains', file: 'five-second.txt', text: 'stage5 fixture proof' }] },
        ] });
        else response = { text: 'setup-done' };
      } else if (tag === 'A-RUN') {
        if (!called.has('plan_approve_run')) response = toolCall('plan_approve_run', { object: 'five' });
        else response = { text: 'run-done' };
      } else if (tag === 'A-EARLY') {
        // F03: tick and attempt plan_close while tasks are not accepted.
        if (!called.has('plan_tick')) response = toolCall('plan_tick', { object: 'five', task: 1 });
        else if (!called.has('plan_close')) response = toolCall('plan_close', { object: 'five', evidence: [{ criterion: 'proof', pass: true, evidence: 'premature close attempt' }] });
        else response = { text: 'early-done' };
      } else if (tag === 'A-COMPLETE') {
        if (!called.has('swarm_close')) response = toolCall('swarm_close', { object: 'five' });
        else if (tickCount < 1) response = toolCall('plan_tick', { object: 'five', task: 2 });
        else if (!called.has('plan_close')) response = toolCall('plan_close', { object: 'five', evidence: [{ criterion: 'proof', pass: true, evidence: 'five-second.txt contains proof' }] });
        else response = { text: 'complete-done' };
      } else if (tag === 'B-SETUP') {
        if (!called.has('plan_write')) response = toolCall('plan_write', { object: 'ctrl', plan: { goal: 'stage5b', context: 'controls', approach: 'single', tasks: ['work'], risks: 'none', acceptance: ['proof'], checks: [{ kind: 'contains', file: 'ctrl-output.txt', text: 'stage5 fixture proof' }] } });
        else if (!called.has('swarm_begin')) response = toolCall('swarm_begin', { object: 'ctrl', objective: 'stage5 pause/stop', seats: 1, tasks: [
          { id: 'ctrl-slow', description: 'STAGE5-WORKER-CTRL hold until pause', dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['proof'], checks: [{ kind: 'contains', file: 'ctrl-output.txt', text: 'stage5 fixture proof' }] },
        ] });
        else response = { text: 'b-setup-done' };
      } else if (tag === 'B-OTHER') {
        if (!called.has('swarm_begin')) response = toolCall('swarm_begin', { object: 'other', objective: 'ownership control', seats: 1, tasks: [
          { id: 'other-task', description: 'STAGE5-WORKER-OTHER idle other object', dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['proof'] },
        ] });
        else response = { text: 'b-other-done' };
      } else if (tag === 'B-RUN') {
        if (!called.has('plan_approve_run')) response = toolCall('plan_approve_run', { object: 'ctrl' });
        else response = { text: 'b-run-done' };
      } else if (tag === 'B-LATE') {
        if (!called.has('plan_approve_run')) response = toolCall('plan_approve_run', { object: 'ctrl' });
        else response = { text: 'late-done' };
      } else if (tag === 'C-SETUP') {
        // Crew-owned object: crew_begin (not swarm_begin) binds the crew
        // execution layer so /crew control commands own it.
        if (!called.has('plan_write')) response = toolCall('plan_write', { object: 'crewobj', plan: { goal: 'stage5c', context: 'controls', approach: 'single', tasks: ['work'], risks: 'none', acceptance: ['proof'], checks: [{ kind: 'contains', file: 'crew-output.txt', text: 'stage5 fixture proof' }] } });
        else if (!called.has('crew_begin')) response = toolCall('crew_begin', { object: 'crewobj', objective: 'stage5 crew control', seats: 1, tasks: [
          { id: 'crew-slow', description: 'STAGE5-WORKER-CREW hold until crew pause', dependencies: [], wave: 1, claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['proof'], checks: [{ kind: 'contains', file: 'crew-output.txt', text: 'stage5 fixture proof' }] },
        ] });
        else response = { text: 'c-setup-done' };
      } else if (tag === 'C-RUN') {
        if (!called.has('plan_approve_run')) response = toolCall('plan_approve_run', { object: 'crewobj' });
        else response = { text: 'c-run-done' };
      } else {
        response = { text: 'idle' };
      }
      if (tag && response && !response.tool_calls) phaseDone.set(tag, true);
    }
    const wire = response.tool_calls
      ? { tool_calls: response.tool_calls }
      : { content: response.text };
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
        if (e.type === 'extension_ui_request' && e.method === 'input') { confirmations++; send({ type: 'extension_ui_response', id: e.id, value: 'Independent reviewer checked the delivered artifact' }); }
      } catch (error) { stderr += `\nparse: ${error}`; }
    }
  });
  const sendPrompt = async (id, message) => {
    const tag = (message.match(/STAGE5:([A-Z0-9-]+)/) || [])[1] || '';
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
      try { states = openLedger('SELECT state FROM workflows ORDER BY rowid').map(r => JSON.parse(r.state)).map(s => ({ object: s.object, paused: s.paused, stopped: s.stopped, swarm: s.swarm ? { state: s.swarm.state, tasks: s.swarm.tasks.map(t => ({ id: t.id, state: t.state, attempts: t.attempts.length })) } : null, planStatus: s.plan ? (/^status:\s*(\w+)/m.exec(s.plan)?.[1] ?? null) : null })); } catch { /* killed child may hold WAL */ }
      const toolCalls = events.filter(e => e.type === 'tool_execution_end').map(e => ({ tool: e.toolName, isError: e.isError, result: e.result?.content?.[0]?.text?.slice(0, 160) }));
      console.error(JSON.stringify({ error: 'stage5 global timeout', scenario, stderr: stderr.slice(-800), serverError, confirms: confirmations, prompts: prompts.map(p => p.slice(0, 60)), states, toolCalls }));
      process.exit(1);
    }, 180000);

    // ---- Scenario A: F03 early tick/close + legal close order ----
    scenario = 'A';
    await sendPrompt('pA1', 'STAGE5:A-SETUP draft and swarm for five');
    await sendPrompt('pA2', 'STAGE5:A-RUN approve and run five');
    await waitFor(() => {
      const s = stateFor('five');
      return s?.swarm?.tasks?.find(t => t.id === 'five-first')?.state === 'running' &&
        s?.swarm?.tasks?.find(t => t.id === 'five-second')?.state === 'ready';
    }, 30000, 'five-first running and five-second ready');
    await sendPrompt('pA3', 'STAGE5:A-EARLY premature tick and close while task is ready');
    const early = await stateForRetry('five');
    assert(early?.plan && !/^status:\s*done/m.test(early.plan), 'early close must not complete the plan');
    assert.equal(early?.planCompletion, undefined, 'early close must not record plan completion');
    assert.equal(early?.swarm?.tasks?.find(t => t.id === 'five-second')?.state, 'ready', 'early close disturbed ready dependent task');
    const earlyClose = events.filter(e => e.type === 'tool_execution_end' && e.toolName === 'plan_close').at(-1);
    assert(earlyClose, 'early plan_close not executed');
    const earlyText = earlyClose.result?.content?.[0]?.text ?? '';
    assert.match(earlyText, /Execution layer is not closed/);
    assert.match(earlyText, /Execution tasks are not all accepted/);
    assert.equal(earlyClose.isError, false, 'early plan_close should report gaps without throwing');
    releaseFirst = true;
    await waitFor(() => {
      const s = stateFor('five');
      return s?.swarm?.tasks?.every(t => t.state === 'accepted');
    }, 60000, 'both tasks accepted after early close');
    await sendPrompt('pA4', 'STAGE5:A-COMPLETE legal close order');
    const closed = await stateForRetry('five');
    assert.equal(closed?.swarm?.state, 'closed', 'execution layer not closed');
    assert(/^status:\s*done/m.test(closed?.plan ?? ''), 'plan not done after legal close');
    assert(closed?.planCompletion, 'plan completion evidence missing');
    const closes = events.filter(e => e.type === 'tool_execution_end' && e.toolName === 'plan_close');
    assert.equal(closes.at(-1).isError, false, 'legal plan_close should succeed');
    const swarmClose = events.filter(e => e.type === 'tool_execution_end' && e.toolName === 'swarm_close').at(-1);
    assert(swarmClose && !swarmClose.isError, 'execution close failed');
    const order = events.filter(e => e.type === 'tool_execution_end').map(e => e.toolName);
    assert(order.lastIndexOf('swarm_close') < order.lastIndexOf('plan_close'), 'execution layer must close before plan');

    // ---- Scenario B: F04 commands, pause/resume/stop, ownership ----
    scenario = 'B';
    await sendPrompt('pB1', 'STAGE5:B-SETUP draft and swarm for ctrl');
    await sendPrompt('pB2', 'STAGE5:B-OTHER create idle other object');
    await sendPrompt('pB3', 'STAGE5:B-RUN approve and run ctrl');
    await waitFor(() => stateFor('ctrl')?.swarm?.tasks?.[0]?.state === 'running', 30000, 'ctrl-slow running');
    // Ownership: /crew pause must refuse a swarm object without deciding.
    const beforeReject = await stateForRetry('ctrl');
    await sendSlash('/crew pause ctrl', (notices) => notices.some(n => /only operates on crew executions/.test(n.message || '')), 'crew ownership rejection');
    const afterReject = await stateForRetry('ctrl');
    assert.equal(afterReject.generation, beforeReject.generation, 'foreign command mutated the swarm object');
    assert.equal(afterReject.paused, false);
    // Pause via real /swarm command.
    await sendSlash('/swarm pause ctrl', () => stateFor('ctrl')?.paused === true, 'swarm pause');
    pauseIssued = true;
    // In-flight worker still writes its receipt while paused, but no acceptance or refill happens.
    await waitFor(() => stateFor('ctrl')?.swarm?.tasks?.[0]?.state === 'reported', 30000, 'paused in-flight receipt recorded');
    const pausedAttempts = (await readWithRetry("SELECT * FROM attempts WHERE task_id LIKE '%ctrl-slow%' ORDER BY rowid", 'paused attempts')).length;
    assert.equal(pausedAttempts, 1, 'paused state accepted or refilled work');
    assert.equal(existsSync(path.join(work, 'ctrl-output.txt')), true, 'in-flight worker did not complete its output');
    // Resume rechecks remaining tasks and accepts without rerunning.
    await sendSlash('/swarm resume ctrl', () => stateFor('ctrl')?.swarm?.tasks?.[0]?.state === 'accepted', 'swarm resume accepts reported task');
    const resumedAttempts = (await readWithRetry("SELECT * FROM attempts WHERE task_id LIKE '%ctrl-slow%' ORDER BY rowid", 'resumed attempts')).length;
    assert.equal(resumedAttempts, pausedAttempts, 'resume re-dispatched work');
    // Help matches registration.
    const help = await sendSlash('/swarm help', (notices) => notices.find(n => /swarm control/.test(n.message || '')), 'swarm help');
    assert.match(help.message, /\/swarm pause\|resume\|stop/);
    assert.match(help.message, /\/swarm accept/);
    assert.match(help.message, /\/swarm close/);
    // Stop is scoped to the owning object.
    await sendSlash('/swarm stop ctrl', () => stateFor('ctrl')?.stopped === true && stateFor('ctrl')?.swarm?.state === 'stopped', 'swarm stop');
    const stopped = await stateForRetry('ctrl');
    assert.equal(stopped?.executionAuthorization, undefined, 'stop must revoke execution authorization');
    const other = await stateForRetry('other');
    assert.equal(other?.stopped, false, 'stop leaked into another object');
    assert.equal(other?.swarm?.state, 'active', 'stop changed another object execution layer');
    // Late approval is refused on stopped execution.
    await sendPrompt('pB4', 'STAGE5:B-LATE late approve attempt');
    const late = events.filter(e => e.type === 'tool_execution_end' && e.toolName === 'plan_approve_run').at(-1);
    assert.equal(late?.isError, true, 'late approve_run must fail on stopped execution');
    const stoppedAgain = await stateForRetry('ctrl');
    assert.equal(stoppedAgain?.stopped, true);
    assert.equal(stoppedAgain?.executionAuthorization, undefined);

    // ---- Scenario C: crew-owned object pause/resume/stop positive case ----
    scenario = 'C';
    await sendPrompt('pC1', 'STAGE5:C-SETUP draft and crew for crewobj');
    const crewMode = (await stateForRetry('crewobj'))?.mode;
    assert.equal(crewMode, 'crew', `crew_begin did not bind crew mode: ${crewMode}`);
    await sendPrompt('pC2', 'STAGE5:C-RUN approve and run crewobj');
    await waitFor(() => stateFor('crewobj')?.swarm?.tasks?.[0]?.state === 'running', 30000, 'crew-slow running');
    // /swarm must refuse the crew object (mirror of B's /crew-on-swarm refusal).
    const beforeCrewReject = await stateForRetry('crewobj');
    await sendSlash('/swarm pause crewobj', (notices) => notices.some(n => /only operates on swarm executions/.test(n.message || '')), 'swarm ownership rejection on crew object');
    assert.equal((await stateForRetry('crewobj')).generation, beforeCrewReject.generation, 'foreign command mutated the crew object');
    // Pause via the owning /crew command.
    await sendSlash('/crew pause crewobj', () => stateFor('crewobj')?.paused === true, 'crew pause');
    crewPauseIssued = true;
    await waitFor(() => stateFor('crewobj')?.swarm?.tasks?.[0]?.state === 'reported', 30000, 'paused crew in-flight receipt recorded');
    const crewPausedAttempts = (await readWithRetry("SELECT * FROM attempts WHERE task_id LIKE '%crew-slow%' ORDER BY rowid", 'crew paused attempts')).length;
    assert.equal(crewPausedAttempts, 1, 'crew paused state accepted or refilled work');
    assert.equal(existsSync(path.join(work, 'crew-output.txt')), true, 'in-flight crew worker did not complete its output');
    // Resume accepts without rerunning.
    await sendSlash('/crew resume crewobj', () => stateFor('crewobj')?.swarm?.tasks?.[0]?.state === 'accepted', 'crew resume accepts reported task');
    const crewResumedAttempts = (await readWithRetry("SELECT * FROM attempts WHERE task_id LIKE '%crew-slow%' ORDER BY rowid", 'crew resumed attempts')).length;
    assert.equal(crewResumedAttempts, crewPausedAttempts, 'crew resume re-dispatched work');
    // Stop is scoped and revokes authorization.
    await sendSlash('/crew stop crewobj', () => stateFor('crewobj')?.stopped === true && stateFor('crewobj')?.swarm?.state === 'stopped', 'crew stop');
    const crewStopped = await stateForRetry('crewobj');
    assert.equal(crewStopped?.executionAuthorization, undefined, 'crew stop must revoke execution authorization');
    assert.equal((await stateForRetry('ctrl'))?.stopped, true, 'crew stop leaked into other stopped object');
    assert.equal((await stateForRetry('other'))?.stopped, false, 'crew stop leaked into active other object');
    clearTimeout(timer);

    const finalAttempts = await readWithRetry('SELECT * FROM attempts ORDER BY rowid', 'final attempts');
    assert(finalAttempts.length >= 5, 'expected attempts for first, second, other, ctrl and crew');
    assert(finalAttempts.every(a => a.stopped === 1 && a.state === 'reported'), 'unconfirmed or unsettled attempt left behind');

    const network = existsSync(networkLog) ? readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port), `unexpected network: ${JSON.stringify(network.slice(0, 3))}`);
    for (const e of events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) {
      if (e.message.provider) assert.equal(e.message.provider, 'offline-script');
      if (e.message.usage) assert.equal(e.message.usage.totalTokens, 0);
    }
    assert(!events.some(e => e.type === 'extension_error'), 'extension_error emitted');
    for (const e of events) assert(!(e.type === 'tool_execution_end' && e.toolName === 'swarm_update' && /forged/.test(JSON.stringify(e))), 'forged updates not accepted');
    child.stdin.end();
    const exitCode = await new Promise(resolve => {
      let done = false;
      child.on('exit', code => { if (!done) { done = true; resolve(code); } });
      setTimeout(() => { if (!done) { done = true; spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); resolve(null); } }, 8000).unref?.();
    });
    assert.equal(exitCode, 0, `child did not exit cleanly (code ${exitCode}); stderr=${stderr.slice(-800)}`);
    executedSdk = checkExecutedSdk(coverage);
    const summary = {
      scenarioA: { earlyCloseBlocked: true, planNotDone: true, dispatchPreserved: true, legalCloseDone: true, acceptedDigestsCarried: true },
      scenarioB: { pauseRecordedInFlight: true, resumeNoRerun: true, ownershipRejected: true, stopScoped: true, stopRevoked: true, lateApproveRefused: true, helpMatched: true },
      scenarioC: { crewPauseRecordedInFlight: true, crewResumeNoRerun: true, crewOwnershipMirrorRejected: true, crewStopRevoked: true },
      confirms: confirmations, childRequests: childRequests.length, prompts: prompts.length,
      localConnections: network.length, outboundAttempts: 0, tokens: 0, versions, executedSdk: executedSdk.map(m => ({ name: m.name, version: m.version, calls: m.calls })),
    };
    console.log(JSON.stringify(summary));
  } catch (error) {
    try { child.stdin.end(); } catch { /* ignore */ }
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    await sleep(500);
    let states = 'unreadable';
    try {
      states = openLedger('SELECT state FROM workflows ORDER BY rowid').map(r => JSON.parse(r.state)).map(s => ({ object: s.object, mode: s.mode, stopped: s.stopped, paused: s.paused, swarm: s.swarm ? { state: s.swarm.state, tasks: s.swarm.tasks.map(t => ({ id: t.id, state: t.state, attempts: t.attempts.length })) } : null, planStatus: s.plan ? (/^status:\s*(\w+)/m.exec(s.plan)?.[1] ?? null) : null }));
    } catch (e) { states = `unreadable: ${String(e?.message || e)}`; }
    const toolCalls = events.filter(e => e.type === 'tool_execution_end').map(e => ({ tool: e.toolName, isError: e.isError, result: e.result?.content?.[0]?.text?.slice(0, 200) }));
    const notifications = events.filter(e => e.type === 'extension_ui_request').map(e => ({ method: e.method, title: e.title, message: e.message?.slice?.(0, 200) }));
    console.error(JSON.stringify({ error: String(error?.message || error), scenario, stderr: stderr.slice(-1500), serverError, confirms: confirmations, prompts: prompts.map(p => p.slice(0, 80)), states, toolCalls, notifications }));
    throw error;
  }
} catch (error) {
  console.error(JSON.stringify({ error: String(error?.message || error), stderr: stderr.slice(-800), serverError }));
  process.exitCode = 1;
} finally {
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
}
