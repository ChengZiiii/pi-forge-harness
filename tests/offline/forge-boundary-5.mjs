// Real Pi + built extension. No direct workflow calls or ledger mutation.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultPi, spawnPiRpc, until } from './rpc-harness.mjs';
import { createIsolatedEnv, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { checkExecutedSdk, checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const extension = path.resolve(here, '../../dist/index.js');
import { createHash } from 'node:crypto';
// Isolated variants of the dynamic-rpc questions fixture.
for (const action of process.argv.includes('--restart-only') ? ['restart'] : process.argv.includes('--cancel-only') ? ['cancel'] : ['cancel', 'restart']) await run(action);
// Keep the public command contract in one place while the launch surface lands.
function commands() {
  return {
    prepare: input => `/dynamic prepare ${JSON.stringify(input)}`,
    approve: ref => `/workflow approve-source ${ref}`,
    start: ref => `/dynamic start ${ref}`,
    status: run => `/dynamic status ${run}`,
    answer: (run, request) => `/dynamic answer ${run} ${request} true`,
    cancel: run => `/dynamic cancel ${run}`,
  };
}

function fixture(scenario, work) {
  const modes = { ...(scenario === 'w5' ? { first: 'solo', second: 'solo', third: 'solo' } : {}), scan: 'solo', inspect: 'swarm', review: 'crew' };
  const stage = id => ({ id, op: 'stage', mode: modes[id], group: id, args: {} });
  const groups = Object.fromEntries(Object.entries(modes).map(([id, mode]) => [id, {
    mode, inputs: {}, result: 'job', tasks: { job: {
      role: 'fixture-reader', description: `DYNAMIC_JOB_${id} write ${id}.txt and return JSON true`,
      dependencies: [], acceptance: ['receipt'], resources: [`${id}.txt`], output: 'bool', attempts: 1,
      ...(mode === 'crew' ? { wave: 1 } : {}),
    } },
  }]));
  const waits = !['mixed','revision','delegate','fault','fault-revision','rebind','w5'].includes(scenario);
  const program = { v: 1, limits: { steps: 16, attempts: 12, parallel: 2, seconds: 600 },
    body: [stage('scan'), ...(waits ? [{ id: 'fork', op: 'parallel', branches: {
      left: [{ id: 'permission', op: 'ask', ref: 'proceed' }], right: [stage('inspect')],
    } }] : [stage('inspect')]), stage('review')], final: ['suite'] };
  if (scenario === 'capacity') {
    program.body = [{ op: 'parallel', id: 'fork', branches: { left: [stage('scan')], right: [stage('inspect')] } }, stage('review')];
  }
  if (scenario === 'questions') {
    groups.inspect.tasks.job.role = 'fixture-question';
    program.limits.fills = 2;
    program.body[1].branches.tail = [{ id: 'next', op: 'hole', inputs: { report: 'scan' },
      returns: 'bool', groups: ['review'], checks: [], maxSteps: 4, maxFills: 2 }];
  }
  const bindings = { roles: scenario === 'questions' ? ['fixture-reader', 'fixture-question'] : ['fixture-reader'], inputs: {}, modules: {}, groups,
    questions: waits ? { proceed: { prompt: 'Proceed to review?', answer: 'bool' } } : {},
    artifacts: { audit: 'review.txt' }, checks: { suite: {
      entry: 'suite.mjs', args: ['fixture'], cwd: '.', timeout: 10, artifacts: ['audit'],
    } } };
  groups.review.inputs = { flag: 'bool' };
  program.body[2].args = { flag: 'scan' };
  writeFileSync(path.join(work, 'brief.md'), 'Scan, inspect and review the synthetic fixture. Verify all three markers.');
  writeFileSync(path.join(work, 'suite.mjs'), `import { readFileSync, appendFileSync } from 'node:fs';
if (process.argv[2] !== 'fixture') throw Error('wrong fixed argument');
for (const id of ${JSON.stringify(scenario === 'w5' ? program.body.map(s => s.id) : ['scan','inspect','review'])}) if (readFileSync(id+'.txt','utf8') !== id) throw Error(id);
appendFileSync('audit.txt', 'verified\\n');\n`);
  return { source: { kind: 'file', path: 'brief.md' }, objectId: 'mixed', targetId: 'markers', objective: 'Verify synthetic markers',
    program: JSON.stringify(program), bindings: JSON.stringify(bindings) };
}

async function run(action) {
  const scenario = 'questions';
  const root = mkdtempSync(path.join(here, '.dynamic-rpc-'));
  const work = path.join(root, 'work');
  const coverage = path.join(root, 'coverage');
  const audit = path.join(work, 'audit.txt');
  const requests = [], writes = [], confirmations = [], frames = [], errors = [], usage = [];
  const w5 = scenario === 'w5';
  const fault = w5 || scenario === 'fault' || scenario === 'fault-revision';
  const race = scenario === 'seat-drift';
  const restart = action === 'restart';
  let posts = 0;
  const cancelled = ['cancel', 'questions'].includes(scenario);
  const evidence = {};
  let creator = scenario === 'rebind';
  let input, asked = false;
  let proc, sequence = 0, expected;
  const api = commands();
  const server = createServer(async (req, res) => {
    try {
      posts++;
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      for await (const chunk of req) body += chunk;
      const { model, messages, tools = [] } = JSON.parse(body);
      assert.equal(model, creator ? 'designer' : scenario === 'delegate' && requests.length === 1 ? 'designer' : 'script');
      const names = tools.map(t => t.function.name);
      const jobs = new Set([...JSON.stringify(messages).matchAll(/DYNAMIC_JOB_(scan|inspect|review|first|second|third)/g)].map(m => m[1]));
      // Pi may defer writing a session until its first assistant turn.
      const seed = (restart || w5 || scenario === 'race-fill' || scenario === 'rebind') && requests.length < (scenario === 'rebind' ? 2 : 1) && jobs.size === 0 &&
        messages.at(-1)?.role === 'user' && JSON.stringify(messages.at(-1)).includes('DYNAMIC_SESSION_SEED');
      if (!seed) assert.equal(jobs.size, 1, 'unexpected main model request or ambiguous worker');
      const [job] = jobs;
      if (!seed) assert(!names.includes('Agent') && !names.some(name => name.startsWith('dynamic_')));
      const id = `local-${requests.push(seed ? 'seed' : job)}`;
      const question = scenario === 'questions' && job === 'inspect' && !writes.includes(job);
      const malformed = fault && job === 'inspect' && requests.filter(r => r === job).length === 1;
      const tool = question || (!malformed && !seed && messages.at(-1)?.role !== 'tool');
      const delta = { role: 'assistant' };
      if (seed) delta.content = 'Fixture session initialized.';
      else if (malformed) delta.content = '{"wrong":true}'; // normal stop, invalid bool receipt
      else if (question && !asked) {
        assert(names.includes('ask_coordinator'));
        asked = true;
        delta.tool_calls = [{ index: 0, id: `${id}-ask`, type: 'function', function: {
          name: 'ask_coordinator', arguments: JSON.stringify({ question: 'Which marker?' }),
        } }];
      } else if (tool) {
        if (question) throw Error('old question resumed');
        assert(names.includes('write'));
        assert((scenario === 'loop-fill' && job === 'inspect' && writes.filter(j => j === job).length === 1) || !writes.includes(job), `duplicate write ${job}`);
        writes.push(job);
        delta.tool_calls = [{ index: 0, id: `${id}-write`, type: 'function', function: {
          name: 'write', arguments: JSON.stringify({ path: `${job}.txt`, content: job }),
        } }];
      } else {
        assert.equal(readFileSync(path.join(work, `${job}.txt`), 'utf8'), job);
        delta.content = 'true';
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (delta, finish_reason, usage) => res.write(`data: ${JSON.stringify({ id, model,
        object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta, finish_reason }], usage })}\n\n`);
      send(delta, null);
      send({}, tool ? 'tool_calls' : 'stop', { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
      res.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error);
      res.writeHead(400).end('Unexpected local request');
    }
  });
  function attempts() {
    const file = path.join(root, 'forge', 'ledger.sqlite');
    if (!existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true });
    try { return db.prepare(`SELECT a.dispatch_id,a.accepted,a.stopped,coalesce(w.root_id,(SELECT root FROM dynamic_roots WHERE run_id=a.run_id AND instr(checkpoint,a.dispatch_id)>0)) AS root FROM attempts a LEFT JOIN workflow_admissions w ON w.attempt_id=a.dispatch_id ORDER BY a.rowid`).all(); }
    finally { db.close(); }
  }
  function launch(env, session) {
    proc = spawnPiRpc({ pi: defaultPi, cwd: work, env, label: `dynamic-${scenario}`, args: [
      '--mode', 'rpc', ...(session ? ['--session', session] : ['--session-id', `dynamic-${scenario}${creator ? '-creator' : ''}`]),
      '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates',
      '--no-themes', '--no-context-files', '--tools', scenario === 'delegate' ? 'read,bash,Agent' :
        // Pi filters registration, not just activation. Keep the inactive answer port available.
        scenario === 'questions' ? 'read,bash,answer_worker_question' : 'read,bash', '--provider', 'offline-script',
      '--model', creator ? 'designer' : 'script', '--extension', extension,
    ], onEvent(event) {
      if (event.type === 'message_end') usage.push(event.message);
      if (event.type !== 'extension_ui_request') return;
      if (event.method === 'setWidget' && event.widgetKey === 'pi-forge-workflows') frames.push(event.widgetLines ?? []);
      if (event.method !== 'confirm') return;
      const confirmed = !!expected?.test(event.title);
      confirmations.push({ title: event.title, confirmed });
      expected = undefined;
      proc.respond(event, { confirmed });
    } });
  }
  async function rpc(type, fields = {}) {
    const id = `dynamic-${++sequence}`;
    proc.send({ type, id, ...fields });
    const response = await proc.waitResponse(id, { timeout: 30000 });
    assert.equal(response.success, true, response.error);
    return response.data;
  }
  async function command(message, title) {
    const offset = proc.records.length;
    expected = title;
    await rpc('prompt', { message });
    const note = await proc.waitRecordFrom(offset, e => e.type === 'extension_ui_request' && e.method === 'notify' && !e.message.startsWith('Todo entry conflict:'), message.split(' ')[1]);
    assert.equal(expected, undefined, 'missing product confirmation');
    return note.message;
  }
  const wait = (predicate, label) => until(() => {
    if (errors.length) throw errors[0];
    const dbPath = path.join(root,'forge','ledger.sqlite');
    if (existsSync(dbPath)) {
      const db = new DatabaseSync(dbPath, {readOnly:true});
      try {
        const row = db.prepare("SELECT json_extract(checkpoint,'$.snapshot.state.error') AS error FROM dynamic_roots").get();
        assert(!row?.error, JSON.stringify({ error:row?.error, requests, writes, rows:attempts() }));
      } finally { db.close(); }
    }
    return predicate();
  }, label, { timeout: 60000, interval: 50 });
  try {
    mkdirSync(work);
    input = fixture(scenario, work);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const { env, agent, networkLog } = createIsolatedEnv(root, { port });
    mkdirSync(path.join(agent, 'agents'));
    writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), [
      '---', 'name: fixture-reader', 'description: Write one synthetic marker', 'tools: read,write',
      'model: offline-script/script', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
      'Write the assigned marker and return the requested JSON.', '',
    ].join('\n'));
    // Only this background role uses the normal messaging surface. Explicit
    // tool allowlists and file-only scoped Workers have no question port.
    if (scenario === 'questions') writeFileSync(path.join(agent, 'agents', 'fixture-question.md'), [
      '---', 'name: fixture-question', 'description: Ask before writing the inspect marker',
      'model: offline-script/script', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
      'Ask the coordinator which marker to write, then return the requested JSON.', '',
    ].join('\n'));
    writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always',
      defaultProvider: 'offline-script', defaultModel: 'script' }));
    writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': {
      baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
      models: (creator || race || scenario === 'delegate' ? ['script', 'designer'] : ['script']).map(id => ({ id, name: id, reasoning: false, input: ['text'], contextWindow: 32768,
        maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
    } } }));
    const versions = checkVersions(defaultPi, env, coverage);
    env.NODE_V8_COVERAGE = coverage;
    launch(env);
    if (restart || creator || w5 || scenario === 'race-fill') {
      await rpc('prompt', { message: 'DYNAMIC_SESSION_SEED' });
      await proc.waitRecordFrom(0, e => e.type === 'agent_end', 'persist local session');
      assert.deepEqual(requests, ['seed']);
    }
    const seedCount = requests.length;
    const prepared = JSON.parse(await command(api.prepare(input)));
    assert.equal(prepared.status, 'prepared', JSON.stringify(prepared.missing));
    const ref = prepared.prepared.ref;
    assert.match(ref, /^[a-f0-9-]{36}$/i);
    assert.match(await command(api.approve(ref), /Approve source only/i), /source approved only/i);
    assert.deepEqual(attempts(), evidence.design ? [evidence.design] : []);
    assert.equal(requests.length, seedCount);
    assert(!existsSync(audit));
    const started = JSON.parse(await command(api.start(ref), /Start .*workflow/i));
    assert.equal(started.status, 'started', JSON.stringify(started.missing));
    const runId = started.runId;
    assert.equal(typeof runId, 'string');
    const status = async () => {
      const result = JSON.parse(await command(api.status(runId)));
      assert.equal(result.runId, runId);
      return result;
    };
      const snapshot = id => {
        const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
        try { return JSON.parse(db.prepare('SELECT checkpoint FROM dynamic_roots WHERE root=?').get(id).checkpoint).snapshot; }
        finally { db.close(); }
      };
    const reopen = async () => {
      const { sessionFile, sessionId } = await rpc('get_state');
      assert(sessionFile && path.resolve(sessionFile).startsWith(path.resolve(env.PI_CODING_AGENT_SESSION_DIR) + path.sep));
      assert.equal(await proc.stop(), 0);
      launch(env, sessionFile);
      assert.equal((await rpc('get_state')).sessionId, sessionId);
    };
    const pendingSites = () => snapshot(runId).state.overlay.pending;
    if (scenario === 'questions') {
      await wait(() => asked && /answer required|待答复/i.test(frames.at(-1)?.join(' ')), 'Worker and ask pending');
      let worker;
      for (let n = 0; !worker && n < 20; n++) {
        if (errors.length) throw errors[0];
        [worker] = JSON.parse(await command('/workflow questions'));
        if (!worker) await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(worker?.question, 'Which marker?');
      const pending = (await status()).questions;
      assert.equal(pending.length, 1);
      assert.notEqual(worker.questionId, pending[0].id);

      const site = pendingSites()[0];
      assert(site);
      const rows = attempts();
      const stage = flag => ({ id: 'checkflag', op: 'stage', mode: 'crew', group: 'review', args: { flag } });
      const submit = (id, node) => command(`/dynamic fill ${runId} ${id} ${JSON.stringify({body:[node], return:node.id})}`);
      if (action === 'cancel') {
        // scan is in the parent scope but only its report alias is visible here.
        const outside = await submit(site.requestId, stage('scan'));
        const wrong = await submit(site.requestId, {id:'record', op:'parallel', branches:{one:[stage('report')]}});
        console.log({outside, wrong, installed:snapshot(runId).state.overlay.installed.length, extra:attempts().length-rows.length});
        assert.match(outside, /args.flag|reference|scope/);
        assert.match(wrong, /\$fill.return/);
        assert.deepEqual(snapshot(runId).state.overlay.installed, []);
        assert.deepEqual(attempts(), rows);
        const paused = JSON.parse(await command(`/dynamic pause-dispatch ${runId}`, /Workflow pause-dispatch/i));
        assert.equal(paused.status, 'applied', JSON.stringify(paused));
        assert.match(await submit(site.requestId, stage('report')), /fill authority|stale fill/i);
        assert.deepEqual(snapshot(runId).state.overlay.installed, []);
        assert.deepEqual(attempts(), rows);
        const resumed = JSON.parse(await command(`/dynamic resume-dispatch ${runId}`, /Workflow resume-dispatch/i));
        assert.equal(resumed.status, 'applied', JSON.stringify(resumed));
        assert.equal(JSON.parse(await submit(site.requestId, stage('report'))).status, 'installed');
        assert.equal(snapshot(runId).state.overlay.installed.length, 1);
        assert.deepEqual(attempts(), rows);
        assert.match(await command(api.cancel(runId), /Workflow cancel/), /applied/i);
      } else await reopen();
      const old = await command(`/workflow answer ${worker.questionId} INSPECT_ONLY`);
      const restored = await status();
      console.log({action, runId, old, restored, pending:pendingSites().length, requests,writes});
      assert.match(old, /exact pending question ID/);
      assert.deepEqual(JSON.parse(await command('/workflow questions')), []);
      if (action === 'restart') {
        const fenced = attempts();
        assert.deepEqual(restored.questions,pending);
        assert.equal(restored.fills.length,1);
        assert.match(await command(api.answer(runId,pending[0].id), /Answer Dynamic question/), /answered/i);
        assert.equal(JSON.parse(await submit(restored.fills[0].id, stage('report'))).status,'installed');
        assert.equal(snapshot(runId).state.overlay.installed.length,1);
        assert.deepEqual(attempts(), rows);
        assert.equal((await status()).status, 'blocked');
      }
      assert.equal(await proc.stop(),0);
      if (errors.length) throw errors[0];
      assert.equal(writes.filter(x=>x==='scan').length,1);
    }
    const local = assertLoopbackOnly(networkLog, port);
    assert(local.length > 0);
    assertZeroRealTokens(usage);
    checkExecutedSdk(coverage);
    console.log({action,versions,local:local.length,requests,writes});
  } catch (error) { console.error(JSON.stringify({requests,writes,confirmations,frames,rows: attempts()})); throw error; } finally {
    if (proc && !proc.isClosed()) await proc.stop(3000);
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
