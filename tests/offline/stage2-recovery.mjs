import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv, assertLoopbackOnly } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';
import { resolveRole } from '../../src/forge/role-resolution.ts';
import { ForgeLedger, LEDGER_SCHEMA_VERSION, canonicalClaimPath, runIdFor } from '../../src/forge/ledger.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(process.env.PI_FORGE_DIST || path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage2-recovery-'));
const fsState = createIsolatedEnv(root);
const agent = fsState.agent;
const work = path.join(root, 'work'); mkdirSync(work);
writeFileSync(path.join(work, 'input.txt'), 'stage2 input\n');
writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script' }));
mkdirSync(path.join(agent, 'agents'));
writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), '---\nname: fixture-reader\ndescription: Stage2 fixture reader\ntools: read\nextensions: false\nskills: false\n---\nRead input.txt and return the scripted result.\n');

const requests = [];
let serverFailure;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const part of req) body += part;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(t => t.function?.name);
    const input = JSON.stringify(request.messages || []);
    const parent = tools.includes('Agent');
    requests.push({ parent, tools, input: input.slice(0, 400) });
    const content = parent ? 'script-parent-response' : 'stage2-worker-result';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ id: `fixture-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id: `fixture-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) { serverFailure = error; res.writeHead(500); res.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = { ...fsState.env, OFFLINE_LOCAL_PORT: String(port) };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(test, label, timeout = 120000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (serverFailure) throw serverFailure; const value = test(); if (value) return value; await wait(50); }
  throw new Error(`timeout waiting for ${label}`);
}
mkdirSync(fsState.env.PI_FORGE_DATA_DIR, { recursive: true });
const ledgerFile = path.join(fsState.env.PI_FORGE_DATA_DIR, 'ledger.sqlite');
function dbSnapshot() {
  if (!existsSync(ledgerFile)) return { attempts: [], receipts: [], runs: [], workflows: [] };
  const db = new DatabaseSync(ledgerFile, { readOnly: true });
  try { return Object.fromEntries(['runs', 'attempts', 'receipts', 'workflows', 'schema'].map(t => [t, t === 'schema' ? (db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value ?? null) : db.prepare(`SELECT * FROM ${t}`).all()])); }
  finally { db.close(); }
}
const role = resolveRole({ role: 'fixture-reader', parent: { model: 'offline-script/script', reasoning: 'off' },
  host: { modelOverride: 'offline-script/script' }, sources: { projectTrusted: true, global: [{
    name: 'fixture-reader', source: 'global', description: 'Stage2 fixture reader', enabled: true,
    builtinToolNames: ['read'], toolsSpecified: true, extensions: false, skills: false, promptMode: 'replace',
    systemPrompt: 'Read input.txt and return the scripted result.',
  }] } });
function workflowState(session, object, runId) {
  return { session, object, roleDigests: { t1: role.digest }, generation: 0, mode: 'swarm', paused: false, stopped: false, consumed: [],
    swarm: { version: 1, runId, owner: 'fixture', objective: 'stage2 recovery', revision: 1, seats: 1, state: 'active', ownedChildren: [],
      tasks: [{ id: 't1', description: 'Return the scripted worker result', dependencies: [], claims: [{ path: 'input.txt', mode: 'read' }], acceptance: ['result'], agent: 'fixture-reader', state: 'ready', attempts: [] }] } };
}
const sessionFile = session => path.join(root, `${session}.jsonl`);
function bindSession(ledger, project, session) {
  const file = sessionFile(session);
  writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id: session, timestamp: new Date().toISOString(), cwd: work }) + '\n', { flag: 'wx' });
  return ledger.bindSessionRun(project, session, file);
}
function seedReady(session, options = {}) {
  const project = canonicalClaimPath(work);
  const ledger = new ForgeLedger(ledgerFile);
  const runId = bindSession(ledger, project, session);
  ledger.openRun({ runId, project, parentSession: session });
  const generation = ledger.acquireControl(runId, 'fixture-seed');
  ledger.workflowBind(runId, generation, session, 'p', JSON.stringify(workflowState(session, 'p', runId)));
  if (options.keepLocked) ledger.close();
  else { ledger.releaseControl(runId, 'fixture-seed', generation); ledger.close(); }
  return { project, runId };
}
const children = new Set(); const diagnostics = [];
function launch(session, extra = []) {
  const args = ['--mode', 'rpc', '--session', sessionFile(session), '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension, ...extra];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  children.add(child); const state = { child, records: [], stderr: '', exit: undefined }; diagnostics.push(state);
  let buffer = ''; child.stdout.on('data', chunk => { buffer += chunk.toString(); let n; while ((n = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (line) { try { state.records.push(JSON.parse(line)); } catch { state.stderr += `\ninvalid RPC: ${line}`; } } } });
  child.stderr.on('data', chunk => { state.stderr += chunk; }); child.on('error', e => { state.stderr += String(e); }); child.on('exit', (code, signal) => { state.exit = { code, signal }; children.delete(child); });
  state.send = command => child.stdin.write(JSON.stringify(command) + '\n');
  state.send({ type: 'get_state', id: 'ready' });
  return state;
}
async function close(state) {
  if (state.exit) return;
  state.child.stdin.end();
  await until(() => state.exit, 'Pi exit', 15000);
  assert.equal(state.exit.code, 0, state.stderr);
}
let passed = false;
const report = {};
try {
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));

  // R01 positive: pre-existing ready task is not spawned before readiness, then admitted once.
  const sessionA = randomUUID();
  seedReady(sessionA);
  const first = launch(sessionA);
  const firstAttempt = await until(() => {
    // Don't contend with the initial schema transaction by opening a new
    // SQLite connection every 50 ms before dispatch has even begun.
    if (!requests.some(request => !request.parent)) return undefined;
    const snap = dbSnapshot();
    const row = snap.attempts.find(a => a.run_id === runIdFor(canonicalClaimPath(work), sessionA));
    return row && snap.receipts.length >= 1 ? { snap, row } : undefined;
  }, 'ready task admitted and reported once');
  const firstRequests = requests.length;
  assert.equal(firstAttempt.snap.attempts.length, 1, 'expected exactly one attempt on normal startup');
  assert.equal(requests.filter(r => !r.parent).length, 1, 'expected exactly one worker provider request');
  assert.equal(firstAttempt.snap.schema, String(LEDGER_SCHEMA_VERSION), 'ledger schema version must match the current build');
  assert(!first.records.some(r => r.type === 'extension_error'), `extension error: ${JSON.stringify(first.records)} ${first.stderr}`);
  const firstRunId = firstAttempt.row.run_id;
  await close(first);
  report.r01Positive = { attempts: firstAttempt.snap.attempts.length, receipts: firstAttempt.snap.receipts.length, workerRequests: requests.filter(r => !r.parent).length, schema: firstAttempt.snap.schema };

  // R02 restart: same session reopens existing run, does not duplicate the reported attempt or receipt.
  const restarted = launch(sessionA);
  await until(() => restarted.records.some(e => e.id === 'ready' && e.success), 'restarted session ready');
  await close(restarted);
  const afterRestart = dbSnapshot();
  assert.equal(afterRestart.attempts.length, 1, 'restart must not duplicate the attempt');
  assert.equal(afterRestart.receipts.length, 1, 'restart must not duplicate the receipt');
  assert.equal(requests.length, firstRequests, 'reported task must not be redispatched on restart');
  report.r02Restart = { attempts: afterRestart.attempts.length, receipts: afterRestart.receipts.length, newProviderRequests: requests.length - firstRequests };

  // R01 negative: startup cannot acquire control; ready task stays ready with zero attempts/spawn.
  const sessionB = randomUUID();
  seedReady(sessionB, { keepLocked: true });
  const beforeLockedRequests = requests.length;
  const locked = launch(sessionB);
  await until(() => locked.records.some(e => e.method === 'notify' && /run already controlled/.test(String(e.message || ''))) || locked.exit, 'locked run startup error');
  const lockedSnap = dbSnapshot();
  const lockedRun = ledgerRunInfo(ledgerFile, runIdFor(canonicalClaimPath(work), sessionB));
  const lockedWorkflow = lockedSnap.workflows.find(w => w.session_id === sessionB);
  assert.equal(lockedSnap.attempts.filter(a => a.run_id === runIdFor(canonicalClaimPath(work), sessionB)).length, 0, 'locked startup must not create attempts for the locked run');
  assert.equal(JSON.parse(lockedWorkflow.state).swarm.tasks[0].state, 'ready', 'locked startup must not mark ready task failed');
  assert.equal(requests.length, beforeLockedRequests, 'locked startup must not spawn or request models');
  assert.equal(lockedRun.owner, 'fixture-seed');
  await close(locked);
  report.r01Locked = { attemptsForRun: 0, taskState: 'ready', owner: lockedRun.owner, newRequests: requests.length - beforeLockedRequests };

  // R03: historical stopped attempt moves to a target session, real Pi loads target, then disk controller accepts.
  const sessionC = randomUUID(), sessionD = randomUUID();
  const project = canonicalClaimPath(work);
  const runC = runIdFor(project, sessionC), runD = runIdFor(project, sessionD);
  const ledger = new ForgeLedger(ledgerFile);
  assert.equal(bindSession(ledger, project, sessionD), runD);
  ledger.openRun({ runId: runC, project, parentSession: sessionC });
  const gC = ledger.acquireControl(runC, 'fixture-source');
  const stateC = { session: sessionC, object: 'p', generation: 0, mode: 'swarm', paused: false, stopped: false, consumed: [],
    swarm: { version: 1, runId: runC, owner: 'fixture', objective: 'handoff', revision: 1, seats: 1, state: 'active', ownedChildren: [],
      tasks: [{ id: 't1', description: 'Historical task', dependencies: [], claims: [{ path: 'input.txt', mode: 'read' }], acceptance: ['result'], agent: 'fixture-reader', state: 'reported', attempts: [{ number: 1, callId: 'hist', agent: 'fixture-reader', status: 'reported', report: 'stage2-worker-result' }] }] } };
  ledger.workflowBind(runC, gC, sessionC, 'p', JSON.stringify(stateC));
  ledger.reserve({ runId: runC, taskId: JSON.stringify(['p', 't1']), attempt: 1, dispatchId: 'hist', generation: gC }, [{ path: path.join(work, 'input.txt'), mode: 'read' }]);
  ledger.bind('hist', gC, 'child-hist'); ledger.start('hist', gC);
  ledger.recordResult('hist', gC, 'child-hist', 'receipt-hist', JSON.stringify({ status: 'completed', outcome: 'executed', result: 'stage2-worker-result', background: true }));
  ledger.confirmStopped('hist', 'fixture worker exited');
  const stateD = { ...stateC, session: sessionD, generation: 1, swarm: { ...stateC.swarm, runId: runD } };
  ledger.handoffWorkflow(runC, gC, sessionC, 'p', JSON.stringify(stateC), sessionD, JSON.stringify(stateD), 'stage2 fixture handoff');
  ledger.releaseControl(runC, 'fixture-source', gC);
  ledger.close();
  const beforeD = dbSnapshot();
  const targetPi = launch(sessionD);
  await until(() => targetPi.records.some(e => e.id === 'ready' && e.success), 'handoff session ready');
  assert(!targetPi.records.some(e => e.type === 'extension_error'), `target session extension error: ${targetPi.records.filter(e => e.type === 'extension_error')} ${targetPi.stderr}`);
  await close(targetPi);
  const afterD = dbSnapshot();
  assert.equal(afterD.attempts.length, beforeD.attempts.length, 'handoff target must not redispatch historical task');
  assert.equal(afterD.workflows.filter(w => w.session_id === sessionC).length, 0, 'source must not retain workflow object');
  assert.equal(afterD.workflows.filter(w => w.session_id === sessionD).length, 1, 'target must retain workflow object');
  const finalLedger = new ForgeLedger(ledgerFile);
  const gD = finalLedger.acquireControl(runD, 'fixture-target');
  finalLedger.accept('hist', gD, ['independent stage2 proof'], runD);
  assert.equal(finalLedger.getAttempt('hist').accepted_by_run, runD);
  assert.equal(finalLedger.getAttempt('hist').generation, gC);
  assert.throws(() => finalLedger.accept('hist', gD, ['independent stage2 proof'], runC), /stale|control|transferred/);
  finalLedger.releaseControl(runD, 'fixture-target', gD);
  finalLedger.close();
  report.r03 = { targetWorkflows: 1, sourceWorkflows: 0, acceptedByTarget: true, originalGeneration: gC, transferGeneration: gD };
  report.versions = versions;
  report.loopbackConnections = assertLoopbackOnly(fsState.networkLog, port).length;
  report.realInference = 0;
  console.log(JSON.stringify(report));
  passed = true;
} catch (error) {
  const evidence = { error: String(error), stack: error.stack, root, serverError: String(serverFailure || ''), requests, ledger: dbSnapshot(), processes: diagnostics.map(({ records, stderr, exit }) => ({ records, stderr, exit })) };
  writeFileSync(path.join(root, 'failure.json'), JSON.stringify(evidence, null, 2));
  console.error(JSON.stringify({ error: String(error), evidence: path.join(root, 'failure.json') }));
  process.exitCode = 1;
} finally {
  for (const child of children) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => server.close(resolve));
  if (passed) rmSync(root, { recursive: true, force: true });
}
function ledgerRunInfo(file, runId) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId); } finally { db.close(); }
}
