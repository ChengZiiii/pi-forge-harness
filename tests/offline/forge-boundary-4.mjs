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
for (const conflict of [false,true]) {
  try { await run(conflict); } catch (error) { console.error(error); process.exitCode = 1; }
}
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
  const waits = false;
  const program = { v: 1, limits: { steps: 16, attempts: 12, parallel: 2, seconds: 600 },
    body: ['scan','inspect','review'].map(stage), final: ['suite'] };
  const bindings = { roles: scenario === 'questions' ? ['fixture-reader', 'fixture-question'] : ['fixture-reader'], inputs: {}, modules: {}, groups,
    questions: waits ? { proceed: { prompt: 'Proceed to review?', answer: 'bool' } } : {},
    artifacts: { audit: 'review.txt' }, checks: { suite: {
      entry: 'suite.mjs', args: ['fixture'], cwd: '.', timeout: 10, artifacts: ['audit'],
    } } };
  writeFileSync(path.join(work, 'brief.md'), 'Scan, inspect and review the synthetic fixture. Verify all three markers.');
  writeFileSync(path.join(work, 'suite.mjs'), `import { readFileSync, appendFileSync } from 'node:fs';
if (process.argv[2] !== 'fixture') throw Error('wrong fixed argument');
for (const id of ${JSON.stringify(scenario === 'w5' ? program.body.map(s => s.id) : ['scan','inspect','review'])}) if (readFileSync(id+'.txt','utf8') !== id) throw Error(id);
appendFileSync('audit.txt', 'verified\\n');\n`);
  return { source: { kind: 'file', path: 'brief.md' }, objectId: 'mixed', targetId: 'markers', objective: 'Verify synthetic markers',
    program: JSON.stringify(program), bindings: JSON.stringify(bindings) };
}

async function run(conflict) {
  const scenario = conflict ? 'collision' : 'independent';
  let releaseFirst;
  const observed = [], creator = false;
  const root = mkdtempSync(path.join(here, '.dynamic-rpc-'));
  const work = path.join(root, 'work');
  const coverage = path.join(root, 'coverage');
  const audit = path.join(work, 'audit.txt');
  const requests = [], writes = [], confirmations = [], frames = [], errors = [], usage = [];
  let input, asked = false;
  let proc, sequence = 0, expected;
  const api = commands();
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      for await (const chunk of req) body += chunk;
      const { model, messages, tools = [] } = JSON.parse(body);
      assert.equal(model, creator ? 'designer' : scenario === 'delegate' && requests.length === 1 ? 'designer' : 'script');
      const names = tools.map(t => t.function.name);
      const jobs = new Set([...JSON.stringify(messages).matchAll(/DYNAMIC_JOB_(scan|inspect|review|first|second|third)/g)].map(m => m[1]));
      const seed = !requests.length && JSON.stringify(messages).includes('DYNAMIC_SESSION_SEED');
      const [job] = jobs;
      if (!seed) {
        assert.equal(jobs.size, 1);
        assert(!names.includes('Agent') && !names.some(n => n.startsWith('dynamic_')));
      }
      const id = 'local-' + requests.push(seed ? 'seed' : job);
      const tool = !seed && messages.at(-1).role !== 'tool';
      const delta = { role: 'assistant' };
      if (seed) delta.content = 'Fixture session initialized.';
      else if (tool) {
        if (conflict && job === 'scan' && writes.includes(job)) return; // Hold second owner before write.
        assert(names.includes('write'));
        assert(!writes.includes(job), `duplicate write ${job}`);
        writes.push(job);
        delta.tool_calls = [{ index: 0, id: `${id}-write`, type: 'function', function: {
          name: 'write', arguments: JSON.stringify({ path: `${job}.txt`, content: job }),
        } }];
      } else {
        assert.equal(readFileSync(path.join(work, `${job}.txt`), 'utf8'), job);
        observed.push(job);
        if (!conflict || job !== 'scan') return; // Interrupt before Worker receipt.
        await new Promise(resolve => { releaseFirst = resolve; });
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
    return predicate();
  }, label, { timeout: 30000, interval: 50 });
  function snapshot(id) {
    const db = new DatabaseSync(path.join(root,'forge','ledger.sqlite'), { readOnly:true });
    try { return JSON.parse(db.prepare('SELECT checkpoint FROM dynamic_roots WHERE root=?').get(id).checkpoint).snapshot; }
    finally { db.close(); }
  }
  try {
    mkdirSync(work);
    input = fixture(scenario, work);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const { env, agent, networkLog } = createIsolatedEnv(root, { port });
    mkdirSync(path.join(agent, 'agents'));
    writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ maxConcurrent: 2 }));
    writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), [
      '---', 'name: fixture-reader', 'description: Write one synthetic marker', 'tools: read,write',
      'model: offline-script/script', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
      'Write the assigned marker and return the requested JSON.', '',
    ].join('\n'));
    writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always',
      defaultProvider: 'offline-script', defaultModel: 'script' }));
    writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': {
      baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
      models: (['script']).map(id => ({ id, name: id, reasoning: false, input: ['text'], contextWindow: 32768,
        maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
    } } }));
    const versions = checkVersions(defaultPi, env, coverage);
    env.NODE_V8_COVERAGE = coverage;
    // Hard termination skips Node's exit-time V8 flush. Snapshot on request
    // after the two real workers have started, before terminating the host.
    const flush = path.join(root, 'flush-coverage.cjs');
    const marker = path.join(root, 'flush-request');
    if (!conflict) {
      writeFileSync(flush, `const fs = require('node:fs'), v8 = require('node:v8');
const marker = ${JSON.stringify(marker)};
const timer = setInterval(() => {
  if (!fs.existsSync(marker)) return;
  clearInterval(timer);
  v8.takeCoverage();
  fs.writeFileSync(marker + '.done', 'flushed');
}, 50);
timer.unref();`);
      env.NODE_OPTIONS += ` --require="${flush.replaceAll(path.sep, '/')}"`;
    }
    launch(env);
      await rpc('prompt', { message: 'DYNAMIC_SESSION_SEED' });
      await proc.waitRecordFrom(0, e => e.type === 'agent_end', 'persist local session');
      assert.deepEqual(requests, ['seed']);
    async function start(draft) {
      const prepared = JSON.parse(await command(api.prepare(draft)));
      assert.equal(prepared.status, 'prepared');
      const ref = prepared.prepared.ref;
      await command(api.approve(ref), /Approve source only/i);
      const result = JSON.parse(await command(api.start(ref), /Start .*workflow/i));
      assert.equal(result.status, 'started');
      return result.runId;
    }
    const a = await start(input);
    await wait(() => observed.length === 1, 'first write');
    const program = JSON.parse(input.program);
    if (!conflict) [program.body[0],program.body[1]] = [program.body[1],program.body[0]];
    const b = await start({...input, objectId:'second', targetId:'secondmarkers', program:JSON.stringify(program)});
    if (!conflict) await wait(() => observed.length === 2, 'second write');
    const status = async id => JSON.parse(await command(api.status(id)));
    const other = await status(b);
    const roots = [a,b];
    function measure() {
      const rows = attempts();
      return roots.map(id => {
        const {definition,state,seq} = snapshot(id);
        const charged = state.budget.charged;
        const flights = state.control.flights.map(f => f.attempt);
        assert.deepEqual(charged,rows.filter(r => r.root === id).map(r => r.dispatch_id));
        assert.deepEqual(flights,charged);
        return {decision:definition.decisionId, charged, flights, seq};
      });
    }
    const before = measure();
    const peak = attempts().filter(r => !r.stopped).length;
    console.log(JSON.stringify({scenario,peak,before,observed,waiting:other.dynamic?.waiting,reason:other.reason}));
    assert(before.every(r => r.decision));
    assert.notEqual(before[0].decision,before[1].decision);
    assert.equal(peak,conflict ? 1 : 2);
    if (conflict) {
      assert.equal(other.dynamic?.waiting,'resource');
      releaseFirst();
      await wait(() => requests.filter(r=>r==='scan').length === 3, 'second owner admitted');
      const rows = attempts();
      assert.equal(rows.find(r=>r.root===a).stopped,1);
      assert.equal(rows.filter(r=>r.root===b).length,1);
      assert.equal(snapshot(b).state.budget.charged.length,1);
      console.log({released:true, requests});
    }
    else {
      const {sessionFile,sessionId} = await rpc('get_state');
      assert(path.resolve(sessionFile).startsWith(path.resolve(env.PI_CODING_AGENT_SESSION_DIR) + path.sep));
      const db = new DatabaseSync(path.join(root,'forge','ledger.sqlite'), { readOnly:true });
      const prior = db.prepare('SELECT owner,generation FROM runs WHERE parent_session=?').get(sessionId);
      db.close();
      writeFileSync(marker, 'flush');
      await wait(() => existsSync(marker + '.done'), 'pre-kill SDK coverage');
      await proc.kill();
      assert(proc.isClosed());
      for (let restart=1; restart<=2; restart++) {
        launch(env,sessionFile);
        assert.equal((await rpc('get_state')).sessionId,sessionId);
        if (restart === 1) {
          const recovery = await command(`/forge recovery control ${prior.owner} ${prior.generation} isolated Pi process exit observed after kill`, /Forge control recovery/);
          assert.match(recovery, /"recovered":\s*"control"/);
        }
        const states = [await status(a),await status(b)];
        const after = measure();
        console.log(JSON.stringify({restart,after,requests,observed,states:states.map(s=>[s.status,s.reason,s.dynamic?.waiting])}));
        assert.deepEqual(after,before);
        assert.deepEqual(writes,['scan','inspect']);
        assert.equal(requests.length,5);
        assert(states.every(s => s.dynamic?.waiting === 'verification'));
        if (restart === 1) assert.equal(await proc.stop(),0);
      }
    }
    assert.equal(await proc.stop(),0);
    if (errors.length) throw errors[0];
    const local = assertLoopbackOnly(networkLog, port);
    assert(local.length > 0);
    assertZeroRealTokens(usage);
    checkExecutedSdk(coverage);
    console.log({scenario,versions,localConnections:local.length});
  } catch (error) { console.error(JSON.stringify({requests,writes,confirmations,frames,rows: attempts()})); throw error; } finally {
    if (proc && !proc.isClosed()) await proc.stop(3000);
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
