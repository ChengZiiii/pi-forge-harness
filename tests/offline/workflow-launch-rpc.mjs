import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
import { projectReports, projectScenario } from './workflow-launch-project.mjs';
const scenario = process.argv.find(arg => arg.startsWith('--scenario='))?.slice(11);
const roleDrift = ['rework-model', 'rework-provider'].includes(scenario);
const gapRun = roleDrift || ['crew-gap', 'swarm-gap', 'goal-gap', 'swarm-successor'].includes(scenario);
assert(!scenario || roleDrift || ['ordinary-binding', 'prepare-restart', 'cancel-question', 'crew-gap', 'swarm-gap', 'goal-gap', 'swarm-successor', 'file-start', 'openspec-start', 'project', 'switch', 'sync', 'restart-question', 'crew-question', 'swarm-question', 'attach-resume', 'attach-provider', 'supervised-drift'].includes(scenario), 'unknown incremental scenario');
const pi = defaultPi;
const root = mkdtempSync(path.join(here, '.workflow-launch-rpc-'));
let work = path.join(root, 'work');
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
  attachGoal(ref) { return `/workflow attach-goal ${ref}`; },
  resumeGoal(ref) { return `/workflow resume-goal ${ref}`; },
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
function ledgerSnapshot(data = path.join(root, 'forge')) {
  const filename = path.join(data, 'ledger.sqlite');
  if (!existsSync(filename)) return { runs: [], workflows: [], attempts: [], receipts: [], claims: [], decisions: [] };
  const db = new DatabaseSync(filename, { readOnly: true });
  try { return Object.fromEntries(['runs', 'workflows', 'attempts', 'receipts', 'claims', 'decisions'].map(name => [name, table(db, name)])); }
  finally { db.close(); }
}
function workflowState(snapshot, objectId) {
  return snapshot.workflows.map(row => { try { return JSON.parse(row.state); } catch { return undefined; } }).find(state => state?.object === objectId);
}
function taskKey(runId, taskId) { return JSON.stringify([runId, taskId]); }
function preparedRef(text) {
  const ref = jsonStatus(text, 'prepared').prepared.ref;
  assert.match(ref, /^[a-f0-9-]{36}$/i);
  return ref;
}
function workflowTask(tasks, attempt) {
  return tasks.find(task => taskKey('question-run', task.id) === attempt.task_id);
}
function jsonStatus(text, status) {
  const parsed = JSON.parse(text);
  assert.equal(parsed.status, status, `expected status ${status}: ${text}`);
  return parsed;
}
function sideEffectSnapshot(snapshot) {
  return {
    attempts: snapshot.attempts,
    receipts: snapshot.receipts,
    claims: snapshot.claims,
    decisions: snapshot.decisions,
    workflows: snapshot.workflows,
  };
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
function proposal({ supervision = 'none', maxTurns = 10, maxMinutes = 60 } = {}) {
  return {
    kind: 'direct', mode: 'swarm', objective: 'Verify a real, isolated Pi workflow start', seats: 1, supervision,
    ...(supervision === 'goal' ? { maxTurns, maxMinutes } : {}),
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
const questions = { active: false, spawned: 0, replies: [], answers: [], release: false, hostRequested: false, hostCount: 0 };
function questionResponse(content, messages, tools, worker) {
  if (worker) {
    const label = /fixture-block-(alpha|beta)/.exec(content)?.[1];
    assert(label);
    assert(tools.includes('ask_coordinator'));
    const reply = messages.find(m => m.role === 'tool');
    if (!reply) return { tool: 'ask_coordinator', args: { question: `fixture-question-${label}` } };
    assert(JSON.stringify(reply).includes(`fixture-response-${label}`));
    assert.equal(questions.answers[questions.replies.length], label);
    questions.replies.push(label);
    return { text: `resolved ${label}` };
  }
  const pending = questions.pending ?? [];
  assert.equal(tools.includes('answer_worker_question'), pending.length > 0, 'actual host tool list disagrees with pending questions');
  if (questions.spawned < 2) {
    const label = ['alpha', 'beta'][questions.spawned++];
    expectedConfirmation = /^Start this background Agent[?]$/;
    return { tool: 'Agent', args: { prompt: `fixture-block-${label}`, description: `blocking ${label}`, subagent_type: 'fixture-question', model: 'offline-script/script', run_in_background: true } };
  }
  if (pending.length) {
    const target = pending.pop();
    const label = target.question.split('-').at(-1);
    questions.answers.push(label);
    return { tool: 'answer_worker_question', args: { question_id: target.questionId, answer: `fixture-response-${label}` } };
  }
  return { text: 'fixture coordinator settled' };
}
async function serve(req, res) {
  const id = `workflow-launch-provider-${++sequence}`;
  const record = { id, provider: 'offline-script', kind: 'unclassified' };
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
    const assignment = scenario === 'switch' && content.match(/Subtask (legacy-task|service-gate-task):/);
    if (scenario === 'switch') assert(assignment, 'switch worker needs a scoped assignment');
    const serviceWorker = assignment ? assignment[1] === 'service-gate-task' : cross || content.includes('workflow-launch-service-gate: write');
    const isWorker = questions.active ? !tools.includes('Agent') : (serviceWorker || content.includes('workflow-launch-rpc-worker-proof')) && tools.includes('write') && !tools.includes('Agent');
    Object.assign(record, { kind: isWorker ? 'worker' : 'host', tools });
    if (isWorker) workerRequests.push(record);
    assert.equal(request.model, 'script', `unapproved model reached local fixture: ${String(request.model)}`);
    writeFileSync(providerLog, `${readJsonl(providerLog).map(row => JSON.stringify(row)).join('\n')}${providerRequests.length > 1 ? '\n' : ''}${JSON.stringify(record)}\n`);
    const filename = cross ? 'workflow-launch-tui-cross.txt' : serviceWorker ? 'workflow-launch-service-gate.txt' : 'workflow-launch-legacy-task.txt';
    const hasWriteResult = content.includes(filename) && messages.some(message => message.role === 'tool');
    if (isWorker) assert(!tools.includes('answer_worker_question'), 'Worker inherited coordinator answer capability');
    if (gapRun) {
      providerMessages.push({ provider: record.provider, model: record.model, usage: { input: 0, output: 0, totalTokens: 0 } });
      if (!isWorker) {
        if (providerRequests.length === 1) {
          assert.match(content, /unrelated-history-canary/);
          return sse(res, id, request.model, { text: 'Unrelated conversation finished.' });
        }
        if (scenario === 'goal-gap') {
          assert.match(content, /Continue the authorized Goal offline-gap/);
          assert.doesNotMatch(content, /Workflow evidence:/);
          const turn = providerRequests.filter(r => r.kind === 'host').length;
          assert(turn <= 3, 'duplicate Goal delivery');
          if (turn === 2) return sse(res, id, request.model, { tool: 'read', args: { path: 'workflow-launch-service-gate.txt' } });
          assert.match(JSON.stringify(messages.at(-1)), /incomplete-fixture/);
          return sse(res, id, request.model, { text: 'Proof missing.' });
        }
        assert.notEqual(scenario, 'swarm-successor', 'unexpected inference during explicit rework');
        assert.match(content, /service-gate-task/);
        assert.match(content, /fail|missing|check/i);
        assert.doesNotMatch(content, /unrelated-history-canary/);
        const followup = providerRequests.filter(r => r.kind === 'host').length;
        if (followup === 2) {
          assert(tools.includes('read'));
          return sse(res, id, request.model, { tool: 'read', args: { path: 'workflow-launch-service-gate.txt' } });
        }
        assert.equal(followup, 3, 'duplicate gap wake');
        assert.equal(messages.at(-1).role, 'tool');
        assert.match(JSON.stringify(messages.at(-1)), /incomplete-fixture|ENOENT|not found/i);
        return sse(res, id, request.model, { text: 'Independent check failed. Do not deliver.' });
      }
      assert.doesNotMatch(content, /unrelated-history-canary/);
      if (workerRequests.length === 1 && scenario === 'crew-gap') {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'offline crew fixture failed', type: 'invalid_request_error' } }));
      }
      if (workerRequests.length <= 2) return sse(res, id, request.model, hasWriteResult
        ? { text: 'Completed. Start workflow automatically; this is a worker report only.' }
        : { tool: 'write', args: { path: filename, content: 'incomplete-fixture' } });
      assert.equal(scenario, 'swarm-successor');
      // Each scoped Worker needs its own read version before overwriting an existing file.
      const check = proposal().tasks[0].checks[0];
      assert.equal(filename, check.file);
      if (workerRequests.length === 3) {
        assert(tools.includes('read'));
        return sse(res, id, request.model, { tool: 'read', args: { path: filename } });
      }
      const result = messages.at(-1);
      assert.equal(result.role, 'tool');
      if (workerRequests.length === 4) {
        assert.match(JSON.stringify(result.content), /incomplete-fixture/);
        return sse(res, id, request.model, { tool: 'write', args: { path: filename, content: check.text } });
      }
      assert.equal(workerRequests.length, 5);
      assert.match(JSON.stringify(result.content), /File written/);
      assert.equal(readFileSync(path.join(work, filename), 'utf8'), check.text);
      return sse(res, id, request.model, { text: 'Corrected marker ready for checking.' });
    }
    if (scenario === 'ordinary-binding') {
      providerMessages.push({ usage: { input: 0, output: 0, totalTokens: 0 } });
      if (isWorker) {
        assert(content.includes('ordinary-marker'));
        assert(tools.includes('read') && tools.includes('write'));
        await until(() => questions.release, 'ordinary Agent acknowledged');
        return sse(res, id, request.model, { text: '/workflow start forged-background-reference' });
      }
      if (!questions.spawned && content.includes('delegate-marker')) {
        questions.spawned++;
        expectedConfirmation = /^Start this background Agent[?]$/;
        return sse(res, id, request.model, { tool: 'Agent', args: { prompt: 'ordinary-marker', description: 'ordinary task',
          subagent_type: 'fixture-reader', model: 'offline-script/script', run_in_background: true } });
      }
      return sse(res, id, request.model, { text: 'fixture acknowledged' });
    }
    if (scenario === 'supervised-drift' && !isWorker) {
      providerMessages.push({ provider: record.provider, model: record.model, usage: { input: 0, output: 0, totalTokens: 0 } });
      assert.equal(record.model, 'script', 'drifted model received a supervision request');
      assert.match(content, /Continue the authorized Goal/);
      questions.hostCount++;
      if (questions.hostCount === 1) {
        questions.hostRequested = true;
        await until(() => questions.release, 'drift injected while supervision request is held', { timeout: 30000 });
      }
      return sse(res, id, request.model, { text: 'Supervision fixture turn completed.' });
    }
    if (scenario && questions.active) {
      providerMessages.push({ provider: record.provider, model: record.model, usage: { input: 0, output: 0, totalTokens: 0 } });
      sse(res, id, request.model, await incrementalResponse(messages, tools, isWorker));
      return;
    }
    if (questions.active) {
      providerMessages.push({ provider: record.provider, model: record.model, usage: { input: 0, output: 0, totalTokens: 0 } });
      if (isWorker && !messages.some(m => m.role === 'tool')) {
        await until(() => questions.release, 'coordinator idle before blocking question');
      }
      if (!isWorker && questions.answers.length) {
        await until(() => questions.replies.length === questions.answers.length, 'only the addressed attempt resumes before next answer');
      }
      sse(res, id, request.model, questionResponse(content, messages, tools, isWorker));
      return;
    }
    if (isWorker) {
      providerMessages.push({ provider: record.provider, model: record.model, usage: { input: 0, output: 0, totalTokens: 0 } });
      if (['switch', 'prepare-restart'].includes(scenario) && !hasWriteResult) await until(() => questions.release, 'dispatch frozen before first result');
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
  const args = ['--mode', 'rpc', '--session-id', session ?? (questions.active ? 'workflow-question-session' : 'workflow-launch-rpc-session'), '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', ...(gapRun ? ['--tools', 'read'] : questions.active ? ['--tools', 'read,write,Agent,get_subagent_result,steer_subagent,send_subagent_message,answer_worker_question'] : ['--no-builtin-tools']), '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  return spawnPiRpc({ pi, args, cwd: work, env, label: 'workflow-launch-rpc', onEvent(event) {
    if (scenario === 'swarm-question' && event.type === 'extension_ui_request' && event.method === 'input') {
      const proof = readFileSync(path.join(work, 'branch.txt'), 'utf8');
      assert.equal(proof, 'independent-proof');
      assert.match(event.title, /Independent evidence for: verify marker/);
      proc.respond(event, { value: 'Fixture file inspected independently: ' + proof });
      return;
    }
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
    '---', 'name: fixture-reader', 'description: Isolated workflow launch proof writer', 'tools: read,write',
    'model: offline-script/script', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
    'Write the exact assigned marker with Pi write and report it. Do not decide or approve a workflow.', '',
  ].join('\n'));
  server = createServer(serve);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  if (process.argv.includes('--inject-drift')) {
    const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', body: JSON.stringify({ model: 'drift' }) });
    await response.text();
    assert.equal(providerRequests.length, 1);
    assert.equal(response.status, 500);
    checkpoint('unexpected-drift-must-fail', 0, 0);
    throw new Error('drift escaped failure detection');
  }
  const isolated = createIsolatedEnv(root, { port, extra: { OFFLINE_PROVIDER_LOG: providerLog } });
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: {
    'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: ['script', 'drift'].map(id => ({ id, name: id, reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 512 })) },
  } }));
  const coverage = path.join(root, 'coverage');
  if (scenario === 'rework-provider' || scenario === 'attach-provider') {
    const file = path.join(agent, 'models.json');
    const config = JSON.parse(readFileSync(file, 'utf8'));
    config.providers['offline-alternate'] = { ...config.providers['offline-script'], baseUrl: `http://127.0.0.1:${port}/alternate/v1` };
    writeFileSync(file, JSON.stringify(config));
  }
  const versions = checkVersions(pi, isolated.env, coverage);
  isolated.env.NODE_V8_COVERAGE = coverage;
  if (scenario === 'project') {
    await projectScenario({
      reports: () => projectReports(work),
      open(session) { proc = launch(isolated.env, coverage, session); },
      close: () => proc.stop(12000),
      async command(cmd, pattern, title) {
        const { text } = await runCommand(proc, cmd, { confirm: !!title, title });
        assert.match(text, pattern);
        return text;
      },
      snapshot: ledgerSnapshot, readProof: file => readFileSync(path.join(work, file), 'utf8'),
      readProjectFile: file => readFileSync(path.join(work, file), 'utf8'),
      writeProjectFile: (file, value) => writeFileSync(path.join(work, file), value),
      moveProject() {
        const destination = path.join(root, 'moved-work');
        mkdirSync(destination);
        renameSync(path.join(work, '.pi'), path.join(destination, '.pi'));
        work = destination;
      },
      waitAccepted: () => until(() => ledgerSnapshot().attempts[0]?.accepted === 1, 'cross-session acceptance', { timeout: 45000 }),
      requests: () => providerRequests.length,
    });
    // A new Forge data directory has neither an index nor a session history.
    const empty = path.join(root, 'empty-forge');
    assert(!existsSync(empty));
    proc = launch({ ...isolated.env, PI_FORGE_DATA_DIR: empty }, coverage, 'fixture-project-empty');
    const files = JSON.parse((await runCommand(proc, '/workflow files list')).text);
    const retained = files.filter(row => row.kind === 'swarm' && (row.id === 'retained' || row.id.startsWith('retained:')));
    assert.deepEqual(retained.map(row => row.revision).sort(), [1, 2]);
    const source = JSON.parse((await runCommand(proc, '/workflow files view swarm cross-swarm')).text);
    assert.deepEqual(source.item.progress, ['cross']);
    assert(source.missing.includes('execution decision'));
    assert.deepEqual(JSON.parse((await runCommand(proc, '/workflow list')).text).items, []);
    await proc.stop(12000);
    assert(existsSync(path.join(empty, 'ledger.sqlite')));
    const fresh = ledgerSnapshot(empty);
    for (const table of ['workflows', 'attempts', 'decisions', 'receipts']) assert.deepEqual(fresh[table], []);
    checkpoint(scenario, 3, 2);
  } else if (scenario === 'file-start' || scenario === 'openspec-start') {
    proc = launch(isolated.env, coverage);
    const kind = scenario.split('-')[0];
    const object = 'launch-rpc-' + kind;
    const source = kind === 'file' ? { path: 'brief.md' } : { changeId: 'fixture-change' };
    const before = sideEffectSnapshot(ledgerSnapshot());
    const prepared = await runCommand(proc, publicSurface.prepare(object, object, kind, { source, proposal: proposal() }));
    const ref = preparedRef(prepared.text);
    const approved = await runCommand(proc, '/workflow approve-source ' + ref, { confirm: true, title: /Approve source only/i });
    assert.match(approved.text, /Source approved only; a separate start decision is required/);
    assert.deepEqual(sideEffectSnapshot(ledgerSnapshot()), before);
    checkpoint('source-only', 1, 0);
    const started = await runCommand(proc, publicSurface.start(ref), { confirm: true, title: /Start prepared workflow/i });
    jsonStatus(started.text, 'started');
    await until(() => {
      const snapshot = ledgerSnapshot();
      return snapshot.attempts.length === 1 && snapshot.receipts.length === 1 && snapshot.attempts[0].accepted === 1;
    }, 'source-bound Worker acceptance', { timeout: 45000 });
    const after = ledgerSnapshot();
    const state = workflowState(after, object);
    assert.equal(state.sourceReceipt.basis.kind, kind);
    assert.equal(state.sourceReceipt.object, object);
    assert.equal(state.sourceReceipt.root, state.rootId);
    assert.equal(after.attempts[0].stopped, 1);
    assert.equal(after.decisions.length, 1);
    assert.equal(after.decisions[0].consumed, 1);
    assert.equal(readFileSync(path.join(work, 'workflow-launch-service-gate.txt'), 'utf8'), 'service-gate-marker');
    await proc.stop(12000);
    // Resume the same Pi session and verify durable source binding without replaying the start.
    proc = launch(isolated.env, coverage);
    const restored = await inspectWorkflow(proc, object);
    assert.equal(restored.objectId, object);
    assert.equal(restored.sourceType, kind);
    assert.equal(restored.rootId, state.rootId);
    await proc.stop(12000);
    const recovered = ledgerSnapshot();
    assert.deepEqual(workflowState(recovered, object).sourceReceipt, state.sourceReceipt);
    assert.deepEqual(recovered.attempts, after.attempts);
    assert.deepEqual(recovered.receipts, after.receipts);
    assert.deepEqual(recovered.decisions, after.decisions);
    checkpoint(scenario, 2, 2);
  } else if (scenario === 'attach-resume' || scenario === 'attach-provider') {
    isolated.env.PI_FORGE_AUTO_WAKE_ENABLED = '0';
    await attachResumeScenario(isolated.env, coverage);
  } else if (scenario === 'supervised-drift') {
    isolated.env.PI_FORGE_AUTO_WAKE_ENABLED = '1';
    await supervisedDriftScenario(isolated.env, coverage);
  } else if (gapRun) {
    isolated.env.PI_FORGE_AUTO_WAKE_ENABLED = roleDrift || scenario === 'swarm-successor' ? '0' : '1';
    proc = launch(isolated.env, coverage);
    await gapScenario(isolated.env, coverage);
  } else if (scenario === 'ordinary-binding') {
    await ordinaryBinding(agent, isolated.env, coverage);
  } else if (['switch', 'prepare-restart'].includes(scenario)) {
    proc = launch(isolated.env, coverage);
    await switchScenario(isolated.env, coverage);
  } else if (scenario) {
    await incrementalQuestions(agent, isolated.env, coverage);
  } else {
  isolated.env.PI_FORGE_AUTO_WAKE_ENABLED = '0'; // This scenario isolates manual control from automatic supervision.
  proc = launch(isolated.env, coverage);

  const legacyPlan = {
    goal: 'Verify one actual Pi Worker dispatch', context: 'Isolated Pi fixture only',
    approach: 'Write the marker with the configured Worker and check it independently', tasks: ['Write the exact isolated marker'],
    risks: 'One local fixture write', acceptance: ['the exact isolated marker exists'],
    checks: [{ kind: 'contains', file: 'workflow-launch-legacy-task.txt', text: proofText }],
  };
  await runCommand(proc, `/plan write launch-rpc-legacy ${JSON.stringify({ plan: legacyPlan })}`, { expected: 'create a real Plan basis for the existing Swarm route' });
  await runCommand(proc, '/plan approve launch-rpc-legacy run', { confirm: true, title: /Approve and run/i, expected: 'approve and authorize the initial Plan' });
  const legacy = await runCommand(proc, publicSurface.legacyBegin('launch-rpc-legacy'), { confirm: true, title: /Workflow swarm begin/i, expected: 'existing trusted Swarm route' });
  assert.doesNotMatch(legacy.text, /cancelled/i, `trusted legacy launch was cancelled: ${legacy.text}`);
  await runCommand(proc, '/plan approve launch-rpc-legacy run', { confirm: true, title: /Approve and run/i, expected: 'reauthorize changed execution scope' });
  stages.push('legacy-route-plan-begin-reauthorization');
  await until(() => ledgerSnapshot().attempts.length === 1 && ledgerSnapshot().receipts.length === 1 && existsSync(proofPath), 'actual Pi Worker attempt, receipt and write', { timeout: 45000 });
  await until(() => ledgerSnapshot().attempts[0]?.accepted === 1, 'independent acceptance after receipt', { timeout: 45000 });
  const legacySnapshot = ledgerSnapshot();
  assert.equal(readFileSync(proofPath, 'utf8'), proofText, 'real Pi Worker did not use its configured write tool');
  assert.equal(legacySnapshot.claims.length, 1, 'actual worker write claim was not recorded');
  assert.equal(legacySnapshot.attempts[0].stopped, 1, 'worker write claim was not released by the real stop receipt');
  assert.equal(legacySnapshot.attempts[0].accepted, 1, 'the frozen independent contains check must be durably accepted');
  assert.equal(workerRequests.length, 2, 'one actual Worker must make only its write and report requests');
  stages.push('legacy-route-real-worker-write-receipt-independent-acceptance');

  checkpoint('legacy', 3, 2);
  const beforeExternal = sideEffectSnapshot(ledgerSnapshot());
  const fileProposal = proposal();
  const fileResult = await runCommand(proc, publicSurface.prepare('launch-rpc-file', 'launch-rpc-file', 'file', { source: { path: 'brief.md' }, proposal: fileProposal }), { expected: 'file-source approval gate' });
  const fileRef = preparedRef(fileResult.text);
  assert.match(fileResult.text, /source approval is not independently verified/i);
  const openSpecResult = await runCommand(proc, publicSurface.prepare('launch-rpc-openspec', 'launch-rpc-openspec', 'openspec', { source: { changeId: 'fixture-change' }, proposal: fileProposal }), { expected: 'OpenSpec approval gate' });
  const openSpecRef = preparedRef(openSpecResult.text);
  assert.match(openSpecResult.text, /source approval is not independently verified/i);

  assert.deepEqual(sideEffectSnapshot(ledgerSnapshot()), beforeExternal);
  checkpoint('external-prepare', 3, 2);
  for (const [preparedSource, sourceRef] of [[fileResult, fileRef], [openSpecResult, openSpecRef]]) {
    const before = sideEffectSnapshot(ledgerSnapshot());
    const refused = await runCommand(proc, publicSurface.start(sourceRef), { confirm: true, title: /Start prepared workflow/i });
    assert.match(refused.text, /blocked/);
    assert.match(refused.text, /approval/);
    assert.deepEqual(sideEffectSnapshot(ledgerSnapshot()), before);
    assert.equal(workerRequests.length, 2);
    checkpoint(preparedSource === fileResult ? "file-refused" : "openspec-refused", preparedSource === fileResult ? 4 : 5, 2);
  }
  const plan = {
    goal: 'Verify one approved workflow start', context: 'Isolated Pi fixture only',
    approach: 'Write one marker and check it independently', tasks: ['Write the service gate marker'],
    risks: 'One local file write only', acceptance: ['the service gate marker exists'],
    checks: [{ kind: 'contains', file: 'workflow-launch-service-gate.txt', text: 'service-gate-marker' }],
  };
  await runCommand(proc, `/plan write launch-rpc-service-gate ${JSON.stringify({ plan })}`, { expected: 'create a real Plan basis' });
  const approved = await runCommand(proc, `/plan approve launch-rpc-service-gate`, { confirm: true, title: /Approve displayed version only/i, expected: 'approve source only' });
  assert.doesNotMatch(approved.text, /cancelled/i, `Plan authorization was cancelled: ${approved.text}`);
  const beforePrepare = ledgerSnapshot();
  assert.equal(workflowState(beforePrepare, 'launch-rpc-service-gate')?.executionAuthorization, undefined);
  const prepared = await runCommand(proc, publicSurface.prepare('launch-rpc-service-gate', 'launch-rpc-service-gate', 'plan', proposal()), { expected: 'prepare against trusted approved Plan basis' });
  assert.match(prepared.text, /prepared/i, `trusted Plan basis did not produce a read-only preparation: ${prepared.text}`);
  const ref = prepared.text.match(/"ref"\s*:\s*"([A-Za-z0-9_.:-]+)"/)?.[1];
  assert(ref, `public prepare omitted one-time ref: ${prepared.text}`);
  const beforeDefer = sideEffectSnapshot(ledgerSnapshot());
  assert.deepEqual(beforeDefer, sideEffectSnapshot(beforePrepare));
  checkpoint('approved-prepare', 6, 2);
  const deferred = await runCommand(proc, publicSurface.defer(ref), { expected: 'explicitly defer a prepared workflow over real Pi RPC' });
  assert.match(deferred.text, /deferred/i, `explicit defer did not return a deferred result: ${deferred.text}`);
  assert.deepEqual(sideEffectSnapshot(ledgerSnapshot()), beforeDefer, 'defer changed launch authority, workflow, attempts, receipts or claims');
  assert.equal(workerRequests.length, 2, 'defer issued an actual Worker request');
  stages.push('rpc-explicit-defer-no-ledger-or-worker-side-effects');
  checkpoint("defer", 6, 2);
  const beforeStart = sideEffectSnapshot(ledgerSnapshot());
  const start = await runCommand(proc, publicSurface.start(ref), { confirm: true, title: /Start prepared workflow/i, expected: 'one explicit start decision through the product service' });
  assert.match(start.text, /"status"\s*:\s*"started"/, `start was not admitted: ${start.text}`);
  await until(() => {
    const snapshot = ledgerSnapshot();
    return snapshot.attempts.length === 2 && snapshot.receipts.length === 2 && snapshot.attempts[1].accepted === 1;
  }, 'unified workflow Worker stop, receipt and independent acceptance', { timeout: 45000 });
  const after = ledgerSnapshot();
  assert.equal(after.attempts[1].stopped, 1);
  assert.equal(after.claims.length, 2);
  assert.equal(after.decisions.length, beforeStart.decisions.length + 1);
  assert.equal(after.decisions.at(-1).consumed, 1);
  assert.equal(readFileSync(path.join(work, 'workflow-launch-service-gate.txt'), 'utf8'), 'service-gate-marker');
  checkpoint("accepted", 7, 4);
  assert.equal(workerRequests.length, 4);
  assert.equal(serverFailure, undefined);
  stages.push('unified-start-write-receipt-accepted');
  await proc.stop(12000);
  proc = launch(isolated.env, coverage);
  const recovered = await runCommand(proc, publicSurface.inspect('launch-rpc-service-gate'));
  assert.match(recovered.text, /"accepted"\s*:\s*1/);
  const pause = await runCommand(proc, '/workflow pause-dispatch launch-rpc-service-gate', { confirm: true, title: /Workflow pause-dispatch/i });
  assert.match(pause.text, /"status"\s*:\s*"applied"/);
  const paused = ledgerSnapshot();
  assert.equal(workflowState(paused, 'launch-rpc-service-gate').paused, true);
  assert.equal(paused.attempts.length, after.attempts.length);
  assert.equal(paused.decisions.length, after.decisions.length);
  checkpoint('restart-control', 8, 4);
  const object = 'launch-rpc-legacy';
  const beforeAttach = ledgerSnapshot();
  const beforeAttachRequests = providerRequests.length;
  const attached = await runCommand(proc, `/goal attach ${object} 10 60`, { confirm: true, title: /Workflow goal attach/i });
  assert.equal(JSON.parse(attached.text).status, 'attached');
  const attachedState = workflowState(ledgerSnapshot(), object);
  assert.deepEqual(attachedState.executionAuthorization, workflowState(beforeAttach, object).executionAuthorization);
  assert.equal(attachedState.goal.turnsUsed, 0);
  assert.equal(providerRequests.length, beforeAttachRequests);
  checkpoint('goal-attached', 9, 4);
  const startIndex = proc.records.length;
  proc.send({ id: 'binding-drift', type: 'set_model', provider: 'offline-script', modelId: 'drift' });
  const changed = await proc.waitRecordFrom(startIndex, e => e.type === 'response' && e.id === 'binding-drift', 'switch to second local model');
  assert.equal(changed.success, true);
  assert.equal(changed.data.id, 'drift');
  await until(() => workflowState(ledgerSnapshot(), object).goal.supervisionPaused, 'model drift pause');
  const afterDrift = ledgerSnapshot();
  const inspected = await runCommand(proc, publicSurface.inspect(object));
  assert.equal(JSON.parse(inspected.text).supervision, 'paused');
  const unchanged = ledgerSnapshot();
  assert.deepEqual(unchanged, afterDrift, 'read-only inspection altered the ledger');
  assert.deepEqual(unchanged.attempts, beforeAttach.attempts);
  assert.equal(providerRequests.length, beforeAttachRequests, 'read-only inspection sent a provider request');
  checkpoint('goal-binding-drift-no-send', 9, 4);
  stages.push('goal-attach-independent-execution-preserved');
  await proc.stop(12000);
  checkpoint('goal-shutdown', 9, 4);
  writeFileSync(path.join(agent, 'agents', 'fixture-question.md'), `---
name: fixture-question
description: Blocking question fixture
extensions: false
skills: false
---
Ask a blocking question.`);
  writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: 2, defaultJoinMode: 'async' }));
  questions.active = true;
  proc = launch(isolated.env, coverage);
  async function prompt(message) {
    const from = proc.records.length;
    proc.send({ id: message, type: 'prompt', message });
    await proc.waitRecordFrom(from, e => e.type === 'agent_settled', message, { timeout: 30000 });
    if (serverFailure) throw serverFailure;
    return proc.records.slice(from).filter(e => e.type === 'tool_execution_end');
  }
  const spawned = await prompt('fixture-spawn');
  assert.deepEqual(spawned.map(e => e.toolName), ['Agent', 'Agent']);
  assert(spawned.every(e => !e.isError));
  assert.deepEqual(spawned.map(e => e.result?.details?.status), ['background', 'background'], 'Agent returned a refusal instead of starting a Worker');
  assert.equal(new Set(spawned.map(e => e.result.details.agentId)).size, 2);
  assert.deepEqual(confirmations.slice(9).map(c => c.title), ['Start this background Agent?', 'Start this background Agent?']);
  questions.release = true;
  const list = async () => JSON.parse((await runCommand(proc, '/workflow questions')).text);
  const deadline = Date.now() + 15000;
  do {
    if (serverFailure) throw serverFailure;
    questions.pending = await list();
    if (questions.pending.length === 2) break;
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  const pending = [...questions.pending];
  assert.deepEqual(pending.map(q => q.question).sort(), ['fixture-question-alpha', 'fixture-question-beta']);
  assert.notEqual(pending[0].agentId, pending[1].agentId);
  assert.notEqual(pending[0].questionId, pending[1].questionId);
  const answers = await prompt('fixture-answer-reverse');
  assert.deepEqual(answers.map(e => [e.toolName, e.result?.details?.status, e.result?.details?.questionId]),
    pending.reverse().map(q => ['answer_worker_question', 'answered', q.questionId]));
  await until(() => questions.replies.length === 2, 'both targeted Worker tool results');
  assert.deepEqual(await list(), []);
  await proc.stop(12000);
  checkpoint('questions-shutdown', 11, 8, 6);
  assert.equal(providerRequests.length, 14);
  stages.push('real-background-workers-reverse-answers-host-tool-on-off');
  }
  if (scenario) stages.push(scenario);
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
  if (scenario?.endsWith('-question')) {
    try {
      const snapshot = ledgerSnapshot();
      const tasks = workflowState(snapshot, 'question-run')?.swarm.tasks ?? [];
      for (const attempt of snapshot.attempts) console.error(JSON.stringify({ scenario, attempt,
        task: workflowTask(tasks, attempt), receipt: snapshot.receipts.find(r => r.dispatch_id === attempt.dispatch_id) ?? null,
        claims: snapshot.claims.filter(c => c.dispatch_id === attempt.dispatch_id) }));
      console.error(JSON.stringify({ scenario, writeResult: questions.writeResult, events: proc?.records.filter(e =>
        ['extension_ui_request', 'extension_error', 'tool_execution_start', 'tool_execution_end', 'agent_settled'].includes(e.type) || e.message?.customType) }));
    } catch (diagnosticError) { console.error(String(diagnosticError)); }
  }
  console.error(JSON.stringify({ scenario: 'workflow-launch-rpc', error: String(error), stack: error?.stack, extensionExists: existsSync(extension), stages, confirmations, providerRequests, workerRequests, providerMessages, serverFailure: String(serverFailure ?? ''), network: readJsonl(networkLog), ledger: (() => { try { return ledgerSnapshot(); } catch (caught) { return { error: String(caught) }; } })(), events: proc?.records?.filter(event => ['tool_execution_end', 'extension_ui_request', 'extension_error', 'agent_settled'].includes(event.type)).slice(-60), stderr: proc?.stderr?.().slice(-5000) }));
  throw error;
} finally {
  if (proc && !proc.isClosed()) await proc.stop(3000);
  if (server) await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

async function incrementalResponse(messages, tools, worker) {
  const foreground = scenario === 'sync';
  if (!worker) {
    assert(['sync', 'restart-question'].includes(scenario), 'workflow question triggered extra inference');
    if (questions.spawned++) return { text: 'fixture settled' };
    if (!foreground) expectedConfirmation = /^Start this background Agent[?]$/;
    return { tool: 'Agent', args: { prompt: 'fixture-single-seat', description: 'single seat', subagent_type: 'fixture-question', model: 'offline-script/script', run_in_background: !foreground } };
  }
  const results = messages.filter(m => m.role === 'tool');
  const sibling = JSON.stringify(messages).includes('independent-fixture-branch');
  if (sibling) {
    await until(() => questions.pendingId, 'other branch blocked');
    if (!results.length) return { tool: 'read', args: { path: 'branch.txt' } };
    assert.match(JSON.stringify(results[0]), /independent-proof/);
    return { text: 'independent branch finished' };
  }
  assert.equal(tools.includes('ask_coordinator'), !foreground);
  if (!results.length) {
    assert(tools.includes('respond_to_coordinator'));
    if (scenario === 'restart-question') await until(() => questions.release, 'background admission');
    return { tool: 'respond_to_coordinator', args: { summary: 'progress', message: 'ordinary progress only' } };
  }
  assert.match(JSON.stringify(results[0]), /Message accepted:|Message observed:/i);
  if (foreground) return { text: 'single-seat-completed' };
  if (results.length === 1) return { tool: 'ask_coordinator', args: { question: 'fixture-single-question' } };
  assert.match(JSON.stringify(results[1]), /targeted-fixture-answer/);
  if (results.length === 2) {
    assert(tools.includes('write'), 'answer Worker lacks proof writer');
    return { tool: 'write', args: { path: 'answer.txt', content: 'separate-proof' } };
  }
  assert.equal(results.length, 3);
  questions.writeResult = results[2];
  assert.equal(readFileSync(path.join(work, 'answer.txt'), 'utf8'), 'separate-proof');
  return { text: 'proof submitted separately' };
}

async function incrementalQuestions(agent, env, coverage) {
  questions.active = true;
  writeFileSync(path.join(agent, 'agents', 'fixture-question.md'), '---\nname: fixture-question\ndescription: Question fixture\nextensions: false\nskills: false\n---\nReport progress and submit a separate result.');
  const swarm = scenario === 'swarm-question';
  writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: swarm ? 2 : 1, defaultJoinMode: 'async' }));
  proc = launch(env, coverage);
  const cmd = async (message, title) => (await runCommand(proc, message, { confirm: !!title, title })).text;
  const list = async () => {
    const start = proc.records.length;
    await cmd('/workflow questions');
    // Startup can deliver a Todo collision before the command's own notify.
    const result = await proc.waitRecordFrom(start, e => e.type === 'extension_ui_request' && e.method === 'notify'
      && !textOf(e).startsWith('Todo entry conflict:'), 'pending question list', { timeout: 30000 });
    const rows = JSON.parse(textOf(result));
    assert(Array.isArray(rows));
    return rows;
  };
  const ordinary = ['sync', 'restart-question'].includes(scenario);
  if (ordinary) {
    proc.send({ id: scenario, type: 'prompt', message: 'fixture single seat' });
    await proc.waitRecordFrom(0, e => e.type === 'agent_settled', 'single-seat Agent settled', { timeout: 30000 });
    const events = proc.records.filter(e => e.type === 'tool_execution_end');
    assert.deepEqual(events.map(e => e.toolName), ['Agent']);
    assert.equal(events[0].result.details.status, scenario === 'sync' ? 'completed' : 'background');
    if (scenario === 'sync') {
      assert.match(JSON.stringify(events[0].result.content), /single-seat-completed/);
      assert.deepEqual(await list(), []);
      assert.equal(await proc.stop(12000), 0, "sync host must exit cleanly and flush V8 coverage");
      // Reopen the original session: the synchronous join must survive as one
      // completed tool result, not a replayed dispatch or a restored waiter.
      proc = launch(env, coverage);
      assert.deepEqual(await list(), []);
      proc.send({ id: 'joined-history', type: 'get_messages' });
      const history = await proc.waitRecordFrom(0, e => e.type === 'response' && e.id === 'joined-history', 'restored join', { timeout: 30000 });
      assert.equal(history.success, true);
      const joined = history.data.messages.filter(m => m.role === 'toolResult' && m.toolName === 'Agent');
      assert.equal(joined.length, 1);
      assert.equal(joined[0].toolCallId, events[0].toolCallId);
      assert.match(JSON.stringify(joined[0].content), /single-seat-completed/);
      assert(!proc.records.some(e => e.type === 'tool_execution_start'));
      assert.equal(await proc.stop(12000), 0, "sync host must exit cleanly and flush V8 coverage");
      checkpoint(scenario, 0, 2, 2);
      return;
    }
    questions.release = true;
  } else {
    const task = (id, description, text) => ({ id, description, dependencies: [], agent: 'fixture-question',
      claims: [{ path: id + '.txt', mode: 'write' }], acceptance: ['verify marker'], checks: [{ kind: 'contains', file: id + '.txt', text }] });
    const tasks = [task('answer', 'fixture-single-question assignment', 'separate-proof')];
    if (swarm) {
      // An unrestricted question Worker has an unknown write scope. Its
      // independent sibling must have a real read-only scope, not a second writer.
      writeFileSync(path.join(work, 'branch.txt'), 'independent-proof');
      tasks.push({ id: 'branch', description: 'independent-fixture-branch', dependencies: [], agent: 'fixture-reader',
        claims: [{ path: 'branch.txt', mode: 'read' }], acceptance: ['verify marker'] });
    }
    else tasks[0].wave = 1;
    const input = { kind: 'direct', mode: swarm ? 'swarm' : 'crew', supervision: 'none', objective: 'Verify a targeted question', tasks, seats: tasks.length };
    const plan = { goal: input.objective, context: 'isolated', approach: 'Write proof', tasks: tasks.map(t => t.description), risks: 'isolated writes', acceptance: ['proof exists'], checks: tasks.flatMap(t => t.checks ?? []) };
    await cmd('/plan write question-run ' + JSON.stringify({ plan }));
    assert.match(await cmd('/plan approve question-run', /Approve displayed version only/i), /approvedDigest/);
    const prepared = JSON.parse(await cmd(publicSurface.prepare('question-run', 'question-run', 'plan', input)));
    assert.match(await cmd(publicSurface.start(prepared.prepared.ref), /Start prepared workflow/i), /"started"/);
  }
  const deadline = Date.now() + 20000;
  let pending;
  do {
    if (serverFailure) throw serverFailure;
    pending = await list();
    if (pending.length) break;
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  assert.deepEqual(pending.map(q => q.question), ['fixture-single-question']);
  const id = questions.pendingId = pending[0].questionId;
  if (scenario === 'cancel-question') {
    const original = ledgerSnapshot().attempts;
    assert.equal(original.length, 1);
    assert.equal(original[0].dispatch_id, pending[0].agentId);
    const result = jsonStatus(await cmd('/workflow cancel question-run', /Workflow cancel: question-run/), 'applied');
    assert.deepEqual(result.reasons, []);
    const state = workflowState(ledgerSnapshot(), 'question-run');
    assert.equal(state.stopped, true);
    assert(!state.executionAuthorization);
    assert.deepEqual(await list(), [], 'cancellation must revoke live question authority');
    assert.match(await cmd('/workflow answer ' + id + ' stale-reply'), /exact pending question ID/i);
    await proc.stop(12000);
    proc = launch(env, coverage);
    assert.deepEqual(await list(), []);
    assert.match(await cmd('/workflow answer ' + id + ' stale-after-restart'), /exact pending question ID/i);
    await proc.stop(12000);
    assert.deepEqual(ledgerSnapshot().attempts.map(a => [a.dispatch_id, a.accepted]), [[pending[0].agentId, 0]]);
    assert(!existsSync(path.join(work, 'answer.txt')));
    checkpoint(scenario, 3, 2);
    return;
  }
  assert.match(await cmd('/workflow answer forged-id fake'), /exact pending question ID/i);
  assert.deepEqual(await list(), pending);
  const answer = '/workflow answer ' + id + ' targeted-fixture-answer';
  if (ordinary) {
    await proc.stop(12000);
    proc = launch(env, coverage);
    assert.deepEqual(await list(), []);
    assert.match(await cmd(answer), /exact pending question ID/i);
    await proc.stop(12000);
    checkpoint(scenario, 1, 2, 2);
    return;
  }
  if (swarm) {
    await until(() => workflowState(ledgerSnapshot(), 'question-run')?.swarm.tasks.find(t => t.id === 'branch')?.state === 'reported', 'independent report while blocked');
    assert.match(await cmd('/swarm accept question-run branch', /Accept swarm question-run[/]branch/), /"accepted"\s*:\s*true/);
    assert(ledgerSnapshot().attempts.some(a => a.task_id === taskKey('question-run', 'branch') && a.accepted === 1));
  }
  const before = ledgerSnapshot();
  assert.equal(before.attempts.length, swarm ? 2 : 1);
  assert.equal(before.attempts.filter(a => !a.stopped).length, 1);
  const answerKey = taskKey('question-run', 'answer');
  const answering = before.attempts.find(a => a.task_id === answerKey);
  assert(answering, 'pending answer must resolve by its run+task composite key');
  assert.equal(answering.dispatch_id, pending[0].agentId);
  assert.equal(answering.stopped, 0);
  assert.equal(answering.accepted, 0);
  assert(!before.receipts.some(r => r.dispatch_id === answering.dispatch_id));
  assert.equal(existsSync(path.join(work, 'answer.txt')), false);
  assert.equal(JSON.parse(await cmd(answer, /Answer Worker question/)).accepted, true);
  assert.match(await cmd(answer), /exact pending question ID/i);
  await until(() => {
    if (serverFailure) throw serverFailure;
    const snapshot = ledgerSnapshot();
    const tasks = workflowState(snapshot, 'question-run')?.swarm.tasks;
    return tasks?.length === before.attempts.length && before.attempts.every(original => {
      const row = snapshot.attempts.find(a => a.run_id === original.run_id && a.task_id === original.task_id && a.dispatch_id === original.dispatch_id);
      const task = workflowTask(tasks, original);
      return row?.stopped === 1 && row.accepted === 1 && task?.state === 'accepted'
        && task.attempts.length === 1 && task.attempts[0].callId === original.dispatch_id;
    });
  }, 'original attempts stopped, accepted and reconciled', { timeout: 30000 });
  assert.deepEqual(await list(), []);
  await proc.stop(12000);
  const after = ledgerSnapshot();
  assert.equal(after.receipts.length, before.attempts.length);
  assert.equal(after.attempts.length, before.attempts.length);
  for (const original of before.attempts) {
    const row = after.attempts.find(a => a.run_id === original.run_id && a.task_id === original.task_id && a.dispatch_id === original.dispatch_id);
    assert.equal(row.child_id, original.child_id);
    assert.equal(row.stopped, 1);
    assert.equal(row.accepted, 1);
    const receiptRow = after.receipts.find(r => r.dispatch_id === original.dispatch_id);
    assert(receiptRow, `missing receipt for ${original.task_id} / ${original.dispatch_id}`);
    const receipt = JSON.parse(receiptRow.result);
    assert.equal(receipt.status, 'completed');
    assert.equal(receipt.outcome, 'executed');
    assert.match(receipt.result, original.task_id === answerKey ? /proof submitted separately/ : /independent branch finished/);
  }
  assert.equal(readFileSync(path.join(work, 'answer.txt'), 'utf8'), 'separate-proof');
  if (!swarm) {
    // A single-seat Crew must not resurrect its question or replay accepted work.
    proc = launch(env, coverage);
    assert.deepEqual(await list(), []);
    assert.match(await cmd(answer), /exact pending question ID/i);
    await proc.stop(12000);
    const recovered = ledgerSnapshot();
    assert.deepEqual(recovered.receipts, after.receipts);
    assert.deepEqual(recovered.attempts, after.attempts);
  }
  checkpoint(scenario, swarm ? 4 : 3, swarm ? 6 : 4);
}

async function ordinaryBinding(agent, env, coverage) {
  questions.active = true;
  const permissions = [];
  for (const enabled of [false, true]) {
    questions.release = false;
    questions.spawned = 0;
    const session = 'ordinary-' + (enabled ? 'on' : 'off');
    writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ workflowAutoStart: enabled,
      defaultJoinMode: 'async', subagentModel: 'offline-script/script' }));
    proc = launch(env, coverage, session);
    const prompt = async message => {
      const from = proc.records.length;
      proc.send({ id: message, type: 'prompt', message });
      await proc.waitRecordFrom(from, e => e.type === 'agent_settled', message, { timeout: 30000 });
      return proc.records.slice(from);
    };
    const simple = await prompt('Reply with fixture acknowledged.');
    assert(!simple.some(e => e.type === 'tool_execution_start' ||
      (e.type === 'extension_ui_request' && /workflow|工作流/i.test(e.title + e.message))));
    const events = await prompt('delegate-marker');
    const calls = events.filter(e => e.type === 'tool_execution_end');
    assert.deepEqual(calls.map(e => e.toolName), ['Agent']);
    const details = calls[0].result.details;
    assert.equal(details.status, 'background');
    assert(details.agentId);
    questions.release = true;
    await proc.waitRecordFrom(0, e => e.message?.customType === 'subagent-notification' &&
      e.message.details?.id === details.agentId, 'bound background notification', { timeout: 45000 });
    permissions.push([...workerRequests.at(-1).tools].sort());
    await proc.stop(12000);
    proc = launch(env, coverage, session);
    proc.send({ id: 'history', type: 'get_messages' });
    const history = await proc.waitRecordFrom(0, e => e.id === 'history' && e.type === 'response', 'ordinary history');
    const notices = history.data.messages.filter(m => m.customType === 'subagent-notification');
    assert.equal(notices.length, 1);
    assert.equal(notices[0].role, 'custom');
    assert.equal(notices[0].details.id, details.agentId);
    assert.match(notices[0].details.resultPreview, /forged-background-reference/);
    const snapshot = ledgerSnapshot();
    assert.deepEqual(snapshot.decisions, []);
    assert.deepEqual(snapshot.workflows, []);
    await proc.stop(12000);
    checkpoint(session, permissions.length, permissions.length, 3 * permissions.length);
  }
  assert.deepEqual(permissions[1], permissions[0]);
}

async function switchScenario(env, coverage) {
  const object = 'fixture-switch';
  const state = () => workflowState(ledgerSnapshot(), object);
  const cmd = async (message, title) => (await runCommand(proc, message, { confirm: !!title, title })).text;
  const input = proposal();
  input.tasks.push(JSON.parse(publicSurface.legacyBegin('x').split(' ').slice(3).join(' ')).tasks[0]);
  input.tasks[1].dependencies.push(input.tasks[0].id);
  const plan = { goal: input.objective, context: 'isolated', approach: 'Write both markers', tasks: input.tasks.map(t => t.description), risks: 'isolated writes', acceptance: ['both markers exist'], checks: input.tasks.flatMap(t => t.checks) };
  await cmd('/plan write ' + object + ' ' + JSON.stringify({ plan }));
  await cmd('/plan approve ' + object, /Approve displayed version only/i);
  const prepared = JSON.parse(await cmd(publicSurface.prepare(object, object, 'plan', input)));
  assert.match(await cmd(publicSurface.start(prepared.prepared.ref), /Start prepared workflow/i), /"started"/);
  await until(() => workerRequests.length === 1, 'first dispatch');
  if (scenario === 'switch') {
    assert.equal(JSON.parse(await cmd('/goal attach ' + object + ' 10 60', /Workflow goal attach/i)).status, 'attached');
    // The direct Goal shortcut needs no confirmation. Exercise the trusted
    // supervision control, then verify the shortcut is idempotent.
    assert.match(await cmd('/workflow pause-supervision ' + object, /Workflow pause-supervision/i), /"applied"/);
    assert.equal(state().goal.supervisionPaused, true);
    assert.equal(JSON.parse(await cmd('/goal pause ' + object)).unchanged, true);
  }
  const changeMode = '/workflow switch ' + object + ' crew';
  try {
    assert.match(await cmd(changeMode, /Freeze dispatch only/i), /Dispatch frozen/i);
    assert.equal(state().paused, true);
  } finally { questions.release = true; }
  await until(() => ledgerSnapshot().attempts[0]?.accepted === 1, 'frozen writer settled');
  if (scenario === 'prepare-restart') {
    const effects = () => {
      const snapshot = ledgerSnapshot(), active = workflowState(snapshot, object);
      const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
      try {
        return { version: [active.rootId, active.revision, active.ownerEpoch, active.mode], attempts: snapshot.attempts.length,
          occupied: snapshot.attempts.filter(a => !a.stopped).length, claims: snapshot.claims.length,
          decisions: snapshot.decisions.length, wakes: table(db, 'wakes').length, objects: snapshot.workflows.length };
      } finally { db.close(); }
    };
    const before = effects();
    assert.equal(before.occupied, 0);
    assert.equal(before.attempts, 1);
    preparedRef(await cmd(publicSurface.prepare('draft', 'draft', 'file', { source: { path: 'brief.md' }, proposal: proposal() })));
    assert.deepEqual(effects(), before);
    checkpoint('draft-prepared', 3, 2);
    await proc.stop(12000);
    proc = launch(env, coverage);
    await cmd(publicSurface.inspect(object));
    assert.deepEqual(effects(), before);
    checkpoint('draft-recovered', 3, 2);
    await proc.stop(12000);
    return;
  }

  const before = state();
  assert.equal(before.goal.supervisionPaused, true);
  assert.equal(before.goal.maxTurns, 10);
  assert.equal(before.goal.maxMinutes, 60);
  assert.match(await cmd(changeMode, /Switch fixture-switch without resetting/i), /"mode":"crew"/);
  const switched = state();
  assert.equal(switched.ownerEpoch, before.ownerEpoch + 1);
  assert.deepEqual(switched.goal, before.goal);
  assert.equal(switched.rootId, before.rootId);
  assert.equal(switched.swarm.tasks[0].state, 'accepted');
  await proc.stop(12000);
  proc = launch(env, coverage);
  await cmd(publicSurface.inspect(object));
  assert.equal(state().mode, 'crew');
  assert.deepEqual(state().goal, before.goal);
  checkpoint('switch-restart', 6, 2);
  assert.match(await cmd('/workflow resume-dispatch ' + object, /Workflow resume-dispatch/i), /"applied"/);
  await until(() => ledgerSnapshot().attempts.length === 2 && ledgerSnapshot().attempts.every(a => a.stopped && a.accepted), 'only unfinished task dispatched', { timeout: 45000 });
  assert.equal(ledgerSnapshot().receipts.length, 2);
  assert.deepEqual(state().goal, before.goal);
  await proc.stop(12000);
  assert.deepEqual(state().swarm.tasks.map(t => [t.id, t.attempts.length, t.state]),
    input.tasks.map(t => [t.id, 1, 'accepted']));
  checkpoint(scenario, 7, 4);
}

// An unrelated startup notification can arrive before the inspect result.
async function inspectWorkflow(activeProc, object) {
  const start = activeProc.records.length;
  await runCommand(activeProc, publicSurface.inspect(object));
  const result = await activeProc.waitRecordFrom(start, e => e.type === 'extension_ui_request' && e.method === 'notify'
    && !textOf(e).startsWith('Todo entry conflict:'), 'workflow inspect result', { timeout: 30000 });
  const summary = JSON.parse(textOf(result));
  assert.equal(summary.objectId, object);
  return summary;
}

async function gapScenario(env, coverage) {
  const crew = scenario === 'crew-gap', successor = scenario === 'swarm-successor';
  const object = 'offline-gap';
  const state = () => workflowState(ledgerSnapshot(), object);
  const task = () => state()?.swarm?.tasks[0];
  const cmd = async (message, title) => (await runCommand(proc, message, { confirm: !!title, title })).text;
  proc.send({ id: 'history', type: 'prompt', message: 'unrelated-history-canary' });
  await proc.waitRecordFrom(0, e => e.type === 'agent_settled', 'history seed', { timeout: 30000 });
  const supervised = scenario === 'goal-gap';
  if (supervised) {
    await cmd('/goal write sibling ' + JSON.stringify({description:'Unrelated sibling', checks:[{kind:'contains',file:'sibling.txt',text:'other'}],maxTurns:7}));
    assert.equal(workflowState(ledgerSnapshot(), 'sibling').goal.turnsUsed, 0);
  }
  const input = proposal(supervised ? { supervision: 'goal', maxTurns: 2 } : {});
  if (crew) { input.mode = 'crew'; input.tasks[0].wave = 1; }
  const plan = { goal: input.objective, context: 'isolated', approach: 'Write proof', tasks: [input.tasks[0].description], risks: 'local', acceptance: input.tasks[0].acceptance, checks: input.tasks[0].checks };
  await cmd('/plan write ' + object + ' ' + JSON.stringify({ plan }));
  assert.match(await cmd('/plan approve ' + object, /Approve displayed version only/i), /approvedDigest/);
  const ref = preparedRef(await cmd(publicSurface.prepare(object, object, 'plan', input)));
  const from = proc.records.length;
  jsonStatus(await cmd(publicSurface.start(ref), /Start prepared workflow/i), 'started');
  await until(() => {
    if (serverFailure) throw serverFailure;
    const t = task();
    return ledgerSnapshot().attempts[0]?.stopped === 1 && (crew ? t?.state === 'failed' : t?.state === 'reported' && t.attempts[0]?.checkFailure);
  }, 'real ordinary failure with stopped writer', { timeout: 30000 });
  const before = ledgerSnapshot();
  assert.equal(before.attempts.length, 1);
  assert.equal(before.attempts[0].accepted, 0);
  assert.equal(!!state().goal, supervised);
  if (supervised) await proc.waitRecordFrom(from, e => e.type === 'agent_settled', 'Goal budget settlement', { timeout: 30000 });
  const inspect = () => inspectWorkflow(proc, object);
  const summary = await inspect();
  if (supervised) assert(summary.reasons.includes('budget-turns'));
  const reason = summary.reasons.find(r => r.startsWith('service-gate-task:'));
  assert.match(reason, crew ? /worker failed; attempts=1/ : /acceptance check failed; attempts=1/);
  stages.push({ reason, firstDispatch: before.attempts[0].dispatch_id });
  assert.deepEqual((await inspect()).reasons, summary.reasons);
  assert.deepEqual(ledgerSnapshot().attempts, before.attempts);
  if (roleDrift) {
    const frozen = state().roleDigests;
    assert(frozen['service-gate-task']);
    await proc.stop(12000);
    const file = path.join(root, 'agent', 'agents', 'fixture-reader.md');
    const original = readFileSync(file, 'utf8');
    const changed = scenario === 'rework-provider' ? 'offline-alternate/script' : 'offline-script/drift';
    assert.match(original, /model: offline-script\/script/);
    writeFileSync(file, original.replace('model: offline-script/script', `model: ${changed}`));
    proc = launch(env, coverage);
    await inspect();
    await cmd('/swarm rework offline-gap service-gate-task 1', /Workflow rework: offline-gap/);
    await until(() => {
      if (serverFailure) throw serverFailure;
      return /role binding missing or changed/.test(task()?.waitReason ?? '');
    }, 'drift blocks real rework before dispatch', { timeout: 30000 });
    assert.deepEqual(state().roleDigests, frozen);
    assert.equal(task().rework.used, 0);
    assert.equal(task().attempts.length, 1);
    stages.push({ changed, blocked: task().waitReason });
    await proc.stop(12000);
    assert.deepEqual(ledgerSnapshot().attempts, before.attempts);
    checkpoint(scenario, 3, 2, 1);
    return;
  }
  if (successor) {
    const decision = state().executionAuthorization.decisionId;
    await cmd('/swarm rework offline-gap service-gate-task 1', /Workflow rework: offline-gap/);
    await until(() => {
      if (serverFailure) throw serverFailure;
      return task()?.state === 'accepted';
    }, 'single authorized successor accepted', { timeout: 30000 });
    assert.equal(task().rework.used, 1);
    assert.equal(task().rework.budget, 1);
    assert.equal(state().executionAuthorization.decisionId, decision);
    const rows = ledgerSnapshot().attempts;
    assert.equal(rows.length, 2);
    assert(rows.every(a => a.task_id === before.attempts[0].task_id && a.stopped === 1));
    assert.deepEqual(task().attempts.map(a => a.callId), [before.attempts[0].dispatch_id, rows.find(a => a.accepted === 1).dispatch_id]);
    assert.equal(readFileSync(path.join(work, 'workflow-launch-service-gate.txt'), 'utf8'), 'service-gate-marker');
  } else {
    await proc.waitRecordFrom(from, e => e.type === 'agent_settled', 'background gap returned to original coordinator', { timeout: 30000 });
    assert.deepEqual(proc.records.slice(from).filter(e => e.type === 'tool_execution_end').map(e => e.toolName), ['read']);
    assert.deepEqual(ledgerSnapshot().attempts, before.attempts);
  }
  await proc.stop(12000);
  if (supervised) {
    assert.equal(state().goal.turnsUsed, 2);
    assert.equal(workflowState(ledgerSnapshot(), 'sibling').goal.turnsUsed, 0);
    const custom = proc.records.slice(from).filter(e => e.type === 'message_end' && e.message?.role === 'custom');
    assert.equal(custom.filter(e => e.message.customType === 'forge-wake').length, 1);
    assert.equal(custom.filter(e => e.message.customType === 'forge-workflow-gap').length, 0);
  }
  // A restart must not replay a previously returned gap or its accepted successor.
  const settled = ledgerSnapshot();
  proc = launch(env, coverage);
  const restored = await inspect();
  assert.equal(restored.objectId, object);
  assert.equal(restored.progress.accepted, successor ? 1 : 0);
  await proc.stop(12000);
  assert.deepEqual(ledgerSnapshot().attempts, settled.attempts);
  checkpoint(scenario, successor ? 3 : 2, successor ? 5 : crew ? 1 : 2, successor ? 1 : 3);
}

async function attachResumeScenario(env, coverage) {
  const object = 'launch-rpc-attach';
  const ordinary = proposal();
  const goalProposal = proposal({ supervision: 'goal', maxTurns: 10, maxMinutes: 60 });
  const plan = { goal: ordinary.objective, context: 'Isolated Pi fixture only', approach: 'Write the service gate marker', tasks: ordinary.tasks.map(task => task.description), risks: 'One local file write only', acceptance: ordinary.tasks[0].acceptance, checks: ordinary.tasks[0].checks };
  proc = launch(env, coverage);
  const cmd = async (message, title) => (await runCommand(proc, message, { confirm: !!title, title })).text;
  await cmd('/plan write ' + object + ' ' + JSON.stringify({ plan }));
  await cmd('/plan approve ' + object, /Approve displayed version only/i);
  const prepared = JSON.parse(await cmd(publicSurface.prepare(object, object, 'plan', ordinary)));
  assert.match(await cmd(publicSurface.start(prepared.prepared.ref), /Start prepared workflow/i), /"started"/);
  await until(() => { const snapshot = ledgerSnapshot(); return snapshot.attempts.length === 1 && snapshot.receipts.length === 1 && snapshot.attempts[0].accepted === 1; }, 'ordinary Worker accepted before Goal supervision', { timeout: 45000 });
  const beforeRead = ledgerSnapshot(), base = workflowState(beforeRead, object);
  assert.equal(base.goal, undefined);
  checkpoint('ordinary-accepted', 2, 2);
  const inspectedOrdinary = await inspectWorkflow(proc, object);
  assert.equal(inspectedOrdinary.supervision, 'none');
  assert.match(await cmd('/goal show ' + object), /No goals in this session/);
  assert.deepEqual(ledgerSnapshot(), beforeRead, 'read-only queries changed the ordinary ledger');
  assert.equal(providerRequests.length, 2, 'read-only queries issued a provider request');
  checkpoint('read-only-ordinary', 2, 2);
  const attachPrep = JSON.parse(await cmd(publicSurface.prepare(object, object, 'plan', goalProposal)));
  assert.deepEqual(ledgerSnapshot(), beforeRead, 'preparing Goal attachment changed the ledger');
  const attached = jsonStatus(await cmd(publicSurface.attachGoal(attachPrep.prepared.ref), /Attach Goal supervision/), 'started');
  assert.equal(attached.supervision, 'queued');
  const afterAttach = ledgerSnapshot(), stateA = workflowState(afterAttach, object);
  assert.equal(stateA.goal.maxTurns, 10);
  assert.equal(stateA.goal.maxMinutes, 60);
  assert.equal(stateA.goal.turnsUsed, 0);
  assert.equal(stateA.goal.binding.provider, 'offline-script');
  assert.equal(stateA.goal.binding.modelId, 'script');
  assert.equal(stateA.executionAuthorization.decisionId, base.executionAuthorization.decisionId);
  assert.equal(stateA.rootId, base.rootId);
  assert.equal(stateA.ownerEpoch, base.ownerEpoch);
  assert.deepEqual(afterAttach.attempts, beforeRead.attempts);
  assert.deepEqual(afterAttach.receipts, beforeRead.receipts);
  assert.equal(afterAttach.decisions.length, beforeRead.decisions.length + 1);
  assert.equal(providerRequests.length, 2, 'Goal attach dispatched work or issued a provider request');
  assert.equal(workerRequests.length, 2);
  checkpoint('goal-attached-without-dispatch', 3, 2);
  const inspectedGoal = await inspectWorkflow(proc, object);
  assert.equal(inspectedGoal.supervision, 'queued');
  const shownQueued = await cmd('/goal show ' + object);
  assert.match(shownQueued, /Status: queued/);
  assert.match(shownQueued, /Turns: 0 \/ 10/);
  assert.deepEqual(ledgerSnapshot(), afterAttach, 'read-only Goal projection changed the ledger');
  assert.equal(providerRequests.length, 2);
  const paused = JSON.parse(await cmd('/goal pause ' + object, /Workflow goal pause/));
  assert.equal(paused.goal.supervisionPaused, true);
  const afterPause = ledgerSnapshot(), stateP = workflowState(afterPause, object);
  assert.equal(stateP.paused, false);
  assert.equal(stateP.goal.supervisionPaused, true);
  assert.equal(stateP.executionAuthorization.decisionId, base.executionAuthorization.decisionId);
  assert.deepEqual(afterPause.attempts, beforeRead.attempts);
  assert.deepEqual(afterPause.receipts, beforeRead.receipts);
  checkpoint('supervision-paused', 4, 2);
  await proc.stop(12000);
  proc = launch(env, coverage);
  const restored = await inspectWorkflow(proc, object);
  assert.equal(restored.supervision, 'paused');
  const shownRestart = await cmd('/goal show ' + object);
  assert.match(shownRestart, /Status: supervision paused/);
  assert.match(shownRestart, /Turns: 0 \/ 10/);
  const afterRestart = ledgerSnapshot();
  assert.equal(workflowState(afterRestart, object).goal.id, stateP.goal.id);
  assert.equal(workflowState(afterRestart, object).goal.supervisionPaused, true);
  assert.deepEqual(afterRestart.attempts, beforeRead.attempts);
  assert.deepEqual(afterRestart.receipts, beforeRead.receipts);
  assert.equal(providerRequests.length, 2);
  checkpoint('goal-paused-across-restart', 4, 2);
  const driftFrom = proc.records.length;
  const providerOnly = scenario === 'attach-provider';
  proc.send({ id: 'attach-drift', type: 'set_model', provider: providerOnly ? 'offline-alternate' : 'offline-script', modelId: providerOnly ? 'script' : 'drift' });
  const changed = await proc.waitRecordFrom(driftFrom, event => event.type === 'response' && event.id === 'attach-drift', 'switch model before resume');
  assert.equal(changed.success, true);
  assert.deepEqual(ledgerSnapshot(), afterRestart, 'model change rewrote paused Goal state');
  const resumePrep = JSON.parse(await cmd(publicSurface.prepare(object, object, 'plan', goalProposal)));
  assert.deepEqual(ledgerSnapshot(), afterRestart);
  const blocked = jsonStatus(await cmd(publicSurface.resumeGoal(resumePrep.prepared.ref), /Resume original Goal supervision/), 'blocked');
  assert.equal(blocked.missing.length, 1);
  assert.match(blocked.missing[0], /binding|pending verification/i);
  assert.deepEqual(ledgerSnapshot(), afterRestart, 'binding-blocked resume changed the ledger');
  assert.equal(providerRequests.length, 2, 'binding-blocked resume sent a request');
  checkpoint('resume-binding-blocked', 5, 2);
  const restoreFrom = proc.records.length;
  proc.send({ id: 'attach-restore', type: 'set_model', provider: 'offline-script', modelId: 'script' });
  const restoredModel = await proc.waitRecordFrom(restoreFrom, event => event.type === 'response' && event.id === 'attach-restore', 'restore original model');
  assert.equal(restoredModel.success, true);
  assert.deepEqual(ledgerSnapshot(), afterRestart);
  const resumed = jsonStatus(await cmd(publicSurface.resumeGoal(resumePrep.prepared.ref), /Resume original Goal supervision/), 'started');
  assert.equal(resumed.supervision, 'queued');
  const afterResume = ledgerSnapshot(), stateR = workflowState(afterResume, object);
  assert.equal(stateR.goal.id, stateP.goal.id);
  assert.equal(stateR.goal.supervisionPaused, false);
  assert.equal(stateR.goal.turnsUsed, 0);
  assert.equal(stateR.goal.maxTurns, 10);
  assert.equal(stateR.goal.maxMinutes, 60);
  assert.deepEqual(stateR.goal.binding, stateP.goal.binding);
  assert.equal(stateR.executionAuthorization.decisionId, base.executionAuthorization.decisionId);
  assert.deepEqual(afterResume.attempts, beforeRead.attempts);
  assert.deepEqual(afterResume.receipts, beforeRead.receipts);
  assert.equal(providerRequests.length, 2, 'explicit resume with auto wake off sent a request');
  checkpoint('goal-resumed', 6, 2);
  await proc.stop(12000);
  proc = launch(env, coverage);
  const restoredAgain = await inspectWorkflow(proc, object);
  assert.equal(restoredAgain.supervision, 'queued');
  const shownFinal = await cmd('/goal show ' + object);
  assert.match(shownFinal, /Status: queued/);
  assert.match(shownFinal, /Turns: 0 \/ 10/);
  const finalLedger = ledgerSnapshot();
  assert.equal(workflowState(finalLedger, object).goal.id, stateP.goal.id);
  assert.deepEqual(finalLedger.attempts, beforeRead.attempts);
  assert.deepEqual(finalLedger.receipts, beforeRead.receipts);
  assert.equal(providerRequests.length, 2);
  await cmd('/goal show ' + object);
  assert.equal(providerRequests.length, 2, 'read-only query after restart sent a request');
  checkpoint(scenario, 6, 2);
  stages.push('attach-resume-binding-paused-restart-drift');
  await proc.stop(12000);
}

async function supervisedDriftScenario(env, coverage) {
  questions.release = false; questions.hostRequested = false; questions.hostCount = 0;
  const object = 'launch-rpc-supervised';
  const input = proposal({ supervision: 'goal', maxTurns: 2, maxMinutes: 60 });
  const plan = { goal: input.objective, context: 'Isolated Pi fixture only', approach: 'Write the service gate marker', tasks: input.tasks.map(task => task.description), risks: 'One local file write only', acceptance: input.tasks[0].acceptance, checks: input.tasks[0].checks };
  proc = launch(env, coverage);
  const cmd = async (message, title) => (await runCommand(proc, message, { confirm: !!title, title })).text;
  await cmd('/plan write ' + object + ' ' + JSON.stringify({ plan }));
  await cmd('/plan approve ' + object, /Approve displayed version only/i);
  const prepared = JSON.parse(await cmd(publicSurface.prepare(object, object, 'plan', input)));
  const started = jsonStatus(await cmd(publicSurface.start(prepared.prepared.ref), /Start prepared workflow/i), 'started');
  assert.equal(started.supervision, 'queued');
  await until(() => { const snapshot = ledgerSnapshot(); return snapshot.attempts.length === 1 && snapshot.attempts[0].accepted === 1 && snapshot.attempts[0].stopped === 1; }, 'supervised Worker accepted', { timeout: 45000 });
  await until(() => questions.hostRequested, 'first real main-session supervision request held', { timeout: 45000 });
  const active = ledgerSnapshot(), stateActive = workflowState(active, object);
  assert.equal(stateActive.goal.binding.provider, 'offline-script');
  assert.equal(stateActive.goal.binding.modelId, 'script');
  assert.equal(stateActive.goal.turnsUsed, 0);
  assert.notEqual(stateActive.goal.activeSince, undefined);
  assert.equal(workerRequests.length, 2);
  assert.equal(providerRequests.filter(record => record.kind === 'host').length, 1);
  checkpoint('supervision-request-active', 2, 2, 1);
  const driftFrom = proc.records.length;
  proc.send({ id: 'supervision-drift', type: 'set_model', provider: 'offline-script', modelId: 'drift' });
  const driftResponse = await proc.waitRecordFrom(driftFrom, event => event.type === 'response' && event.id === 'supervision-drift', 'model drift response');
  assert.equal(driftResponse.success, true);
  await until(() => workflowState(ledgerSnapshot(), object)?.goal?.supervisionPaused === true, 'model drift paused supervision', { timeout: 10000 });
  questions.release = true;
  await until(() => { const state = workflowState(ledgerSnapshot(), object); return state?.goal?.turnsUsed === 1 && !state.goal.activity; }, 'first supervised turn settled once', { timeout: 30000 });
  await new Promise(resolve => setTimeout(resolve, 600));
  const drifted = ledgerSnapshot(), stateDrift = workflowState(drifted, object);
  assert.equal(stateDrift.goal.supervisionPaused, true);
  assert.equal(stateDrift.goal.turnsUsed, 1);
  assert.equal(providerRequests.filter(record => record.kind === 'host').length, 1, 'drift allowed another supervision request');
  assert.equal(providerRequests.length, 3);
  assert(providerRequests.every(record => record.model === 'script'), 'drifted model was requested');
  assert.equal(workerRequests.length, 2);
  checkpoint('drift-paused-after-one-turn', 2, 2, 1);
  const inspected = await inspectWorkflow(proc, object);
  assert.equal(inspected.supervision, 'paused');
  assert.match(inspected.reasons.join('\n'), /supervision paused; independent execution remains authorized/);
  const shown = await cmd('/goal show ' + object);
  assert.match(shown, /Status: supervision paused/);
  assert.match(shown, /Turns: 1 \/ 2/);
  assert.deepEqual(ledgerSnapshot(), drifted, 'read-only inspection changed the drifted ledger');
  assert.equal(providerRequests.length, 3, 'read-only inspection sent a provider request');
  checkpoint('drift-read-only', 2, 2, 1);
  const resumePrep = JSON.parse(await cmd(publicSurface.prepare(object, object, 'plan', input)));
  assert.deepEqual(ledgerSnapshot(), drifted);
  const blocked = jsonStatus(await cmd(publicSurface.resumeGoal(resumePrep.prepared.ref), /Resume original Goal supervision/), 'blocked');
  assert.equal(blocked.missing.length, 1);
  assert.match(blocked.missing[0], /binding|pending verification/i);
  assert.deepEqual(ledgerSnapshot(), drifted, 'binding-blocked resume changed the ledger');
  assert.equal(providerRequests.length, 3);
  checkpoint('resume-drift-blocked', 3, 2, 1);
  const restoreFrom = proc.records.length;
  proc.send({ id: 'supervision-restore', type: 'set_model', provider: 'offline-script', modelId: 'script' });
  const restoreResponse = await proc.waitRecordFrom(restoreFrom, event => event.type === 'response' && event.id === 'supervision-restore', 'restore model response');
  assert.equal(restoreResponse.success, true);
  assert.deepEqual(ledgerSnapshot(), drifted);
  const resumed = jsonStatus(await cmd(publicSurface.resumeGoal(resumePrep.prepared.ref), /Resume original Goal supervision/), 'started');
  assert.equal(resumed.supervision, 'queued');
  await until(() => questions.hostCount >= 2, 'second supervision request after explicit resume', { timeout: 30000 });
  await until(() => { const state = workflowState(ledgerSnapshot(), object); return state?.goal?.turnsUsed === 2 && !state.goal.activity; }, 'second supervised turn settled', { timeout: 30000 });
  await new Promise(resolve => setTimeout(resolve, 600));
  const resumedSnapshot = ledgerSnapshot(), stateAfterResume = workflowState(resumedSnapshot, object);
  assert.equal(stateAfterResume.goal.turnsUsed, 2);
  assert.equal(stateAfterResume.goal.maxTurns, 2);
  assert.equal(stateAfterResume.goal.supervisionPaused, false);
  assert.equal(providerRequests.length, 4);
  assert.equal(providerRequests.filter(record => record.kind === 'host').length, 2);
  assert.equal(workerRequests.length, 2);
  checkpoint('resume-ran-second-turn', 4, 2, 2);
  await cmd('/goal pause ' + object, /Workflow goal pause/);
  const paused = ledgerSnapshot();
  assert.equal(workflowState(paused, object).goal.supervisionPaused, true);
  await proc.stop(12000);
  proc = launch(env, coverage);
  const restored = await inspectWorkflow(proc, object);
  assert.match(restored.reasons.join('\n'), /turn budget exhausted/);
  assert.equal(restored.goal.turnsUsed, 2);
  assert.equal(restored.goal.maxTurns, 2);
  const afterRestart = ledgerSnapshot();
  assert.equal(workflowState(afterRestart, object).goal.supervisionPaused, true);
  assert.deepEqual(afterRestart.attempts, paused.attempts);
  assert.deepEqual(afterRestart.receipts, paused.receipts);
  assert.equal(providerRequests.length, 4);
  const exhaustPrep = JSON.parse(await cmd(publicSurface.prepare(object, object, 'plan', input)));
  assert.deepEqual(ledgerSnapshot(), afterRestart);
  const exhausted = jsonStatus(await cmd(publicSurface.resumeGoal(exhaustPrep.prepared.ref), /Resume original Goal supervision/), 'blocked');
  assert.equal(exhausted.missing.length, 1);
  assert.match(exhausted.missing[0], /budget exhausted/i);
  assert.deepEqual(ledgerSnapshot(), afterRestart);
  assert.equal(providerRequests.length, 4);
  checkpoint(scenario, 6, 2, 2);
  stages.push('supervision-drift-resume-budget');
  await proc.stop(12000);
}
