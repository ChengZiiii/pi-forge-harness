// Stage 6 G04 exception matrix: all 12 Plan × execution × Goal combinations
// additionally exercise early close refusal, durable interruption/restart and
// legal close after recovery. Happy-path completion lives in completion-matrix.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions, checkExecutedSdk } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(process.env.PI_FORGE_DIST || path.join(here, '../../src/index.ts'));
const proofText = 'fixture proof';
const proofHash = createHash('sha256').update(proofText).digest('hex');
const inputText = 'stage6 g04 input';
const taskProofHash = createHash('sha256').update(inputText).digest('hex');
const evidenceText = `fixture proof verified; sha256=${proofHash}`;
const containsDetail = `found in proof.txt (${proofText.length} chars)`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const only = process.argv.slice(2).filter(x => !x.startsWith('--'));
let active, serverError, sequence = 0;
const observations = { parentTurns: [], workerTurns: [] };
const requestsTotal = [];

function userText(m) { if (typeof m.content === 'string') return m.content; if (Array.isArray(m.content)) return m.content.map(p => p?.text ?? '').join(''); return ''; }
function lastUser(messages) { for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') return userText(messages[i]); return ''; }
function toolCount(messages, name) { let n = 0; for (const m of messages) if (m.role === 'assistant' && Array.isArray(m.tool_calls)) for (const c of m.tool_calls) if (c.function?.name === name) n++; return n; }
function toolCall(name, args) { return { tool: name, args }; }
function writeStream(res, model, response) {
  const id = `g04-${++sequence}`;
  const delta = response.tool
    ? { tool_calls: [{ index: 0, id: `call-${sequence}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
    : { content: response.text };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

function nextQueueTool(active, messages) {
  for (const [name, args, target, guard] of active.completionQueue) {
    if (guard && !guard()) continue;
    if (toolCount(messages, name) < target) return toolCall(name, args);
  }
  return undefined;
}

function parentResponse(a, messages) {
  const last = lastUser(messages), tag = label => last.includes(`${label}-${a.name}`);
  const remaining = (calls) => calls.find(([name, , target]) => toolCount(messages, name) < target);
  if (tag('PLAN')) {
    const next = remaining(a.planCalls); return next ? toolCall(next[0], next[1]) : { text: 'plan-written' };
  }
  if (tag('SETUP')) {
    const next = remaining(a.setupCalls); return next ? toolCall(next[0], next[1]) : { text: 'setup-complete' };
  }
  if (tag('GOALATTACH')) {
    const next = remaining(a.goalAttachCalls); return next ? toolCall(next[0], next[1]) : { text: 'goal-attach-complete' };
  }
  if (tag('EARLY')) {
    const next = remaining(a.earlyCalls); return next ? toolCall(next[0], next[1]) : { text: 'early-probes-complete' };
  }
  if (tag('WRITE')) {
    if (toolCount(messages, 'write') === 0) { a.writeRequested = true; return toolCall('write', { path: 'proof.txt', content: proofText }); }
    a.proofReady = true; return { text: 'proof-written' };
  }
  if (tag('FINAL')) {
    if (!a.isAccepted()) return { text: 'completion-blocked-awaiting-explicit-acceptance' };
    if (!a.proofReady) return { text: 'completion-blocked-awaiting-proof' };
    const next = nextQueueTool(a, messages); return next ? next : { text: 'final-complete' };
  }
  if (last.includes('Continuation event:')) {
    if (!a.isAccepted()) return { text: 'wake-awaiting-acceptance' };
    if (!a.proofReady) return { text: 'wake-awaiting-proof' };
    const next = nextQueueTool(a, messages); return next ? next : { text: 'wake-settled' };
  }
  return { text: 'parent-idle' };
}

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const c of req) body += c;
    const request = JSON.parse(body); assert.equal(request.model, 'script');
    assert(active, 'request without active G04 case');
    const tools = (request.tools || []).map(t => t.function?.name), messages = request.messages || [];
    requestsTotal.push({ case: active.name, tools });
    let response;
    if (tools.includes('Agent') || tools.includes('plan_tick')) {
      observations.parentTurns.push({ case: active.name, lastUser: lastUser(messages) });
      response = parentResponse(active, messages);
    } else {
      observations.workerTurns.push({ case: active.name, tools });
      assert(tools.includes('read'), `worker missing read: ${tools}`);
      assert(tools.every(t => t === 'read'), `unsafe worker tools: ${tools}`);
      assert(JSON.stringify(messages).includes(active.name), 'worker task mismatch');
      response = { text: `g04-${active.name}-worker-result` };
    }
    writeStream(res, request.model, response);
  } catch (error) { serverError = error; if (!res.headersSent) res.writeHead(500); res.end(String(error)); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const versionRoot = mkdtempSync(path.join(here, '.g04-version-'));
mkdirSync(path.join(versionRoot, 'agent')); mkdirSync(path.join(versionRoot, 'work'));
const versions = checkVersions(pi, { ...process.env, HOME: versionRoot, USERPROFILE: versionRoot, PI_CODING_AGENT_DIR: path.join(versionRoot, 'agent') }, path.join(versionRoot, 'coverage'));
rmSync(versionRoot, { recursive: true, force: true });

const outcomes = [], failures = []; let blockedOutbound = [];

function isolatedEnv(root, agent, networkLog) {
  return {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
    XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'),
    PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: networkLog, OFFLINE_LOCAL_PORT: String(port),
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"`,
  };
}
function readNetwork(log) { return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []; }

async function launch(root, work, agent, env, sessionId, coverage) {
  const args = ['--mode', 'rpc', '--session-id', sessionId, '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env: { ...env, NODE_V8_COVERAGE: coverage }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const events = [], timeline = []; let buffer = '', stderr = '', seq = 0;
  const mark = (type, extra = {}) => timeline.push({ n: ++seq, type, ...extra });
  const send = o => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch { /* killed */ } };
  child.stderr.on('data', c => { stderr += c; });
  child.stdout.on('data', chunk => {
    buffer += chunk; let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim(); buffer = buffer.slice(nl + 1); if (!line) continue;
      try {
        const event = JSON.parse(line); events.push(event);
        if (event.type === 'extension_ui_request' && event.method === 'confirm') send({ type: 'extension_ui_response', id: event.id, confirmed: true });
        if (event.type === 'extension_ui_request' && event.method === 'input') send({ type: 'extension_ui_response', id: event.id, value: `contains "input.txt" "${inputText}"; sha256=${taskProofHash}` });
        if (event.type === 'message_end' && event.message?.customType === 'forge-wake') mark('forge-wake', { wakeId: event.message.details?.wakeId });
        if (event.type === 'agent_settled') mark('agent-settled', { aborted: event.aborted });
        if (event.type === 'tool_execution_end') mark('tool', { tool: event.toolName, isError: Boolean(event.isError), text: (event.result?.content?.[0]?.text ?? JSON.stringify(event.result ?? '')).slice(0, 500) });
      } catch (error) { serverError = error; }
    }
  });
  const waitFor = async (pred, what, ms = 30000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (serverError) throw serverError;
      const value = pred(); if (value) return value;
      if (child.exitCode !== null && child.exitCode !== undefined) throw new Error(`Pi(${what}) exited ${child.exitCode}: ${stderr.slice(-1000)}`);
      await sleep(50);
    }
    throw new Error(`timeout ${what}; timeline=${JSON.stringify(timeline.slice(-10))}; stderr=${stderr.slice(-1000)}`);
  };
  const rpc = async (id, message) => {
    const from = events.length; send({ id, type: 'prompt', message });
    return waitFor(() => { const r = events.slice(from).find(e => e.type === 'response' && e.id === id); if (!r) return undefined; if (!r.success) throw new Error(`${id} rejected: ${JSON.stringify(r)}`); return r; }, `rpc ${id}`);
  };
  const promptAndSettle = async (id, message) => {
    const from = events.length; send({ id, type: 'prompt', message });
    return waitFor(() => {
      const fail = events.slice(from).find(e => e.type === 'response' && e.id === id && !e.success);
      if (fail) throw new Error(`prompt ${id} rejected: ${JSON.stringify(fail)}`);
      const settled = events.slice(from).find(e => e.type === 'agent_settled');
      return settled;
    }, `prompt ${id} settle`, 40000);
  };
  const waitQuiet = async () => {
    if (!timeline.length) return;
    let last = -1, stable = 0;
    for (let i = 0; i < 250; i++) {
      const t = timeline.at(-1);
      if (t?.type === 'agent-settled' && timeline.length === last) { if (++stable >= 4) return; }
      else { stable = 0; last = timeline.length; }
      await sleep(60);
    }
    throw new Error(`timeline not quiet: ${JSON.stringify(timeline.slice(-6))}`);
  };
  const kill = async (graceful = false) => {
    if (child.exitCode === null) {
      if (graceful) {
        try { child.stdin.end(); } catch { /* ignore */ }
        // Allow the same shutdown and V8 coverage flush window as stage2.
        // A forced stop must never count as a successful graceful restart.
        for (let i = 0; i < 300 && child.exitCode === null; i++) await sleep(50);
      }
      if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      await sleep(100);
      if (graceful) assert.equal(child.exitCode, 0, 'Pi failed to shut down gracefully before coverage verification');
    }
  };
  return { child, events, timeline, mark, send, waitFor, rpc, promptAndSettle, waitQuiet, kill, get stderr() { return stderr; } };
}

function defaultExpected(hasPlan, mode, hasGoal) {
  if (!hasPlan && mode === 'solo' && !hasGoal) return null;
  return {
    planDone: hasPlan, executionClosed: mode !== 'solo', goalCompleted: hasGoal,
  };
}

async function runCell(hasPlan, mode, hasGoal) {
  const name = `${hasPlan ? 'plan' : 'none'}-${mode}-${hasGoal ? 'goal' : 'no-goal'}`;
  if (only.length && !only.includes(name)) return;
  const root = mkdtempSync(path.join(here, `.g04-${mode}-`));
  const agent = path.join(root, 'agent'), work = path.join(root, 'work');
  mkdirSync(agent); mkdirSync(path.join(agent, 'agents')); mkdirSync(work);
  writeFileSync(path.join(work, 'input.txt'), inputText);
  writeFileSync(path.join(agent, 'agents', 'Explore.md'), '---\nname: Explore\ndescription: Stage6 G04 worker\ntools: read\nmodel: offline-script/script\nextensions: false\nskills: false\n---\nReturn the scripted result.\n');
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
  const networkLog = path.join(root, 'network.jsonl'), env = isolatedEnv(root, agent, networkLog), dbPath = path.join(root, 'forge', 'ledger.sqlite'), coverage = path.join(root, 'coverage');
  mkdirSync(coverage, { recursive: true });
  const task = { id: 'first', description: `g04-${name}-first`, dependencies: [], ...(mode === 'crew' ? { wave: 1 } : {}), claims: [{ path: 'input.txt', mode: 'read' }], acceptance: ['proof'], checks: [{ kind: 'contains', file: 'input.txt', text: inputText }] };
  const plan = { goal: 'g04', context: 'exceptions', approach: 'close-order', tasks: ['verify'], risks: 'none', acceptance: ['proof'], checks: [{ kind: 'contains', file: 'proof.txt', text: proofText }] };
  const goalChecks = [{ kind: 'contains', file: 'proof.txt', text: proofText }];
  const planCalls = hasPlan ? [['plan_write', { object: name, plan }, 1]] : [];
  const setupCalls = [];
  const goalAttachCalls = [];
  if (mode !== 'solo') setupCalls.push([`${mode}_begin`, { object: name, objective: 'g04 exceptions', seats: 1, tasks: [task] }, 1]);
  if (hasGoal && !hasPlan) {
    if (mode === 'solo') setupCalls.push(['goal_write', { object: name, description: 'Verify fixture proof', checks: goalChecks, maxTurns: 50 }, 1], ['goal_approve', { object: name }, 1]);
    else setupCalls.push(['goal_attach', { object: name, description: 'Verify fixture proof', checks: goalChecks, maxTurns: 50 }, 1]);
  }
  if (hasPlan && hasGoal) goalAttachCalls.push(['goal_attach', { object: name, maxTurns: 50 }, 1]);
  const earlyCalls = [];
  if (hasPlan) earlyCalls.push(['plan_close', { object: name, evidence: [{ criterion: 'proof', pass: true, evidence: 'premature close' }] }, 1]);
  if (mode !== 'solo') earlyCalls.push([`${mode}_close`, { object: name }, 1]);
  if (hasGoal) earlyCalls.push(['goal_complete', { object: name }, 1]);
  const completionQueue = [];
  if (hasPlan) completionQueue.push(['plan_tick', { object: name, task: 1 }, 1]);
  if (mode !== 'solo') completionQueue.push([`${mode}_close`, { object: name }, 2]);
  if (hasPlan) completionQueue.push(['plan_close', { object: name, evidence: [{ criterion: 'proof', pass: true, evidence: evidenceText }] }, 2]);
  if (hasGoal) completionQueue.push(['goal_complete', { object: name }, 2]);
  const activeCase = {
    name, hasPlan, mode, hasGoal, planCalls, setupCalls, goalAttachCalls, earlyCalls, completionQueue,
    proofReady: false,
    isAccepted: () => {
      if (mode === 'solo') return true;
      try { const s = readStates()[0]; return Boolean(s?.swarm?.tasks?.length && s.swarm.tasks.every(t => t.state === 'accepted')); } catch { return false; }
    },
  };
  active = activeCase; serverError = undefined;
  const readStates = () => {
    if (!existsSync(dbPath)) return [];
    try { const db = new DatabaseSync(dbPath, { readOnly: true }); try { db.exec('PRAGMA busy_timeout=500'); return db.prepare('SELECT state FROM workflows ORDER BY rowid').all().map(r => JSON.parse(r.state)); } finally { db.close(); } } catch { return []; }
  };
  const readRun = () => {
    if (!existsSync(dbPath)) return undefined;
    try { const db = new DatabaseSync(dbPath, { readOnly: true }); try { db.exec('PRAGMA busy_timeout=500'); return db.prepare('SELECT run_id,owner,generation FROM runs ORDER BY rowid DESC LIMIT 1').get(); } finally { db.close(); } } catch { return undefined; }
  };
  const readDb = () => {
    if (!existsSync(dbPath)) return { attempts: [], receipts: [] };
    try { const db = new DatabaseSync(dbPath, { readOnly: true }); try { db.exec('PRAGMA busy_timeout=500'); return { attempts: db.prepare('SELECT * FROM attempts ORDER BY rowid').all(), receipts: db.prepare('SELECT * FROM receipts ORDER BY rowid').all() }; } finally { db.close(); } } catch { return { attempts: [], receipts: [] }; }
  };
  const stateOf = () => readStates()[0];
  const sessionId = randomUUID();
  const result = { cell: name, plan: hasPlan ? 'plan' : 'none', execution: mode, goal: hasGoal ? 'on' : 'off' };
  let piRun;
  try {
    // Cell none-solo-no-goal: no workflow layers exist; record N/A reasons and
    // prove no fake workflow / authorization object is created.
    if (!hasPlan && mode === 'solo' && !hasGoal) {
      piRun = await launch(root, work, agent, env, sessionId, coverage);
      let first = piRun.events.length; piRun.send({ id: 'simple', type: 'prompt', message: 'SIMPLE-check' });
      await piRun.waitFor(() => piRun.events.slice(first).find(e => e.type === 'response' && e.id === 'simple'), 'simple prompt');
      await piRun.waitFor(() => piRun.timeline.filter(e => e.type === 'agent-settled').length >= 1, 'simple settle');
      assert.equal(readStates().length, 0, 'ordinary solo without Goal created workflow');
      assert.equal(readDb().attempts.length, 0, 'ordinary solo without Goal produced attempts');
      result.initialAuthorization = 'none';
      result.actualExecution = 'solo (ordinary host turn)';
      result.result = 'passed';
      result.mainRequests = observations.parentTurns.filter(x => x.case === name).length;
      result.subRequests = observations.workerTurns.filter(x => x.case === name).length;
      result.nonexistentLayers = {
        plan: 'N/A: 无 Plan，不创建假 Plan',
        execution: 'N/A: Solo 不创建 Crew/Swarm 执行层',
        goal: 'N/A: 无 Goal，无自动主模型续跑',
        earlyClose: 'N/A: 无工作流层可提前关闭；仅验证不创建虚假工作流',
        interruption: 'N/A: 无持久工作流对象；普通 solo/no-goal 无中断验收层',
      };
      result.earlyClose = { plan: 'N/A', execution: 'N/A', goal: 'N/A' };
      result.interruption = { recovered: true, killed: false, na: true, workerAttemptsBefore: 0, workerAttemptsAfter: 0, duplicateWorkerRequests: 0 };
      result.closeOrder = [];
      await piRun.kill(true);
      piRun = undefined; active = undefined;
      delete activeCase.isAccepted;
      const network = readNetwork(networkLog);
      assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port), 'outbound traffic');
      assert.equal(result.mainRequests, 1, 'ordinary solo/no-goal should be a single main turn');
      assert.equal(result.subRequests, 0);
      outcomes.push(result); console.log(JSON.stringify(result)); return;
    }

    piRun = await launch(root, work, agent, env, sessionId, coverage);
    if (hasPlan) await piRun.promptAndSettle('plane', `PLAN-${name}`);
    if (!hasPlan || setupCalls.length) await piRun.promptAndSettle('setupe', `SETUP-${name}`);
    if (hasPlan) {
      const from = piRun.events.length; piRun.send({ id: 'approver', type: 'prompt', message: `/plan approve-run ${name}` });
      const approval = await piRun.waitFor(() => piRun.events.slice(from).find(e => e.type === 'response' && e.id === 'approver'), 'approve-run response');
      assert(approval.success, `approve-run failed: ${JSON.stringify(approval)}`);
      await piRun.waitFor(() => { const s = readStates()[0]; return s?.plan && /^status:\s*approved$/m.test(s.plan) && s.executionAuthorization; }, 'approved+authorized');
      if (hasGoal) {
        // A receipt changes the workflow snapshot. Start confirmation only after
        // the scheduled Worker reports; never bypass the stale-approval guard.
        if (mode !== 'solo') await piRun.waitFor(() => readStates()[0]?.swarm?.tasks?.some(t => t.state === 'reported'), 'receipt before attachment', 20000);
        await piRun.promptAndSettle('attach', `GOALATTACH-${name}`);
        assert(readStates()[0]?.goal, 'goal attachment did not persist');
      }
    }
    if (mode !== 'solo') await piRun.waitFor(() => { const s = readStates()[0]; return s?.swarm?.tasks?.some(t => t.state === 'reported'); }, 'worker task reported', 20000);
    await piRun.waitQuiet();
    const beforeEarly = piRun.events.length;
    await piRun.promptAndSettle('early', `EARLY-${name}`);
    if (hasGoal) await piRun.waitFor(() => { const s = readStates()[0]; return s?.goal?.completionFailures?.length && s.paused === true && !s.goal.completed; }, 'goal early close refused and paused', 15000);
    const earlyToolEvents = piRun.events.slice(beforeEarly).filter(e => e.type === 'tool_execution_end');
    const earlyResult = {};
    if (hasPlan) {
      const ev = earlyToolEvents.find(e => e.toolName === 'plan_close');
      assert(ev, 'early plan_close missing'); assert.equal(ev.isError, false, 'early plan_close threw instead of reporting gaps');
      const text = JSON.stringify(ev.result); assert(/frozen checks failed|Execution layer is not closed|Execution tasks are not all accepted|Unticked tasks remain/.test(text), `unexpected early plan_close result: ${text}`);
      earlyResult.plan = 'refused: lower layer/check gaps reported';
    } else earlyResult.plan = 'N/A: no Plan layer';
    if (mode !== 'solo') {
      const ev = earlyToolEvents.find(e => e.toolName === `${mode}_close`);
      assert(ev && ev.isError, `early ${mode}_close was not refused`);
      earlyResult.execution = `refused: ${mode}_close reported unfinished tasks`;
    } else earlyResult.execution = 'N/A: Solo has no separate execution layer';
    if (hasGoal) {
      const ev = earlyToolEvents.find(e => e.toolName === 'goal_complete');
      assert(ev && !ev.isError, 'early goal_complete request should be recorded then fail settlement');
      const s = readStates()[0];
      assert.equal(Boolean(s.goal.completed), false, 'early goal_complete completed goal'); assert(s.paused, 'early goal close did not pause execution');
      earlyResult.goal = 'refused at settlement: lower layers/checks incomplete; paused';
    } else earlyResult.goal = 'N/A: no Goal layer';
    const earlyToolNames = earlyToolEvents.map(e => e.toolName).filter(n => n === 'plan_close' || n === `${mode}_close` || n === 'goal_complete');
    const earlyState = stateOf();
    assert.equal(Boolean(earlyState.plan && /^status:\s*done$/m.test(earlyState.plan)), false, 'early close marked plan done');
    assert.notEqual(earlyState.swarm?.state, 'closed', 'early close closed execution');
    assert.equal(readDb().attempts.length, mode === 'solo' ? 0 : 1, 'early close changed attempts');

    // Keep the early-failure execution pause durable across the crash; the
    // recovery restart below clears it only after proof/acceptance readiness.
    const attemptsBeforeInterrupt = readDb().attempts.map(a => ({ dispatch_id: a.dispatch_id, child_id: a.child_id, state: a.state }));
    const workerRequestsBefore = observations.workerTurns.filter(x => x.case === name).length;
    const stateBeforeInterrupt = stateOf();
    assert(stateBeforeInterrupt, 'workflow missing before interruption');
    // Abruptly terminate the host (no graceful shutdown); restart the same Pi
    // session and ledger, then perform the explicit CAS control recovery.
    const crashedRun = readRun(); assert(crashedRun?.owner && Number.isSafeInteger(crashedRun.generation), 'run control snapshot missing');
    await piRun.kill(false);
    piRun = undefined;
    piRun = await launch(root, work, agent, env, sessionId, coverage);
    await piRun.rpc('recover', `/forge recovery control ${crashedRun.owner} ${crashedRun.generation} G04 fixture verified the killed host cannot act`);
    await piRun.waitFor(() => { const r = readRun(); return r && r.owner !== crashedRun.owner && Number(r.generation) > crashedRun.generation; }, 'control recovery moved owner/generation');
    await piRun.waitFor(() => { const s = readStates()[0]; return s && s.object === name; }, 'restart restored workflow');
    await sleep(700);
    await piRun.waitQuiet();
    const stateAfterRestart = stateOf();
    assert(stateAfterRestart, 'state lost on restart');
    assert.deepEqual(readDb().attempts.map(a => a.dispatch_id), attemptsBeforeInterrupt.map(a => a.dispatch_id), 'restart changed attempts');
    assert.equal(observations.workerTurns.filter(x => x.case === name).length, workerRequestsBefore, 'restart duplicated worker request');
    if (hasPlan) assert(stateAfterRestart.plan, 'plan lost on restart');
    if (mode !== 'solo') assert.equal(stateAfterRestart.swarm?.tasks?.[0]?.state, 'reported', 'task state not preserved on restart');
    if (hasGoal) assert(stateAfterRestart.goal?.authorization, 'goal authorization lost on restart');
    result.interruption = {
      recovered: true, killed: true, persisted: true,
      workerAttemptsBefore: attemptsBeforeInterrupt.length, workerAttemptsAfter: readDb().attempts.length,
      duplicateWorkerRequests: observations.workerTurns.filter(x => x.case === name).length - workerRequestsBefore,
      forgedWakeAfterRestart: false,
    };

    // Write the proof only after restart, so early checks/writes stay incomplete.
    await piRun.waitQuiet();
    await piRun.promptAndSettle('write', `WRITE-${name}`);
    await piRun.waitFor(() => existsSync(path.join(work, 'proof.txt')) && readFileSync(path.join(work, 'proof.txt'), 'utf8') === proofText, 'proof written');
    activeCase.proofReady = true;
    await piRun.waitQuiet();
    if (hasGoal) {
      // Resume after durable recovery restores supervision and resets stall
      // accounting; execution pause takes precedence over supervision resume
      // until this explicit trusted execution resume.
      const cmd = mode === 'solo' ? `/plan resume ${name}` : `/${mode} resume ${name}`;
      const from = piRun.events.length;
      piRun.send({ id: 'resume', type: 'prompt', message: cmd });
      const response = await piRun.waitFor(() => piRun.events.slice(from).find(e => e.type === 'response' && e.id === 'resume'), 'resume response');
      assert(response.success, `resume failed: ${JSON.stringify(response)}`);
      await piRun.waitFor(() => { const s = readStates()[0]; return s && s.paused === false; }, 'paused cleared after restart');
      const gfrom = piRun.events.length;
      piRun.send({ id: 'goalresume', type: 'prompt', message: `/goal resume ${name}` });
      const gresume = await piRun.waitFor(() => piRun.events.slice(gfrom).find(e => e.type === 'response' && e.id === 'goalresume'), 'goal resume response');
      assert(gresume.success, `goal resume failed: ${JSON.stringify(gresume)}`);
      await piRun.waitFor(() => { const s = readStates()[0]; return s?.goal && s.paused === false && s.goal.supervisionPaused === false && s.goal.noProgress === 0; }, 'stall accounting reset after explicit resumes');
      await piRun.waitQuiet();
    }
    if (mode !== 'solo') {
      await piRun.waitQuiet();
      const from = piRun.events.length;
      piRun.send({ id: 'accept', type: 'prompt', message: `/${mode} accept ${name} first` });
      const accepted = await piRun.waitFor(() => piRun.events.slice(from).find(e => e.type === 'response' && e.id === 'accept'), 'accept response');
      assert(accepted.success, `accept failed: ${JSON.stringify(accepted)}`);
      await piRun.waitFor(() => activeCase.isAccepted(), 'task accepted after restart', 15000);
      await piRun.waitQuiet();
    }
    if (!hasGoal) await piRun.promptAndSettle('final', `FINAL-${name}`);
    else {
      await sleep(700);
      const states = readStates()[0];
      if (!states?.goal?.completed) await piRun.promptAndSettle('final', `FINAL-${name}`);
    }

    const expected = defaultExpected(hasPlan, mode, hasGoal);
    await piRun.waitFor(() => {
      const s = readStates()[0];
      if (!s) return false;
      if (expected.planDone) {
        if (!/^status:\s*done$/m.test(s.plan ?? '')) return false;
        if (!s.planCompletion?.checks?.length || !s.planCompletion.checks.every(c => c.pass && c.evidence === containsDetail)) return false;
        if (s.approvedDigest !== undefined || s.executionAuthorization !== undefined) return false;
      }
      if (expected.executionClosed) {
        if (s.swarm?.state !== 'closed' || !s.swarm.tasks.every(t => t.state === 'accepted')) return false;
      }
      if (expected.goalCompleted) {
        if (!s.goal?.completed || !s.goal.completionEvidence?.length || !s.goal.completionEvidence.every(c => c.pass && c.evidence === containsDetail)) return false;
      } else if (s.goal) return false;
      return true;
    }, 'terminal after recovery', 15000);

    const finalState = stateOf();
    const finalTools = piRun.events.filter(e => e.type === 'tool_execution_end');
    const finalCloseOrder = finalTools.map(e => e.toolName).filter(n => n === 'plan_close' || n === `${mode}_close` || n === 'goal_complete');
    // After restart we expect the second (legal) attempt of each layer close.
    const legalCloseNames = [hasPlan && 'plan_close', mode !== 'solo' && `${mode}_close`, hasGoal && 'goal_complete'].filter(Boolean);
    for (const layerTool of legalCloseNames) {
      const matching = finalTools.filter(e => e.toolName === layerTool);
      assert.equal(matching.length, 1, `${name}: expected legal ${layerTool} after restart`);
      assert.equal(matching.at(-1).isError, false, `${name}: legal ${layerTool} failed: ${JSON.stringify(matching.at(-1).result)}`);
    }
    if (hasPlan && mode !== 'solo') {
      const seq = finalTools.map(e => e.toolName);
      assert(seq.lastIndexOf(`${mode}_close`) < seq.lastIndexOf('plan_close'), 'execution close must precede plan close');
    }
    if (mode !== 'solo') {
      const db = readDb();
      assert.equal(db.attempts.length, 1, 'attempt count changed after recovery');
      assert.equal(db.attempts[0].accepted, 1, 'task not accepted in ledger');
      assert.equal(db.attempts[0].stopped, 1, 'stopped receipt missing');
    }
    assert(!piRun.events.some(e => e.type === 'extension_error'), 'extension_error');
    const network = readNetwork(networkLog);
    assert(network.every(e => e.kind === 'allowed-loopback' && e.port === port), 'outbound traffic');
    const assistant = piRun.events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
    for (const m of assistant) { assert.equal(m.provider, 'offline-script'); assert.equal(m.usage.totalTokens, 0); }
    await piRun.kill(true); piRun = undefined;
    const sdk = checkExecutedSdk(coverage, 1);

    result.initialAuthorization = hasPlan ? 'plan approved + execution authorization'
      : mode !== 'solo' ? (hasGoal ? 'trusted goal attach on explicit execution plan' : 'trusted crew/swarm begin')
      : 'trusted goal approve';
    result.actualExecution = mode;
    result.result = 'passed';
    result.mainRequests = observations.parentTurns.filter(x => x.case === name).length;
    result.subRequests = observations.workerTurns.filter(x => x.case === name).length;
    result.earlyClose = earlyResult;
    result.earlyCloseOrder = earlyToolNames;
    result.legalCloseOrderFromRestart = finalCloseOrder;
    result.closeOrder = [...earlyToolNames, ...finalCloseOrder];
    result.legalCloseOrder = legalCloseNames;
    result.nonexistentLayers = {
      plan: hasPlan ? 'present' : 'N/A: 无 Plan，不创建假 Plan',
      execution: mode === 'solo' ? 'N/A: Solo 不创建假 Crew/Swarm' : `${mode} present`,
      goal: hasGoal ? 'present' : 'N/A: 无 Goal，不依赖自动续跑收尾',
    };
    result.localConnections = network.length; result.outboundAttempts = 0; result.realModelTokens = 0;
    outcomes.push(result); console.log(JSON.stringify(result));
  } catch (error) {
    const state = readStates()[0] ?? null;
    failures.push(name);
    console.log(JSON.stringify({ cell: name, result: 'failed', error: String(error?.message || error), stack: error?.stack, serverError: serverError ? String(serverError) : null, state, timeline: piRun?.timeline?.slice(-25), events: piRun?.events?.filter(e => ['tool_execution_end', 'extension_error'].includes(e.type)).slice(-20), stderr: piRun?.stderr?.slice(-800) }));
  } finally {
    try { await piRun?.kill(); } catch { /* ignore */ }
    active = undefined; serverError = undefined;
    blockedOutbound = blockedOutbound.concat(readNetwork(networkLog).filter(e => e.kind !== 'allowed-loopback'));
    await sleep(100);
    rmSync(root, { recursive: true, force: true });
  }
}

try {
  console.log(JSON.stringify({ versions }));
  for (const hasPlan of [false, true]) for (const mode of ['solo', 'crew', 'swarm']) for (const hasGoal of [false, true]) await runCell(hasPlan, mode, hasGoal);
  console.log(JSON.stringify({ summary: { total: 12, completed: outcomes.length, failures, blockedOutboundAttempts: blockedOutbound, realModelTokens: 0, outcomes } }));
  if (outcomes.length !== (only.length ? new Set(only).size : 12) || failures.length || blockedOutbound.length) process.exitCode = 1;
} finally {
  server.closeAllConnections(); await new Promise(r => server.close(r));
}
