import assert from 'node:assert/strict';
// Isolated subset of workflow-launch-rpc: ordinary single-seat Swarm, inherited role.
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkExecutedSdk, checkVersions } from './version-check.mjs';
import { assertLoopbackOnly, assertZeroRealTokens, createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, spawnPiRpc, until } from './rpc-harness.mjs';

// Real Pi RPC acceptance. This loads the built product extension only; it never
// constructs WorkflowLaunchService or injects a scheduler/worker implementation.
// Any missing route or admission boundary is an explicit acceptance failure.
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const extension = path.join(repo, 'dist/index.js');
const scenario = process.argv[2];
const cancel = scenario === "cancel-descendant";
assert(cancel || /^(queue|restart)-(provider|model)$/.test(scenario));
const restart = scenario.startsWith('restart');
const provider = scenario.endsWith('provider') ? 'offline-alternate' : 'offline-script';
const modelId = scenario.endsWith('model') ? 'drift' : 'script';
let restored = false;
const pi = defaultPi;
const root = mkdtempSync(path.join(here, '.workflow-launch-rpc-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
const sourceText = 'Offline Pi workflow fixture. It contains no private or external data.';
writeFileSync(path.join(work, 'brief.md'), sourceText);
const change = path.join(work, 'openspec', 'changes', 'fixture-change');
mkdirSync(path.join(change, 'specs', 'fixture'), { recursive: true });
for (const file of ['proposal.md', 'design.md', 'tasks.md', 'specs/fixture/spec.md']) writeFileSync(path.join(change, file), sourceText);
const proofPath = path.join(work, 'workflow-launch-legacy-task.txt');
const proofText = 'workflow-launch-rpc-worker-proof: exact isolated marker';
const networkLog = path.join(root, 'network.jsonl');
const providerLog = path.join(root, 'provider.jsonl');
const providerRequests = [];
const workerRequests = [];
const providerMessages = [];
const confirmations = [];
const counts = [];
function checkpoint(stage, expectedConfirmations, expectedWorkers, expectedHost = 0) {
  if (serverFailure) throw serverFailure;
  const actual = { stage, confirmations: confirmations.length, worker: workerRequests.length, host: providerRequests.length - workerRequests.length };
  counts.push(actual);
  assert.deepEqual(actual, { stage, confirmations: expectedConfirmations, worker: expectedWorkers, host: expectedHost });
  assert(confirmations.every(entry => entry.confirmed));
}
let expectedConfirmation;
let serverFailure;
let server;
let proc;
let sequence = 0;
const stages = [];

const publicSurface = {
  prepare(objectId, targetId, basisKind, proposal) {
    return `/workflow prepare ${objectId} ${targetId} ${basisKind} ${JSON.stringify(proposal)}`;
  },
  start(ref) { return `/workflow start ${ref}`; },
  defer(ref) { return `/workflow defer ${ref}`; },
  inspect(objectId) { return `/workflow inspect ${objectId}`; },
  legacyBegin(objectId) {
    return `/swarm begin ${objectId} ${JSON.stringify({ objective: 'Verify one actual Pi Worker dispatch', seats: 1, tasks: [{
      id: 'legacy-task', description: 'workflow-launch-rpc-worker-proof: write the exact fixture marker',
      dependencies: [], claims: [{ path: 'workflow-launch-legacy-task.txt', mode: 'write' }],
      acceptance: ['the exact isolated marker exists'], agent: 'fixture-reader',
      checks: [{ kind: 'contains', file: 'workflow-launch-legacy-task.txt', text: proofText }],
    }] })}`;
  },
};

function table(db, name) {
  const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  return exists ? db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all() : [];
}
function ledgerSnapshot() {
  const filename = path.join(root, 'forge', 'ledger.sqlite');
  if (!existsSync(filename)) return { runs: [], workflows: [], attempts: [], receipts: [], claims: [], decisions: [] };
  const db = new DatabaseSync(filename, { readOnly: true });
  try { return Object.fromEntries(['runs', 'workflows', 'attempts', 'receipts', 'claims', 'decisions'].map(name => [name, table(db, name)])); }
  finally { db.close(); }
}
function workflowState(snapshot, objectId) {
  return snapshot.workflows.map(row => { try { return JSON.parse(row.state); } catch { return undefined; } }).find(state => state?.object === objectId);
}
function textOf(event) {
  if (typeof event.message === 'string') return event.message;
  if (typeof event.content === 'string') return event.content;
  return JSON.stringify(event);
}
function notificationText(records, start) {
  return records.slice(start)
    .filter(event => event.type === 'extension_ui_request' && event.method === 'notify')
    .map(textOf).join('\n');
}
function proposal({ supervision = 'none' } = {}) {
  return {
    kind: 'direct', mode: 'swarm', objective: 'Verify a real, isolated Pi workflow start', seats: 1, supervision,
    ...(supervision === 'goal' ? { maxTurns: 10, maxMinutes: 60 } : {}),
    tasks: [{ id: 'service-gate-task', description: 'workflow-launch-service-gate: write an isolated marker', dependencies: [],
      claims: [{ path: 'workflow-launch-service-gate.txt', mode: 'write' }], acceptance: ['the gate marker exists'], agent: 'fixture-reader',
      checks: [{ kind: 'contains', file: 'workflow-launch-service-gate.txt', text: 'service-gate-marker' }] }],
  };
}
async function runCommand(activeProc, command, { confirm = false, title = /.*/, expected = 'Pi extension command', timeout = 30000 } = {}) {
  const start = activeProc.records.length;
  expectedConfirmation = confirm ? title : undefined;
  const id = `workflow-launch-rpc-command-${++sequence}`;
  activeProc.send({ id, type: 'prompt', message: command });
  const response = await activeProc.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `${expected} RPC response`, { timeout });
  assert.equal(response.success, true, `${expected}: ${JSON.stringify(response)}`);
  await until(() => activeProc.records.slice(start).some(event => event.type === 'extension_ui_request' && event.method === 'notify') || activeProc.isClosed(), `${expected} visible result`, { timeout, interval: 20 });
  const text = notificationText(activeProc.records, start);
  assert(text, `${expected}: extension command returned no visible product result; public route may be missing`);
  return { response, text, records: activeProc.records.slice(start) };
}
function sse(res, id, model, result) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  if (result.tool) {
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `${id}-call`, type: 'function', function: { name: result.tool, arguments: JSON.stringify(result.args) } }] }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage })}\n\n`);
  } else {
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: result.text }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`);
  }
  res.end('data: [DONE]\n\n');
}
const questions = { active: false, spawned: 0, replies: [], answers: [] };
async function serve(req, res) {
  const id = `workflow-launch-provider-${++sequence}`;
  const record = { id, provider: req.url.startsWith('/alternate/') ? 'offline-alternate' : 'offline-script', kind: 'unclassified' };
  providerRequests.push(record);
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    record.model = request.model;
    const tools = (request.tools ?? []).map(tool => tool.function?.name ?? tool.name);
    const messages = request.messages ?? [];
    const content = JSON.stringify(messages);

    const cross = scenario === 'project' && content.includes('workflow-launch-tui-worker-proof cross');
    const serviceWorker = cross || content.includes('workflow-launch-service-gate: write');
    const isWorker = questions.active ? !tools.includes('Agent') : (serviceWorker || content.includes('workflow-launch-rpc-worker-proof')) && tools.includes('write') && !tools.includes('Agent');
    Object.assign(record, { kind: isWorker ? 'worker' : 'host', tools });
    if (isWorker) workerRequests.push(record);
    assert.equal(request.model, 'script', `unapproved model reached local fixture: ${String(request.model)}`);
    writeFileSync(providerLog, `${readJsonl(providerLog).map(row => JSON.stringify(row)).join('\n')}${providerRequests.length > 1 ? '\n' : ''}${JSON.stringify(record)}\n`);
    const filename = cross ? 'workflow-launch-tui-cross.txt' : serviceWorker ? 'workflow-launch-service-gate.txt' : 'workflow-launch-legacy-task.txt';
    const hasWriteResult = content.includes(filename) && messages.some(message => message.role === 'tool');
    if (isWorker) assert(!tools.includes('answer_worker_question'), 'Worker inherited coordinator answer capability');
    if (isWorker) {
      providerMessages.push({ provider: record.provider, model: record.model, usage: { input: 0, output: 0, totalTokens: 0 } });
      if (cancel) {
        assert(tools.includes('bash'));
        if (workerRequests.length > 1) throw new Error('Unexpected follow-up: ' + JSON.stringify(messages.at(-1)).slice(0, 300));
        sse(res, id, request.model, { tool: 'bash', args: { command: 'node writer.cjs', timeout: 15 } });
        return;
      }
      if (workerRequests.length === 1) await until(() => questions.release, 'dispatch frozen before first result');
      if (!hasWriteResult) sse(res, id, request.model, { tool: 'write', args: { path: filename, content: cross ? 'workflow-launch-tui-proof: verified for cross' : serviceWorker ? 'service-gate-marker' : proofText } });
      else sse(res, id, request.model, { text: 'The exact proof marker was written; report it for independent acceptance.' });
      return;
    }
    providerMessages.push({ provider: record.provider, model: record.model, usage: { input: 0, output: 0, totalTokens: 0 } });
    sse(res, id, request.model, { text: 'This fixture never chooses or authorizes a workflow.' });
  } catch (error) {
    serverFailure ??= error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* response may already be closed */ }
  }
}
function launch(env, coverage, session) {
  const args = ['--mode', 'rpc', '--session-id', session ?? (questions.active ? 'workflow-question-session' : 'workflow-launch-rpc-session'), '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', restored ? provider : 'offline-script', '--model', restored ? modelId : 'script', '--extension', extension];
  return spawnPiRpc({ pi, args, cwd: work, env, label: 'workflow-launch-rpc', onEvent(event) {
    if (event.type !== 'extension_ui_request' || event.method !== 'confirm') return;
    const title = String(event.title ?? '');
    const confirmed = Boolean(expectedConfirmation && expectedConfirmation.test(title));
    confirmations.push({ title, confirmed, expected: Boolean(expectedConfirmation) });
    expectedConfirmation = undefined;
    proc?.respond(event, { confirmed });
  } });
}

try {
  assert(existsSync(extension), `built Pi Forge product entry is missing: ${extension}; run the requested build before offline acceptance.`);
  const agent = path.join(root, 'agent');
  mkdirSync(path.join(agent, 'agents'), { recursive: true });
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always', defaultProvider: 'offline-script', defaultModel: 'script' }));
  writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), [
    '---', 'name: fixture-reader', 'description: Isolated workflow launch proof writer', cancel ? 'tools: read,write,bash' : 'tools: read,write',
    'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
    'Write the exact assigned marker with Pi write and report it. Do not decide or approve a workflow.', '',
  ].join('\n'));
  server = createServer(serve);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const isolated = createIsolatedEnv(root, { port, extra: { OFFLINE_PROVIDER_LOG: providerLog } });
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: {
    'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: ['script', 'drift'].map(id => ({ id, name: id, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 512 })) },
  } }));
  const coverage = path.join(root, 'coverage');
  {
    const file = path.join(agent, 'models.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.providers['offline-alternate'] = { ...config.providers['offline-script'], baseUrl: `http://127.0.0.1:${port}/alternate/v1` };
    writeFileSync(file, JSON.stringify(config));
  }
  const versions = checkVersions(pi, isolated.env, coverage);
  isolated.env.NODE_V8_COVERAGE = coverage;
  proc = launch(isolated.env, coverage);
  const object = 'fixture-switch';
  const state = () => workflowState(ledgerSnapshot(), object);
  const cmd = async (message, title) => (await runCommand(proc, message, { confirm: !!title, title })).text;
  if (cancel) {
    // A real bounded child of the Worker shell; no detached or persistent process.
    writeFileSync(path.join(work, 'writer.cjs'), [
      "const fs = require('node:fs');",
      "fs.writeFileSync('workflow-launch-service-gate.txt', String(process.pid));",
      "setTimeout(() => {}, 10000);",
    ] .join(String.fromCharCode(10)));
  }
  const input = proposal();
  input.tasks.push(JSON.parse(publicSurface.legacyBegin('x').split(' ').slice(3).join(' ')).tasks[0]);
  const plan = { goal: input.objective, context: 'isolated', approach: 'Write both markers', tasks: input.tasks.map(t => t.description), risks: 'isolated writes', acceptance: ['both markers exist'], checks: input.tasks.flatMap(t => t.checks) };
  await cmd('/plan write ' + object + ' ' + JSON.stringify({ plan }));
  await cmd('/plan approve ' + object, /Approve displayed version only/i);
  const prepared = JSON.parse(await cmd(publicSurface.prepare(object, object, 'plan', input)));
  assert.match(await cmd(publicSurface.start(prepared.prepared.ref), /Start prepared workflow/i), /"started"/);
  await until(() => workerRequests.length === 1, 'first dispatch');
  if (cancel) {
    const marker = path.join(work, 'workflow-launch-service-gate.txt');
    await until(() => {
      if (serverFailure) throw serverFailure;
      return existsSync(marker) && Number(readFileSync(marker,'utf8')) > 0;
    }, 'bounded writer running', {timeout: 15000});
    const id = ledgerSnapshot().attempts[0].dispatch_id;
    const occupied = stage => {
      const snapshot = ledgerSnapshot();
      const [a] = snapshot.attempts;
      stages.push({ stage, state:a.state, stopped:a.stopped, released:a.claims_released, accepted:a.accepted, evidence:a.stop_evidence, observation:a.observation_state, claims:snapshot.claims.length });
      assert.equal(snapshot.attempts.length, 1);
      assert.equal(a.dispatch_id, id);
      assert.equal(a.stopped, 0);
      assert.equal(a.claims_released, 0);
      assert.equal(a.accepted, 0);
      assert(snapshot.claims.some(c => c.dispatch_id === id && c.mode === 'write'));
    };
    occupied('running');
    assert.match(await cmd('/workflow cancel ' + object, /Workflow cancel: fixture-switch/), /"applied"/);
    assert.equal(state().stopped, true);
    occupied('cancelled');
    await proc.stop(12000);
    proc = launch(isolated.env, coverage);
    await cmd(publicSurface.inspect(object));
    await proc.stop(12000);
    occupied('recovered');
    checkpoint(scenario, 3, 1);
  } else {
  const frozen = state().roleDigests;
  assert.equal(ledgerSnapshot().attempts.length, 1);
  assert.equal(state().swarm.tasks[1].attempts.length, 0);
  try {
    if (restart) {
      assert.match(await cmd('/workflow switch ' + object + ' crew', /Freeze dispatch only/i), /Dispatch frozen/i);
      assert(state().paused);
    } else {
      const index = proc.records.length;
      proc.send({ id: 'drift', type: 'set_model', provider, modelId });
      const result = await proc.waitRecordFrom(index, e => e.type === 'response' && e.id === 'drift', 'single-field drift');
      assert.equal(result.success, true);
      assert.equal(result.data.id, modelId);
      assert.equal(result.data.provider, provider);
    }
  } finally { questions.release = true; }
  await until(() => ledgerSnapshot().attempts[0]?.accepted === 1, 'ordinary writer settled');
  if (restart) {
    await proc.stop(12000);
    restored = true;
    proc = launch(isolated.env, coverage);
    await cmd(publicSurface.inspect(object));
    assert.match(await cmd('/workflow resume-dispatch ' + object, /Workflow resume-dispatch/i), /"applied"/);
  }
  await until(() => {
    if (serverFailure) throw serverFailure;
    assert.equal(ledgerSnapshot().attempts.length, 1);
    return /role binding missing or changed/.test(state().swarm.tasks[1].waitReason ?? '');
  }, 'drift blocks second ordinary dispatch');
  assert.deepEqual(state().roleDigests, frozen);
  stages.push({scenario, provider, modelId, reason: state().swarm.tasks[1].waitReason});
  await proc.stop(12000);
  if (!restart) {
    restored = true;
    proc = launch(isolated.env, coverage);
    await cmd(publicSurface.inspect(object));
    await proc.stop(12000);
  }
  assert.equal(ledgerSnapshot().attempts.length, 1);
  checkpoint(scenario, restart ? 4 : 2, 2);
  }
  await new Promise(resolve => server.close(resolve));
  server = undefined;
  if (serverFailure) throw serverFailure;
  const finalCounts = counts.at(-1);
  assert.equal(providerRequests.length, finalCounts.worker + finalCounts.host);
  assert.equal(workerRequests.length, finalCounts.worker);
  assertLoopbackOnly(networkLog, port);
  assertZeroRealTokens(providerMessages);
  const sdk = checkExecutedSdk(coverage);
  console.log(JSON.stringify({ stages, versions, counts, confirmations, providerRequests, sdkCalls: sdk.reduce((n, row) => n + row.calls, 0), workerRequests: workerRequests.length }));
} catch (error) {
  questions.release = true;
  console.error(JSON.stringify({scenario, error:String(error), requests:providerRequests, confirmations, stages,
    tasks:workflowState(ledgerSnapshot(),'fixture-switch')?.swarm.tasks.map(t => [t.id,t.state,t.waitReason,t.attempts.length])}));
  throw error;
} finally {
  if (proc && !proc.isClosed()) await proc.stop(3000);
  if (server) await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
