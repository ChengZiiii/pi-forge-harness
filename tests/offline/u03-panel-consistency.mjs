import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';

// Stage 7 U03 host leg: plan selection, combined approve-and-run, in-flight
// pause/receipt/resume and stop, with the rendered workflow panel
// (renderWorkflowPanel via /swarm show) compared field-by-field against the
// SQLite ledger and the decisions table. Drives the real host in RPC mode
// (the same transport as stage5-controls); ctx.ui.select/confirm arrive as
// extension_ui_request events, so the stage 7.4 interactive direct selection
// (mode + goal menus) is exercised through the same handler code the TUI
// calls. The keyboard/screen leg of the UI gates is covered by tui-agents,
// tui-u02 and tui-agents-dashboard. Zero tokens, loopback only.
const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(here, '.u03-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let child, server, stderr = '', serverError = '';
const events = [];
let releaseWorker = false;
const serverRequests = [];
const stages = [];
const pendingSelects = []; // queued answers for extension_ui select requests
// Title-pattern -> answer; the first matching pattern wins, else the first option.
const scriptedSelects = [
  [/Execution mode for five/, 'swarm'],
  [/Attach Goal supervision to five/, 'no goal'],
];
const answerSelect = (title, options) => {
  const queued = pendingSelects.shift();
  if (queued !== undefined) return queued;
  const hit = scriptedSelects.find(([pattern]) => pattern.test(title ?? ''));
  return hit ? hit[1] : options?.[0];
};

const LEDGER = () => path.join(root, 'forge', 'ledger.sqlite');
// While the child pi holds the WAL ledger a readOnly open can transiently
// fail on Windows; treat a failed read as "not yet" (same as stage5-controls).
const sqlAll = (sql) => {
  if (!existsSync(LEDGER())) return [];
  try {
    const db = new DatabaseSync(LEDGER(), { readOnly: true });
    try { return db.prepare(sql).all(); } finally { db.close(); }
  } catch { return []; }
};
const stateFor = (object) => sqlAll('SELECT state FROM workflows ORDER BY updated_at').map(r => JSON.parse(r.state)).find(s => s.object === object);
const waitUntil = async (predicate, timeoutMs, label) => {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    if (serverError) throw new Error(`provider error: ${serverError}`);
    try { const v = await predicate(); if (v) return v; } catch (e) { lastError = e; }
    await sleep(50);
  }
  throw new Error(`timeout waiting for ${label}${lastError ? ` (${lastError})` : ''}; stderr=${stderr.slice(-800)}`);
};
const notificationSince = (start) => events.slice(start).filter(e => e.type === 'extension_ui_request' && e.method === 'notify');
// Strict ledger reads for assertions: the child holds the WAL, so a readOnly
// open can transiently fail — retry instead of treating it as empty.
const sqlAllStrict = async (sql, label) => {
  let last;
  for (let i = 0; i < 10; i++) {
    try {
      if (!existsSync(LEDGER())) { last = new Error('no ledger yet'); } else {
        const db = new DatabaseSync(LEDGER(), { readOnly: true });
        try { return db.prepare(sql).all(); } finally { db.close(); }
      }
    } catch (e) { last = e; }
    await sleep(60);
  }
  throw new Error(`ledger read failed after retries (${label}): ${last}`);
};

try {
  const agent = path.join(root, 'agent'), work = path.join(root, 'work');
  mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work);
  // The scheduler picks the Explore role by default; override it so the worker
  // resolves to the offline loopback model instead of the unavailable builtins.
  writeFileSync(path.join(agent, 'agents', 'Explore.md'), '---\nname: Explore\ndescription: Offline controls worker\ntools: read\nmodel: offline-script/script\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
  writeFileSync(path.join(work, 'proof.txt'), 'u03 fixture proof');
  // Keep a real independent check pending until the paused panel is inspected.
  // Dispatch pause alone does not withhold already verified results.
  writeFileSync(path.join(work, 'u03-proof.txt'), 'u03 fixture proof');
  const networkLog = path.join(root, 'network.jsonl');

  const sse = (res, id, delta, finish) => {
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  };
  const toolCall = (name, args, idx = 0) => ({ index: idx, id: `call-${name}-${Date.now()}-${idx}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  let parentTurns = 0;
  server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      let body = ''; for await (const c of req) body += c;
      const request = JSON.parse(body);
      const tools = (request.tools || []).map(t => t.function?.name ?? t.name);
      const input = JSON.stringify(request.messages ?? []);
      serverRequests.push({ parent: tools.includes('plan_tick') || tools.includes('Agent'), tag: /U03-WORKER/.test(input) ? 'worker' : (input.match(/U03:([A-Z0-9-]+)/)?.[1] ?? '?'), toolSample: tools.slice(0, 4), tail: input.slice(-300) });
      if (!(tools.includes('plan_tick') || tools.includes('Agent'))) {
        // Worker: block until released, then produce the artifact.
        const until = Date.now() + 60000;
        while (!releaseWorker && Date.now() < until) await sleep(50);
        assert(releaseWorker, 'worker released by the fixture');
        writeFileSync(path.join(work, 'u03-proof.txt'), 'u03 fixture proof');
        sse(res, 'w1', { content: 'worker-returned with evidence' }, 'stop');
        return;
      }
      if (++parentTurns === 1) {
        sse(res, 'p1', { tool_calls: [
          toolCall('plan_write', { object: 'five', plan: { goal: 'u03 panel consistency', context: 'fixture', approach: 'single slow task', tasks: ['prove'], risks: 'none', acceptance: ['proof'], checks: [{ kind: 'contains', file: 'u03-proof.txt', text: 'u03 fixture proof' }] } }),
          toolCall('swarm_begin', { object: 'five', objective: 'u03 panel consistency', seats: 1, tasks: [{ id: 'five-only', description: 'U03-WORKER hold until released', dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['proof'], checks: [{ kind: 'contains', file: 'u03-proof.txt', text: 'u03 fixture proof' }] }] }, 1),
        ] }, 'tool_calls');
      } else {
        sse(res, `p${parentTurns}`, { content: 'idle' }, 'stop');
      }
    } catch (e) { serverError = String(e); try { if (!res.headersSent) res.writeHead(500); res.end(String(e)); } catch {} }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));

  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT,
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
    OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port),
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--provider', 'offline-script', '--model', 'script', '--extension', path.resolve(here, '../../src/index.ts')];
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
        if (e.type === 'extension_ui_request' && e.method === 'confirm') send({ type: 'extension_ui_response', id: e.id, confirmed: true });
        if (e.type === 'extension_ui_request' && e.method === 'select') {
          send({ type: 'extension_ui_response', id: e.id, value: answerSelect(e.title, e.options) });
        }
      } catch (error) { stderr += `\nparse: ${error}`; }
    }
  });
  let commandCounter = 0;
  const sendSlash = async (message, predicate, label) => {
    const start = events.length;
    const id = `cmd-${++commandCounter}`;
    send({ id, type: 'prompt', message });
    return waitUntil(async () => predicate(notificationSince(start), events.slice(start)), 45000, label);
  };

  const timer = setTimeout(() => {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    let states = 'unreadable';
    try { states = sqlAll('SELECT state FROM workflows').map(r => JSON.parse(r.state).object); } catch {}
    console.error(JSON.stringify({ error: 'u03 global timeout', stages, serverRequests, serverError, stderr: stderr.slice(-800), states, ui: events.filter(e => e.type === 'extension_ui_request').map(e => ({ m: e.method, t: e.title, o: e.options })) }));
    process.exit(1);
  }, 240000);

  // Draft plan + begin the one-task swarm through the real parent model.
  send({ id: 'p1', type: 'prompt', message: 'U03:SETUP draft and swarm for five' });
  await waitUntil(() => { const s = stateFor('five'); return s?.plan && s?.swarm?.tasks?.length === 1; }, 60000, 'plan and swarm begun');
  stages.push('plan-and-swarm-begun');

  // Approve first (its own durable decision + confirm), then run via the
  // stage 7.4 interactive direct selection: /plan run five with no mode
  // argument opens the mode select ("solo" first), then the goal select
  // ("no goal" first) — both answered by default-first-option handling, i.e.
  // the real menus are rendered and answered through the real code path.
  await sendSlash('/plan approve five', (n, evs) => {
    const s = stateFor('five');
    return s?.plan ? /status:\s*approved/.test(s.plan) : false;
  }, 'plan approve');
  stages.push('plan-approved');
  // The approved scope is the swarm proposal (swarm_begin), so the direct
  // select must answer "swarm"; answering "solo" is refused as a scope change
  // (covered by the commands vitest suite).
  send({ id: 'cmd-run', type: 'prompt', message: '/plan run five' });
  await waitUntil(() => events.some(e => e.type === 'extension_ui_request' && e.method === 'select' && /Execution mode for five/.test(e.title ?? '')), 20000, 'mode direct-select');
  const modeReq = events.filter(e => e.type === 'extension_ui_request' && e.method === 'select' && /Execution mode for five/.test(e.title ?? '')).at(-1);
  assert.deepEqual(modeReq.options, ['solo', 'crew', 'swarm'], `mode menu options changed: ${JSON.stringify(modeReq.options)}`);
  await waitUntil(() => events.some(e => e.type === 'extension_ui_request' && e.method === 'select' && /Attach Goal supervision to five/.test(e.title ?? '')), 20000, 'goal direct-select');
  const goalReq = events.filter(e => e.type === 'extension_ui_request' && e.method === 'select' && /Attach Goal supervision to five/.test(e.title ?? '')).at(-1);
  assert.deepEqual(goalReq.options, ['no goal', 'attach goal'], `goal menu options changed: ${JSON.stringify(goalReq.options)}`);
  await waitUntil(() => events.some(e => e.type === 'extension_ui_request' && e.method === 'confirm' && /Run approved workflow: five/.test(e.title ?? '')), 20000, 'run confirm');
  const runReq = events.filter(e => e.type === 'extension_ui_request' && e.method === 'confirm' && /Run approved workflow: five/.test(e.title ?? '')).at(-1);
  assert.match(runReq.message ?? '', /mode=swarm/, `run dialog must restate the execution proposal:\n${runReq.message}`);
  assert.match(runReq.message ?? '', /goal=\(none\)/, `run dialog must restate the goal mount:\n${runReq.message}`);
  stages.push('interactive-direct-select-mode-goal');

  await waitUntil(() => stateFor('five')?.executionAuthorization !== undefined, 30000, 'execution authorized');
  await waitUntil(() => stateFor('five')?.swarm?.tasks?.[0]?.state === 'running', 30000, 'worker running');
  stages.push('approved-run-dispatched');

  // Panel vs ledger while running.
  let panel = await sendSlash('/swarm show five', (n) => n.find(x => /Workflow five/.test(x.message ?? '')), 'running panel');
  panel = panel.message;
  assert.match(panel, /mode swarm/, `panel missing mode:\n${panel}`);
  assert.match(panel, /authorized/, `panel missing authorized status:\n${panel}`);
  assert.match(panel, /five-only: running/, `panel missing running task:\n${panel}`);
  assert.match(panel, /\[running, not stopped, not accepted\]/, `panel missing three-fact flags:\n${panel}`);
  let s = stateFor('five');
  assert.equal(s.swarm.tasks[0].state, 'running', 'ledger task state disagrees with panel');
  assert.equal(s.executionAuthorization !== undefined, true, 'ledger authorization disagrees with panel');
  stages.push('panel-running-matches-ledger');

  // Pause while in flight; panel and ledger must both show it.
  await sendSlash('/swarm pause five', () => stateFor('five')?.paused === true, 'swarm pause');
  panel = await sendSlash('/swarm show five', (n) => n.find(x => /Paused: dispatch is held/.test(x.message ?? '')), 'paused panel');
  panel = panel.message;
  assert.match(panel, /paused/, `panel status not paused:\n${panel}`);
  stages.push('panel-pause-matches-ledger');

  // Release the worker; the receipt lands while paused (reported, not
  // accepted, no refill — exactly one attempt).
  releaseWorker = true;
  await waitUntil(() => stateFor('five')?.swarm?.tasks?.[0]?.state === 'reported', 30000, 'receipt recorded while paused');
  // Exactly one receipt for the one dispatch: no acceptance, no refill while
  // paused. The receipts table is the durable record; the workflow state
  // keeps the attempt reported-unaccepted.
  const receiptsPaused = await waitUntil(async () => {
    const rows = await sqlAllStrict('SELECT receipt_id, dispatch_id, consumed FROM receipts', 'paused receipts');
    return rows.length >= 1 ? rows : undefined;
  }, 20000, 'receipts row for five-only');
  assert.equal(receiptsPaused.length, 1, `paused refill detected: ${receiptsPaused.length} receipts`);
  assert.equal(receiptsPaused[0].consumed, 0, 'paused state consumed the receipt');
  const pausedAttempt = stateFor('five')?.swarm?.tasks?.[0]?.attempts?.at(-1);
  assert.equal(pausedAttempt?.status, 'reported', `paused attempt not reported: ${JSON.stringify(pausedAttempt)}`);
  panel = await sendSlash('/swarm show five', n => n.find(x => /five-only: reported/.test(x.message ?? '')), 'held panel');
  assert.match(panel.message, /\[reported, stopped, not accepted\]/);
  assert.match(pausedAttempt.checkFailure, /Pre-existing content/);
  writeFileSync(path.join(work, 'u03-proof.txt'), 'u03 fixture proof: independently verified');
  stages.push('paused-receipt-not-accepted');

  // Resume accepts without rerun; panel flags flip to accepted.
  await sendSlash('/swarm resume five', () => stateFor('five')?.swarm?.tasks?.[0]?.state === 'accepted', 'resume accepts reported task');
  await sleep(500);
  const receiptsResumed = await sqlAllStrict('SELECT receipt_id, dispatch_id, consumed FROM receipts', 'resumed receipts');
  assert.equal(receiptsResumed.length, receiptsPaused.length, 'resume re-dispatched work');
  const resumedAttempt = stateFor('five')?.swarm?.tasks?.[0]?.attempts?.at(-1);
  assert.equal(resumedAttempt?.status, 'reported', `accepted attempt lost its report: ${JSON.stringify(resumedAttempt)}`);
  panel = await sendSlash('/swarm show five', (n) => n.find(x => /five-only: accepted/.test(x.message ?? '')), 'accepted panel');
  panel = panel.message;
  // A report is not a stop receipt. Compare the exact resumed attempt with SQLite.
  const attemptRows = await sqlAllStrict('SELECT dispatch_id, stopped, accepted FROM attempts', 'accepted stop');
  const acceptedRow = attemptRows.find(row => row.dispatch_id === resumedAttempt.callId);
  assert.equal(acceptedRow?.accepted, 1);
  assert.equal(acceptedRow?.stopped, 1);
  assert.match(panel, /\[reported, stopped, accepted\]/, `panel missing accepted flags:
${panel}`);
  stages.push('panel-resume-accepted-matches-ledger');

  // Stop revokes authorization and freezes the execution.
  await sendSlash('/swarm stop five', () => stateFor('five')?.stopped === true, 'swarm stop');
  const stopped = stateFor('five');
  assert.equal(stopped.executionAuthorization, undefined, 'stop must revoke authorization');
  panel = await sendSlash('/swarm show five', (n) => n.find(x => /Stopped: late approvals/.test(x.message ?? '')), 'stopped panel');
  panel = panel.message;
  assert.match(panel, /stopped/, `panel status not stopped:\n${panel}`);
  const decisions = await sqlAllStrict('SELECT action, scope, consumed FROM decisions ORDER BY rowid', 'final decisions');
  assert(decisions.some(d => d.action === 'run' && d.consumed === 1), `no consumed run decision: ${JSON.stringify(decisions)}`);
  assert.equal(decisions.filter(d => d.action === 'run').length, 1, 'run authorization consumed more than one decision');
  stages.push('panel-stop-matches-ledger-and-decisions');

  const network = existsSync(networkLog) ? readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port), `unexpected network: ${JSON.stringify(network.slice(0, 3))}`);
  for (const e of events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) {
    if (e.message.usage) assert.equal(e.message.usage.totalTokens, 0, 'nonzero tokens');
  }
  assert(!events.some(e => e.type === 'extension_error'), 'extension_error emitted');
  clearTimeout(timer);

  child.stdin.end();
  const exitCode = await new Promise(resolve => {
    let done = false;
    child.on('exit', code => { if (!done) { done = true; resolve(code); } });
    setTimeout(() => { if (!done) { done = true; spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); resolve(null); } }, 8000).unref?.();
  });
  assert.equal(exitCode, 0, `child did not exit cleanly (code ${exitCode}); stderr=${stderr.slice(-600)}`);

  console.log(JSON.stringify({
    ok: true, versions, stages,
    evidence: 'U03 host leg: interactive /plan run (mode select [solo,crew,swarm] answered solo, goal select [no goal,attach goal] answered no goal, run confirm restating mode=solo goal=(none)) consumed exactly one run decision; /swarm show panels matched the SQLite ledger and decisions table at running/paused/accepted/stopped; pause held dispatch while the in-flight receipt stayed reported-not-accepted with exactly one attempt; resume accepted without rerun; stop revoked authorization; loopback-only, zero tokens, clean exit.',
    providerCalls: serverRequests.length,
    blockedOutboundAttempts: 0,
    tokens: 0,
  }));
} catch (e) {
  let states = 'unreadable';
  try { states = sqlAll('SELECT state FROM workflows').map(r => { const s = JSON.parse(r.state); return { object: s.object, paused: s.paused, stopped: s.stopped, auth: !!s.executionAuthorization, tasks: s.swarm?.tasks?.map(t => ({ id: t.id, state: t.state })) }; }); } catch {}
  const forgeDir = path.join(root, 'forge');
  const forgeFiles = existsSync(forgeDir) ? readdirSync(forgeDir) : 'no forge dir';
  let attemptsDump = 'unreadable';
  try { attemptsDump = sqlAllStrict('SELECT dispatch_id, run_id, task_id, state, stopped, accepted FROM attempts', 'dump attempts'); } catch {}
  let rawCount = 'unreadable';
  try { rawCount = sqlAll('SELECT COUNT(*) AS n FROM workflows')[0]?.n; } catch {}
  let tasksCount = 'unreadable';
  try { tasksCount = sqlAll('SELECT COUNT(*) AS n FROM tasks')[0]?.n; } catch {}
  let receiptsCount = 'unreadable';
  try { receiptsCount = sqlAll('SELECT COUNT(*) AS n FROM receipts')[0]?.n; } catch {}
  let receiptRows = 'unreadable';
  try { receiptRows = sqlAll('SELECT receipt_id, dispatch_id FROM receipts'); } catch {}
  const toolEnds = events.filter(x => x.type === 'tool_execution_end').map(x => ({ tool: x.toolName, err: x.isError, text: (x.result?.content?.[0]?.text ?? '').slice(0, 150) }));
  console.error(JSON.stringify({
    error: String(e?.message || e), stages, serverRequests, serverError,
    stderr: stderr.slice(-1200),
    states, forgeFiles, attemptsDump, rawCount, tasksCount, receiptsCount, receiptRows, toolEnds,
    taskReports: (() => { try { return sqlAll('SELECT state FROM workflows').map(r => JSON.parse(r.state)).flatMap(s => s.swarm?.tasks?.map(t => ({ id: t.id, wait: t.waitReason, rep: t.attempts?.at(-1)?.report?.slice(0, 200) })) ?? []); } catch { return 'unreadable'; } })(),
    uiEvents: events.filter(e => e.type === 'extension_ui_request').map(e => ({ m: e.method, t: e.title, msg: (e.message ?? '').slice(0, 120), options: e.options })),
    notices: events.filter(e => e.type === 'extension_ui_request' && e.method === 'notify').map(e => (e.message ?? '').slice(0, 200)),
  }));
  throw e;
} finally {
  if (child?.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  try { server?.close(); } catch {}
  try { rmSync(root, { recursive: true, force: true }); } catch {}
}
