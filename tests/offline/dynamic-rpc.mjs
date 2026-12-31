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
const extension = path.resolve(process.env.PI_FORGE_SKILL_PACKAGE || path.resolve(here, '../..'), 'dist/index.js');
import { createHash } from 'node:crypto';
import { ownerScript } from './dynamic-owner.mjs';
import { channelScript } from './dynamic-channels.mjs';
import { localStepsRpc } from './dynamic-local-steps.mjs';
import { inspectorRpc } from './inspector-scenes.mjs';
import { asTypedDraft } from './typed-authoring.mjs';
import { inspectReport } from './markdown-delivery.mjs';
const scenarios = ['channels', 'local-steps', 'mixed', 'restart', 'paused-restart', 'retry-restart', 'same-process', 'cancel', 'capacity', 'updates', 'roots', 'questions', 'delegate', 'revision', 'fault', 'fault-revision', 'bad-root', 'background-conflict', 'seat-drift', 'idle-history', 'rebind', 'loop-fill', 'race-fill', 'w5', 'owner', 'owner-goal', 'owner-wake'];
const args = process.argv.slice(2);
assert(args.length === 0 || (args.length === 1 && scenarios.some(s => args[0] === `--scenario=${s}`)),
  `node tests/offline/dynamic-rpc.mjs [--scenario=${scenarios.join('|')}]`);
assert(existsSync(extension), 'Build Pi Forge before running this fixture');
for (const scenario of args.length ? [args[0].slice(11)] : scenarios) await run(scenario);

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
  if (scenario === 'retry-restart') groups.scan.tasks.job.attempts = 2;
  const waits = !['mixed','revision','delegate','fault','fault-revision','bad-root','rebind','w5'].includes(scenario);
  const program = { v: 1, limits: { steps: 16, attempts: 12, parallel: 2, seconds: 600 },
    body: [stage('scan'), ...(waits ? [{ id: 'fork', op: 'parallel', branches: {
      left: [{ id: 'permission', op: 'ask', ref: 'proceed' }], right: [stage('inspect')],
    } }] : [stage('inspect')]), stage('review')], final: ['suite'] };
  if (scenario === 'capacity') {
    program.body = [{ op: 'parallel', id: 'fork', branches: { left: [stage('scan')], right: [stage('inspect')] } }, stage('review')];
  }
  if (scenario.startsWith('owner')) {
    program.limits.fills = 1;
    program.body.pop();
    if (scenario === 'owner') program.body[1].branches.choice = [{ id: 'choice', op: 'ask', ref: 'preference' }];
    program.body[1].branches.tail = [{ id: 'next', op: 'hole', inputs: { report: 'scan' }, returns: 'bool', groups: ['review'], checks: [], maxSteps: 2, maxFills: 1 }];
  }
  if (scenario === 'questions') {
    groups.inspect.tasks.job.role = 'fixture-question';
    program.limits.fills = 2;
    program.body[1].branches.tail = [{ id: 'next', op: 'hole', inputs: { report: 'scan' },
      returns: 'bool', groups: ['review'], checks: [], maxSteps: 4, maxFills: 2 }];
  }
  const bindings = { roles: scenario === 'questions' ? ['fixture-reader', 'fixture-question'] : ['fixture-reader'], inputs: {}, modules: {}, groups,
    questions: waits ? { proceed: { prompt: scenario.startsWith('owner') ? 'Did scan return true?' : 'Proceed to review?', answer: 'bool' } } : {},
    artifacts: { audit: 'review.txt' }, checks: { suite: {
      entry: 'suite.mjs', args: ['fixture'], cwd: '.', timeout: 10, artifacts: ['audit'],
    } } };
  if (scenario === 'owner') bindings.questions.preference = { prompt: '[user] Which report style?', answer: 'bool' };
  if (scenario === 'loop-fill' || scenario === 'race-fill') {
    program.limits.fills = 4;
    const hole = (id, group, inputs) => ({ id, op: 'hole', inputs, returns: 'bool', groups: [group], checks: [], maxSteps: 2, maxFills: 2 });
    const ask = program.body[1].branches.left[0];
    if (scenario === 'loop-fill') {
      groups.inspect.inputs = { flag: 'bool' };
      program.body[1] = { id: 'loop', op: 'repeat', max: 2, until: 'permission', body: [ask, hole('slot', 'inspect', { flag: 'permission' })] };
    } else program.body = [stage('scan'), { id: 'fork', op: 'parallel', branches: {
      left: [hole('leftslot', 'inspect', { flag: 'scan' })], right: [hole('rightslot', 'review', { flag: 'scan' })], approval: [ask],
    } }];
  }
  if (scenario === 'w5') {
    program.limits.fills = 3;
    program.body = ['first', 'second', 'third', 'scan', 'inspect'].map(stage);
    delete groups.review;
    bindings.artifacts = Object.fromEntries(program.body.map(({ id }) => [id, `${id}.txt`]));
    bindings.checks.suite.artifacts = Object.keys(bindings.artifacts);
  }
  if (scenario === 'fault-revision' || scenario === 'bad-root' || scenario === 'w5') {
    bindings.artifacts.scan = 'scan.txt';
    bindings.groups.inspect.tasks.job.output = 'string';
  }
  writeFileSync(path.join(work, 'brief.md'), 'Scan, inspect and review the synthetic fixture. Verify all three markers.');
  writeFileSync(path.join(work, 'suite.mjs'), `import { readFileSync, appendFileSync } from 'node:fs';
if (process.argv[2] !== 'fixture') throw Error('wrong fixed argument');
for (const id of ${JSON.stringify(scenario === 'w5' ? program.body.map(s => s.id) : ['scan','inspect','review'])}) if (readFileSync(id+'.txt','utf8') !== id) throw Error(id);
appendFileSync('audit.txt', 'verified\\n');\n`);
  return { source: { kind: 'file', path: 'brief.md' }, objectId: 'mixed', targetId: 'markers', objective: 'Verify synthetic markers',
    program: JSON.stringify(program), bindings: JSON.stringify(bindings) };
}

async function run(scenario) {
  const root = mkdtempSync(path.join(here, '.dynamic-rpc-'));
  const work = path.join(root, 'work');
  const coverage = path.join(root, 'coverage');
  const audit = path.join(work, 'audit.txt');
  const requests = [], writes = [], confirmations = [], frames = [], errors = [], usage = [];
  const pipeline = scenario === 'channels' ? channelScript() : undefined;
  const w5 = scenario === 'w5';
  const fault = w5 || scenario === 'fault' || scenario === 'fault-revision' || scenario === 'bad-root';
  const race = scenario === 'seat-drift';
  const retry = scenario === 'retry-restart' ? Promise.withResolvers() : undefined;
  const restart = !!retry || race || ['restart', 'paused-restart', 'same-process', 'roots'].includes(scenario);
  let posts = 0;
  const cancelled = ['cancel', 'questions'].includes(scenario);
  const evidence = {};
  let creator = scenario === 'rebind';
  let input, asked = false;
  const owner = scenario.startsWith('owner'), supervised = scenario === 'owner-goal';
  const script = ownerScript(supervised, audit, scenario === 'owner-wake');
  const ownerTool = (...args) => script.call(proc, rpc, ...args);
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
      if (pipeline) return await pipeline.reply(res, model, messages, requests);
      assert.equal(model, creator ? 'designer' : scenario === 'delegate' && requests.length === 1 ? 'designer' : 'script');
      const names = tools.map(t => t.function.name);
      if (scenario === 'background-conflict' && JSON.stringify(messages).includes('START_BACKGROUND_FIXTURE')) {
        const done = messages.some(m => m.role === 'tool');
        requests.push(done ? 'background-result' : 'background-start');
        const delta = done ? { role: 'assistant', content: 'Background fixture started.' } : { role: 'assistant', tool_calls: [{ index: 0, id: 'background', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'npm run build', run_in_background: true }) } }] };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [part, finish_reason] of [[delta, null], [{}, done ? 'stop' : 'tool_calls']]) res.write(`data: ${JSON.stringify({ id: 'background', model, object: 'chat.completion.chunk', created: 1, choices: [{ index: 0, delta: part, finish_reason }] })}\n\n`);
        return res.end('data: [DONE]\n\n');
      }
      if ((owner || w5) && names.includes('dynamic_respond') && !JSON.stringify(messages.at(-1)).includes('DYNAMIC_SESSION_SEED'))
        return script.reply(res, model, messages, names);
      if (scenario === 'delegate' && requests.length < 3) {
        const turn = requests.length;
        requests.push(model);
        const delta = { role: 'assistant' };
        if (!turn) {
          assert(names.includes('Agent'));
          delta.tool_calls = [{ index: 0, id: 'design', type: 'function', function: { name: 'Agent',
            arguments: JSON.stringify({ subagent_type: 'pattern-maker', description: 'Design marker workflow',
              prompt: 'DRAFT_MARKERS: return the program JSON only.', run_in_background: false }) } }];
        } else if (turn === 1) {
          assert.match(JSON.stringify(messages), /DRAFT_MARKERS/);
          assert(!names.some(n => n === 'Agent' || n.startsWith('dynamic_') || n.startsWith('workflow_')));
          delta.content = input.program;
        } else {
          assert.equal(messages.at(-1).role, 'tool');
          delta.content = 'Design received.';
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [part, finish_reason] of [[delta, null], [{}, turn ? 'stop' : 'tool_calls']]) {
          res.write(`data: ${JSON.stringify({ id: `design-${turn}`, model, object: 'chat.completion.chunk',
            created: 1, choices: [{ index: 0, delta: part, finish_reason }] })}

`);
        }
        return res.end('data: [DONE]\n\n');
      }
      const jobs = new Set([...JSON.stringify(messages).matchAll(/DYNAMIC_JOB_(scan|inspect|review|first|second|third)/g)].map(m => m[1]));
      // Pi may defer writing a session until its first assistant turn.
      const seed = (restart || w5 || scenario === 'race-fill' || scenario === 'rebind') && requests.length < (scenario === 'rebind' ? 2 : 1) && jobs.size === 0 &&
        messages.at(-1)?.role === 'user' && JSON.stringify(messages.at(-1)).includes('DYNAMIC_SESSION_SEED');
      if (scenario === 'capacity') {
        const rows = attempts();
        assert.equal(rows.filter(r => !r.accepted).length, 1);
        assert.equal(rows.filter(r => r.accepted).length, Math.floor(requests.length / 2));
      }
      if (!seed) assert.equal(jobs.size, 1, 'unexpected main model request or ambiguous worker');
      const [job] = jobs;
      if (!seed) assert(!names.includes('Agent') && !names.some(name => name.startsWith('dynamic_')));
      const id = `local-${requests.push(seed ? 'seed' : job)}`;
      if (race && !seed) {
        // Hold the last seat until the first Pi exits.
        assert.equal(job, 'scan');
        assert.equal(requests.length, 2);
        return;
      }
      const question = scenario === 'questions' && job === 'inspect' && !writes.includes(job);
      const rejectScan = retry && job === 'scan' && requests.filter(r => r === job).length === 1;
      if (rejectScan) await retry.promise;
      const malformed = rejectScan || (fault && job === 'inspect' && requests.filter(r => r === job).length === 1);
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
        if (question) assert.match(JSON.stringify(messages.at(-1)), /INSPECT_ONLY/);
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
  function launch(env, session, cwd = work) {
    proc = spawnPiRpc({ pi: defaultPi, cwd, env, label: `dynamic-${scenario}`, args: [
      '--mode', 'rpc', ...(session ? ['--session', session] : ['--session-id', `dynamic-${scenario}${creator ? '-creator' : ''}${cwd === work ? '' : '-portable'}`]),
      '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates',
      '--no-themes', '--no-context-files', '--tools', scenario === 'delegate' ? 'read,bash,Agent' :
        // Pi filters registration, not just activation. Keep the inactive answer port available.
        scenario === 'questions' ? 'read,bash,answer_worker_question' : owner || w5 ? 'read,bash,dynamic_prepare,dynamic_status,dynamic_respond,goal_complete' : 'read,bash', '--provider', 'offline-script',
      '--model', creator ? 'designer' : 'script', '--extension', extension,
    ], onEvent(event) {
      if (event.type === 'message_end') usage.push(event.message);
      if (event.type !== 'extension_ui_request') return;
      if (event.method === 'setWidget' && event.widgetKey === 'pi-forge-workflows') frames.push(event.widgetLines ?? []);
      if (event.method !== 'confirm') return;
      const confirmed = scenario === 'background-conflict' && /background/i.test(event.title) || !!expected?.test(event.title);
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
    if (scenario === 'background-conflict') {
      writeFileSync(path.join(work, 'package.json'), JSON.stringify({ scripts: { build: 'node hold.cjs' } }));
      writeFileSync(path.join(work, 'hold.cjs'), `const fs=require('node:fs'); fs.writeFileSync('holding','yes'); const t=setInterval(()=>{if(fs.existsSync('release')) clearInterval(t)},50);`);
    }
    input = fixture(scenario, work);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const { env, agent, networkLog } = createIsolatedEnv(root, { port, extra: scenario === 'background-conflict' ? { NO_UPDATE_NOTIFIER: '1', NPM_CONFIG_UPDATE_NOTIFIER: 'false', NPM_CONFIG_OFFLINE: 'true' } : {} });
    if (w5 || scenario === 'owner') env.PI_FORGE_AUTO_WAKE_ENABLED = '0';
    mkdirSync(path.join(agent, 'agents'));
    pipeline?.register(agent);
    if (race || scenario === 'capacity') writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ maxConcurrent: 1 }));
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
    if (scenario === 'delegate') writeFileSync(path.join(agent, 'agents', 'pattern-maker.md'), [
      '---', 'name: pattern-maker', 'description: Design marker workflows', 'tools: read',
      'model: offline-script/designer', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
      'Return program JSON only.', '',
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
    launch(creator ? { ...env, PI_FORGE_DATA_DIR: path.join(root, 'creator-forge') } : env);
    if (pipeline || restart || creator || w5 || scenario === 'race-fill') {
      await rpc('prompt', { message: 'DYNAMIC_SESSION_SEED' });
      await proc.waitRecordFrom(0, e => e.type === 'agent_end', 'persist local session');
      assert.deepEqual(requests, ['seed']);
    }
    if (pipeline || scenario === 'local-steps') {
      if (pipeline) await pipeline.run({ root, work, command, wait, reopen: async () => {
        const { sessionFile, sessionId } = await rpc('get_state');
        assert.equal(await proc.stop(), 0);
        launch(env, sessionFile);
        assert.equal((await rpc('get_state')).sessionId, sessionId);
      } });
      else await localStepsRpc({ root, work, env, command, requests });
      assert.equal(await proc.stop(), 0);
      if (errors.length) throw errors[0];
      assertLoopbackOnly(networkLog, port);
      assertZeroRealTokens(usage);
      if (pipeline) checkExecutedSdk(coverage);
      else {
        const matches = checkExecutedSdk(coverage, 1);
        assert.equal(matches.reduce((sum, match) => sum + match.calls, 0), 1);
      }
      return;
    }
    if (scenario === 'revision') {
      const saved = JSON.parse(await command(`/dynamic template save markers ${JSON.stringify(asTypedDraft(input))}`));
      assert.equal(saved.dispatched, false);
      const original = saved.result;
      const program = JSON.parse(input.program);
      program.body = [program.body[1], program.body[0], program.body[2]];
      const draft = { ...input, program: JSON.stringify(program) };
      const derived = JSON.parse(await command(`/dynamic template derive ${original.revision} ${JSON.stringify(asTypedDraft(draft))}`));
      assert.equal(derived.dispatched, false);
      const { candidate, changed } = derived.result;
      assert.deepEqual(changed, ['body']);
      assert.equal(candidate.parent, original.revision);
      assert.notEqual(candidate.revision, original.revision);
      assert.deepEqual(JSON.parse(await command(`/dynamic template view ${original.revision}`)), original);
      assert.equal(original.sourceDraft.format, 'typescript');
      assert.equal(candidate.sourceDraft.format, 'typescript');
      assert.deepEqual(attempts(), []);
      assert.deepEqual(requests, []);
      evidence.revisions = [original.revision, candidate.revision];
      const personal = JSON.parse(await command(`/workflow files personal ${original.revision}`));
      assert.equal(personal.scope, 'personal');
      const templates = JSON.parse(await command('/workflow files templates'));
      for (const scope of ['project','personal']) {
        assert(templates.some(t => t.scope === scope && t.revision === original.revision));
        const imported = JSON.parse(await command(`/workflow files use ${scope} ${original.revision}`));
        assert.equal(imported.dispatched, false);
        assert.equal(imported.revision, original.revision);
      }
      delete input.program;
      input.revision = candidate.revision;
      const other = path.join(root, 'other-project');
      mkdirSync(other);
      const ownerProc = proc;
      const before = confirmations.length;
      launch(env, undefined, other);
      try {
        const available = JSON.parse(await command('/workflow files templates'));
        assert(available.some(t => t.scope === 'personal' && t.revision === original.revision));
        assert(!available.some(t => t.scope === 'project' && t.revision === original.revision));
        const imported = JSON.parse(await command(`/workflow files use personal ${original.revision}`));
        assert.equal(imported.revision, original.revision);
        assert(imported.missing.includes('bindings'));
        assert.equal(imported.dispatched, false);
        assert.equal(confirmations.length, before);
        assert.deepEqual(attempts(), []);
        assert.deepEqual(requests, []);
        const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
        try {
          assert.deepEqual(db.prepare('SELECT 1 FROM workflow_admissions UNION ALL SELECT 1 FROM dynamic_roots').all(), []);
        } finally { db.close(); }
        evidence.portable = imported;
      } finally {
        const portableProc = proc;
        proc = ownerProc;
        assert.equal(await portableProc.stop(), 0);
      }
    }
    if (scenario === 'delegate') {
      await rpc('prompt', { message: 'Delegate the marker workflow design to pattern-maker.' });
      await wait(() => proc.records.some(e => e.type === 'agent_end' || (e.type === 'tool_execution_end' && e.toolName === 'Agent')), 'designer result');
      const event = proc.records.find(e => e.type === 'tool_execution_end' && e.toolName === 'Agent');
      assert(event && !event.isError, 'Expected a successful foreground Agent delegation');
      await proc.waitRecordFrom(0, e => e.type === 'agent_end', 'designer handoff');
      assert.deepEqual(requests, ['script', 'designer', 'script']);
      const agentId = event.result.details.agentId;
      assert(agentId);
      const candidate = JSON.parse(await command(`/dynamic template candidate ${agentId}`));
      assert.equal(candidate.agentId, agentId);
      assert.equal(candidate.digest, createHash('sha256').update(input.program).digest('hex'));
      const [design] = attempts();
      assert.equal(design?.dispatch_id, agentId);
      assert.equal(design.root, null);
      assert.equal(design.accepted, 0);
      assert.equal(design.stopped, 1);
      evidence.design = design;
      evidence.candidate = candidate;
      delete input.program;
      input.candidate = candidate;
    }
    if (creator) {
      const source = JSON.parse(input.bindings);
      source.inputs = { label: { type: 'string', value: 'creator-only' }, flag: { type: 'bool', value: true } };
      const info = { purpose: 'marker verification', defaults: { flag: false } };
      const saved = JSON.parse(await command(`/dynamic template save markers ${JSON.stringify({ ...input, info, bindings: JSON.stringify(source) })}`));
      assert.equal(saved.dispatched, false);
      assert.equal(saved.programDigest, createHash('sha256').update(input.program).digest('hex'));
      assert.deepEqual(attempts(), []);
      const former = await rpc('get_state');
      assert.equal(await proc.stop(), 0);
      creator = false;
      launch(env);
      await rpc('prompt', { message: 'DYNAMIC_SESSION_SEED' });
      await proc.waitRecordFrom(0, e => e.type === 'agent_end', 'new owner');
      const current = await rpc('get_state');
      assert.notEqual(current.sessionId, former.sessionId);
      assert.deepEqual(requests, ['seed', 'seed']);
      assert.deepEqual(JSON.parse(await command('/dynamic list')), []);
      const entries = JSON.parse(await command('/dynamic template list marker'));
      assert.equal(entries.length, 1);
      assert.equal(entries[0].purpose, info.purpose);
      assert.equal(entries[0].revision, saved.result.revision);
      assert(!JSON.stringify(entries).includes('creator-only'));
      assert.match(await command(`/dynamic template view ${saved.result.revision}`), /unknown revision/);
      input.template = { name: 'markers' };
      input.values = { label: 'new-owner' };
      const { modules, artifacts, checks, questions } = JSON.parse(input.bindings);
      input.bindings = { modules, artifacts, checks, questions };
      assert.deepEqual(entries[0].required, ['label']);
      input.objective = 'Check new owner markers';
      evidence.named = entries[0];
      delete input.program;
      evidence.owners = [former, current].map(s => [s.sessionId, s.model.id]);
      assert.deepEqual(evidence.owners.map(o => o[1]), ['designer', 'script']);
    }
    if (scenario === 'background-conflict') {
      await rpc('prompt', { message: 'START_BACKGROUND_FIXTURE' });
      await wait(() => existsSync(path.join(work, 'holding')) && proc.records.some(e => e.type === 'agent_end'), 'background build holds workspace');
    }
    const seedCount = requests.length;
    const prepared = JSON.parse(await command(api.prepare(scenario === 'restart' ? asTypedDraft(input) : input)));
    assert.equal(prepared.status, 'prepared', JSON.stringify(prepared.missing));
    if (scenario === 'rebind') {
      assert.equal(prepared.template.revision, evidence.named.revision);
      const preview = JSON.parse(prepared.prepared.proposal.objective);
      assert.equal(preview.bindings.inputs.label.value, 'new-owner');
      assert.equal(preview.bindings.inputs.flag.value, false);
      assert.equal(preview.objective, input.objective);
      assert(!JSON.stringify(prepared).includes('creator-only'));
    }
    if (scenario === 'questions') await inspectorRpc(proc, root, prepared.prepared);
    const ref = prepared.prepared.ref;
    assert.match(ref, /^[a-f0-9-]{36}$/i);
    assert.match(await command(api.approve(ref), /Approve source only/i), /source approved only/i);
    assert.deepEqual(attempts(), evidence.design ? [evidence.design] : []);
    assert.equal(requests.length, seedCount);
    assert(!existsSync(audit));
    const started = JSON.parse(supervised ? await command(`/dynamic attach-goal ${ref} ${JSON.stringify({ description: 'Check markers', checks: [{ kind: 'contains', file: 'audit.txt', text: 'verified' }], maxTurns: 10 })}`, /Attach Goal/i) : await command(api.start(ref), /Start .*workflow/i));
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
    if (scenario === 'background-conflict') {
      await wait(() => frames.some(lines => /waiting for writer|资源/i.test(lines.join(' '))), 'dynamic waits for background conflict');
      assert.deepEqual(attempts(), []);
      assert.deepEqual(writes, []);
      writeFileSync(path.join(work, 'release'), 'release');
      await wait(() => attempts().filter(a => a.accepted).length >= 2 && /answer required|待答复/i.test(frames.at(-1)?.join(' ')), 'dynamic resumes after background release');
      evidence.conflictReleased = true;
      const [question] = (await status()).questions;
      await command(api.answer(runId, question.id), /Answer Dynamic question/);
    }
    if (scenario === 'owner') {
      await wait(() => pendingSites().length === 1 && attempts().filter(a => a.accepted).length === 2, 'independent inspect before technical answer');
      await script.exercise(ownerTool, runId, status);
      const [choice] = (await status()).pending;
      assert.equal(choice.userOnly, true);
      await command(api.answer(runId, choice.requestId), /Answer Dynamic question/);
      assert.equal(snapshot(runId).state.overlay.installed.length, 1);
      evidence.ownerCalls = script.count();
    }
    const fill = (id, group, local = 'result', args = {}) => `/dynamic fill ${runId} ${id} ${JSON.stringify({
      body: [{ id: local, op: 'stage', mode: group === 'inspect' ? 'swarm' : 'crew', group, args }], return: local,
    })}`;
    if (scenario === 'loop-fill') {
      for (const flag of [false, true]) {
        await wait(() => /answer required|待答复/i.test(frames.at(-1)?.join(' ')) && writes.length === (flag ? 2 : 1), 'next loop answer');
        const [q] = (await status()).questions;
        await command(`/dynamic answer ${runId} ${q.id} ${flag}`, /Answer Dynamic question/);
        if (!flag) {
          await wait(() => pendingSites().length === 1, 'first iteration fill');
          const id = pendingSites()[0].requestId;
          assert.doesNotMatch(await command(fill(id, 'inspect')), /"installed"/);
          assert.deepEqual(writes, ['scan']);
          assert.equal(JSON.parse(await command(fill(id, 'inspect', 'result', { flag: 'flag' }))).status, 'installed');
        }
      }
    }
    if (scenario === 'race-fill') {
      await wait(() => pendingSites().length === 2 && /answer required|待答复/i.test(frames.at(-1)?.join(' ')), 'two sites and ask');
      const before = snapshot(runId);
      const question = (await status()).questions[0];
      const site = name => pendingSites().find(p => p.staticSiteId === name).requestId;
      const id = site('leftslot');
      const offset = proc.records.length;
      await Promise.all(['alpha','beta'].map(local => rpc('prompt', { message: fill(id, 'inspect', local) })));
      const notes = () => proc.records.slice(offset).filter(e => e.type === 'extension_ui_request' && e.method === 'notify');
      await wait(() => notes().length >= 2 && attempts().filter(a => a.accepted).length === 2, 'competing fill receipts');
      assert.equal(notes().filter(n => /"installed"/.test(n.message)).length, 1);
      const installed = snapshot(runId).state.overlay.installed;
      assert.equal(installed.length, 1);
      await reopen();
      assert.deepEqual((await status()).questions, [question]);
      assert.deepEqual(snapshot(runId).state.overlay.installed, installed);
      assert.doesNotMatch(await command(fill(id, 'inspect', 'late')), /"installed"/);
      assert.equal(JSON.parse(await command(fill(site('rightslot'), 'review'))).status, 'installed');
      await command(api.answer(runId, question.id), /Answer Dynamic question/);
      assert.deepEqual(snapshot(runId).definition, before.definition);
      evidence.sites = snapshot(runId).state.overlay.installed.map(i => i.request.staticSiteId);
      assert.deepEqual(evidence.sites, ['leftslot', 'rightslot']);
    }
    if (race) {
      await wait(() => requests.length === 2, 'A holds last seat');
      const program = JSON.parse(input.program);
      // Distinct first write paths isolate seat contention.
      program.body = [program.body[1].branches.right[0], program.body[0], program.body[2]];
      const bindings = JSON.parse(input.bindings);
      bindings.questions = {};
      const b = JSON.parse(await command(api.prepare({ ...input, objectId: 'second', targetId: 'secondmarkers',
        bindings: JSON.stringify(bindings), program: JSON.stringify(program) })));
      const key = b.prepared.ref;
      await command(api.approve(key), /Approve source only/i);
      const second = JSON.parse(await command(api.start(key), /Start .*workflow/i));
      assert.equal(second.status, 'started');
      assert.notEqual(second.runId, runId);
      const other = async () => JSON.parse(await command(api.status(second.runId)));
      assert.equal((await other()).dynamic.waiting, 'capacity');
      assert.deepEqual(attempts().map(a => [a.root, a.stopped]), [[runId, 0]]);
      const { sessionFile, sessionId } = await rpc('get_state');
      assert(path.resolve(sessionFile).startsWith(path.resolve(env.PI_CODING_AGENT_SESSION_DIR) + path.sep));
      assert.equal(await proc.stop(), 0);
      const role = path.join(agent, 'agents', 'fixture-reader.md');
      writeFileSync(role, readFileSync(role, 'utf8').replace('offline-script/script', 'offline-script/designer'));
      launch(env, sessionFile);
      assert.equal((await rpc('get_state')).sessionId, sessionId);
      const restored = await other();
      assert.equal(restored.status, 'blocked');
      assert.equal(restored.reason, 'role drift');
      assert.equal(await proc.stop(), 0);
      if (errors.length) throw errors[0];
      assert.deepEqual(requests, ['seed', 'scan']);
      assert.equal(posts, 2);
      assert.equal(attempts().length, 1);
      assert.deepEqual(writes, []);
      assertLoopbackOnly(networkLog, port);
      assertZeroRealTokens(usage);
      checkExecutedSdk(coverage);
      console.log(JSON.stringify({ scenario, versions, runId, other: second.runId, posts, reason: restored.reason }));
      return;
    }
    if (scenario === 'questions') {
      await wait(() => asked && /answer required|待答复/i.test(frames.at(-1)?.join(' ')), 'Worker and ask pending');
      let worker;
      for (let n = 0; !worker && n < 20; n++) {
        if (errors.length) throw errors[0];
        [worker] = JSON.parse(await command('/workflow questions'));
        if (!worker) await new Promise(resolve => setTimeout(resolve, 100));
      }
      assert.equal(worker?.question, 'Which marker?');
      const current = await status();
      assert.equal(current.workerQuestions[0].questionId, worker.questionId);
      assert.deepEqual(current.pending.map(p => p.kind), ['ask', 'hole']);
      const pending = current.questions;
      assert.equal(pending.length, 1);
      assert.notEqual(worker.questionId, pending[0].id);
      const reply = await command(`/workflow answer ${worker.questionId} INSPECT_ONLY`, /Answer Worker question/);
      assert.equal(JSON.parse(reply).accepted, true);
      await wait(() => attempts().filter(a => a.accepted).length === 2, 'original Worker resumes');
      assert.deepEqual((await status()).questions, pending);
      assert.deepEqual(JSON.parse(await command('/workflow questions')), []);
      await command(api.answer(runId, pending[0].id), /Answer Dynamic question/);
      await wait(() => /fill required|待补写/i.test(frames.at(-1)?.join(' ')), 'hole still pending');
      assert.deepEqual((await status()).questions, []);
      evidence.questions = [worker.questionId, pending[0].id];
      assert.match(await command(api.cancel(runId), /Workflow cancel/), /applied/i);
      assert.deepEqual(JSON.parse(await command('/workflow questions')), []);
      assert.match(await command(`/workflow answer ${worker.questionId} INSPECT_ONLY`), /exact pending question ID/i);
    }
    if (retry) {
      await wait(() => requests.includes('scan'), 'scan in flight');
      assert.match(await command('/workflow pause-dispatch mixed', /Workflow pause-dispatch/), /applied/i);
      retry.resolve();
      await wait(() => snapshot(runId).state.attempts[0]?.rejectedForRetry, 'stopped retry before restart');
      const before = attempts();
      assert.deepEqual(before.map(a => [a.stopped, a.accepted]), [[1, 0]]);
      await reopen();
      assert.deepEqual(attempts(), before);
      assert.match(await command('/workflow resume-dispatch mixed', /Workflow resume-dispatch/), /applied/i);
      await wait(() => attempts().filter(a => a.accepted).length === 2 && /answer required|待答复/i.test(frames.at(-1)?.join(' ')), 'retry and sibling accepted');
      const [question] = (await status()).questions;
      await command(api.answer(runId, question.id), /Answer Dynamic question/);
    } else if (restart || scenario === 'cancel' || scenario === 'updates' || scenario === 'idle-history') {
      await wait(() => attempts().filter(a => a.accepted).length >= 2 && /answer required|待答复/i.test(frames.at(-1)?.join(' ')), 'independent sibling accepted');
      const before = attempts();
      assert.deepEqual(writes, ['scan', 'inspect']);
      assert(!existsSync(audit));
      const pending = await status();
      assert.equal(pending.questions.length, 1);
      if (scenario === 'idle-history') {
        const baseline = posts;
        await new Promise(resolve => setTimeout(resolve, 3000));
        assert.deepEqual((await status()).questions, pending.questions);
        assert.equal(posts, baseline);
        evidence.idlePosts = posts - baseline;
        await command(api.answer(runId, pending.questions[0].id), /Answer Dynamic question/);
      } else if (scenario === 'updates') {
        evidence.widgetOffset = proc.records.length;
        assert.match(await command(api.answer(runId, pending.questions[0].id), /Answer Dynamic question/), /answered/i);
      } else if (restart) {
        if (scenario === 'roots') {
          const program = JSON.parse(input.program);
          program.body = [program.body[1].branches.left[0], program.body[0], program.body[1].branches.right[0], program.body[2]];
          const second = JSON.parse(await command(api.prepare({ ...input, objectId: 'other', targetId: 'othermarkers', program: JSON.stringify(program) })));
          const key = second.prepared.ref;
          await command(api.approve(key), /Approve source only/i);
          const other = JSON.parse(await command(api.start(key), /Start .*workflow/i));
          assert.equal(other.status, 'started');
          assert.notEqual(other.runId, runId);
          evidence.other = other.runId;
          const b = JSON.parse(await command(api.status(other.runId)));
          assert.equal(b.questions.length, 1);
          evidence.otherQuestion = b.questions[0].id;
          assert.deepEqual(attempts(), before);
          const beforeQuery = [snapshot(runId), snapshot(other.runId)];
          const aView = await status();
          const bView = JSON.parse(await command(api.status(other.runId)));
          assert.equal(aView.questions[0].id, pending.questions[0].id);
          assert.equal(bView.questions[0].id, evidence.otherQuestion);
          assert.deepEqual([snapshot(runId), snapshot(other.runId)], beforeQuery);
          evidence.readOnlyTwoRoots = true;
        }
        if (scenario === 'paused-restart' || scenario === 'same-process') {
          assert.match(await command('/workflow pause-dispatch mixed', /Workflow pause-dispatch/), /applied/i);
          assert.deepEqual(attempts(), before);
        }
        const { sessionFile, sessionId } = await rpc('get_state');
        assert(sessionFile && path.resolve(sessionFile).startsWith(path.resolve(env.PI_CODING_AGENT_SESSION_DIR) + path.sep));
        if (scenario === 'same-process') {
          await rpc('new_session');
          assert.notEqual((await rpc('get_state')).sessionId, sessionId);
          await rpc('switch_session', { sessionPath: sessionFile });
          evidence.sameProcessSwitch = true;
        } else {
          assert.equal(await proc.stop(), 0);
          assert(existsSync(sessionFile));
          launch(env, sessionFile);
        }
        assert.equal((await rpc('get_state')).sessionId, sessionId);
        if (scenario === 'roots') {
          const roots = JSON.parse(await command('/dynamic list'));
          assert.deepEqual(roots.map(r => r.runId).sort(), [runId, evidence.other].sort());
          const b = roots.find(r => r.runId === evidence.other);
          assert.equal(b.questions[0].id, evidence.otherQuestion);
          assert.match(await command(api.cancel(b.runId), /Workflow cancel/), /applied/i);
          assert.match(JSON.parse(await command(api.status(b.runId))).status, /^cancell?ed$/i);
        }
        if (scenario === 'paused-restart' || scenario === 'same-process') {
          assert.deepEqual(attempts(), before);
          const resume = await command('/workflow resume-dispatch mixed', /Workflow resume-dispatch/);
          assert.match(resume, /applied/i);
          assert.doesNotMatch(resume, /reconciliation pending/i);
          assert.deepEqual(attempts(), before);
        }
        const restored = await status();
        assert.deepEqual(attempts(), before);
        assert.equal(restored.questions.length, 1);
        assert.equal(restored.status, "waiting", restored.reason);
        const request = restored.questions[0].id;
        assert(request);
        assert.match(await command(api.answer(runId, request), /Answer Dynamic question/), /answered|accepted|running/i);
      } else {
        assert.match(await command(api.cancel(runId), /Workflow cancel/), /applied/i);
        assert.match((await status()).status, /^cancell?ed$/i);
        assert.deepEqual(attempts(), before);
      }
    }
    if (fault) {
      await until(() => {
        if (errors.length) throw errors[0];
        return snapshot(runId).state.error;
      }, 'malformed receipt blocked', { timeout: 60000, interval: 50 });
      assert.equal((await status()).status, 'blocked');
      const failed = snapshot(runId);
      if (scenario === 'fault-revision') {
        const configured = JSON.parse(await command('/workflow report set mixed {"path":"delivery.md","required":true}'));
        assert.equal(configured.status, 'configured');
        assert.equal(configured.chain, runId);
        writeFileSync(path.join(work, 'delivery.md'), '<!-- pi-forge-delivery:begin -->\n');
        const failedHandoff = JSON.parse(await command('/plan handoff mixed next-session'));
        assert.equal(failedHandoff.status, 'not-transferred');
        assert.equal(failedHandoff.report.status, 'failed');
        assert.equal(failedHandoff.report.required, true);
        assert.equal(failedHandoff.report.delivered, false);
        writeFileSync(path.join(work, 'delivery.md'), 'Human notes\n');
        const handoff = JSON.parse(await command('/plan handoff mixed next-session'));
        assert.equal(handoff.status, 'not-transferred');
        assert.equal(handoff.report.status, 'written');
        await inspectReport(work, command, runId, runId, 'delivery.md');
      }
      assert.deepEqual(failed.state.control.flights, []);
      assert.deepEqual(failed.state.pending, {});
      assert(Object.values(failed.state.children).some(child => child.tasks.some(t => t.state === 'failed')));
      const prior = w5 ? ['first', 'second', 'third', 'scan'] : ['scan'];
      assert.deepEqual(attempts().map(a => [a.root, a.stopped, a.accepted]), [...prior.map(() => [runId, 1, 1]), [runId, 1, 0]]);
      assert.deepEqual(writes, prior);
      assert(!existsSync(audit));
      evidence.failure = failed.state.error;
      if (w5) await reopen();
      if (scenario === 'bad-root') {
        const otherProgram = JSON.parse(input.program);
        otherProgram.body.unshift({ id: 'permission', op: 'ask', ref: 'proceed' });
        const otherBindings = JSON.parse(input.bindings);
        otherBindings.questions = { proceed: { prompt: 'Wait here?', answer: 'bool' } };
        const other = JSON.parse(await command(api.prepare({ ...input, objectId: 'bad', targetId: 'badtarget', program: JSON.stringify(otherProgram), bindings: JSON.stringify(otherBindings) })));
        await command(api.approve(other.prepared.ref), /Approve source only/i);
        const startedOther = JSON.parse(await command(api.start(other.prepared.ref), /Start .*workflow/i));
        assert.equal(startedOther.status, 'started');
        const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'));
        try { db.prepare('UPDATE dynamic_roots SET checkpoint=? WHERE root=?').run('invalid', startedOther.runId); }
        finally { db.close(); }
        evidence.badRoot = startedOther.runId;
      }
      if (w5 || scenario === 'fault-revision' || scenario === 'bad-root') {
        const bindings = JSON.parse(input.bindings);
        bindings.groups.inspect.tasks.job.output = 'bool';
        const replacement = { program: input.program, bindings: JSON.stringify(bindings) };
        const draft = w5 ? replacement : asTypedDraft(replacement);
        const revise = `/dynamic revise ${runId} ${JSON.stringify(draft)}`;
        if (!w5) {
          const changed = structuredClone(bindings);
          changed.checks.suite.timeout++;
          changed.inputs.extra = { type: 'string', value: 'review' };
          const candidate = { program: input.program, bindings: JSON.stringify(changed) };
          const review = JSON.parse(await command(`/dynamic revise ${runId} ${JSON.stringify(candidate)}`));
          assert.equal(review.status, 'review');
          assert.deepEqual(review.diff.affected.inputs, ['extra']);
          assert.deepEqual(review.diff.affected.checks, ['suite']);
          assert.deepEqual(snapshot(runId).state.budget, failed.state.budget);
          assert.deepEqual(snapshot(runId).definition, failed.definition);
          evidence.reviewOnly = review.diff.affected;
        }
        const preview = w5 ? await ownerTool('dynamic_prepare', { predecessor: runId, draft: JSON.stringify(draft) }) : JSON.parse(await command(revise));
        assert.equal(preview.status, 'handoff');
        assert.deepEqual(Object.keys(preview.diff.reuse), prior.map(id => `body/${id}`));
        if (w5) {
          evidence.remaining = preview.diff.remaining;
          assert.deepEqual(evidence.remaining, { steps: 11, attempts: 7, fills: 3, milliseconds: 600000 - failed.state.budget.elapsedMs });
        }
        assert.equal(snapshot(runId).state.control.frozen, false);
        const apply = `/dynamic continue ${runId} ${preview.review} ${JSON.stringify(draft)}`;
        const params = { action: 'continue', runId, draft: JSON.stringify(draft), review: preview.review };
        if (w5) await ownerTool('dynamic_respond', { ...params, review: '0'.repeat(64) }, true);
        const successor = (w5 ? await ownerTool('dynamic_respond', params) : JSON.parse(await command(apply))).root;
        assert.equal(typeof successor, 'string');
        assert.notEqual(successor, runId);
        evidence.successor = successor;
        assert.equal(JSON.parse(await command(apply)).root, successor);
        assert.equal(snapshot(runId).state.control.frozen, true);
        const next = snapshot(successor);
        if (!w5) assert.equal(next.definition.sourceDraft.format, 'typescript');
        assert.equal(next.definition.succession.predecessor, runId);
        assert.deepEqual(next.state.budget.charged.slice(0, failed.state.budget.charged.length), failed.state.budget.charged);
        assert.equal(next.state.attempts[0].id, failed.state.attempts[0].id);
        if (w5) await until(() => {
          if (errors.length) throw errors[0];
          return frames.some(lines => /\breused 4\b/.test(lines.join(' ')));
        }, 'successor reuse widget', { timeout: 60000, interval: 50 });
        await until(() => {
          if (errors.length) throw errors[0];
          return existsSync(audit) && (scenario === 'bad-root' ? snapshot(successor).state.complete === true : frames.at(-1)?.length === 0);
        }, 'successor final gate', { timeout: 60000, interval: 50 });
        const successorStatus = JSON.parse(await command(api.status(successor)));
        assert.equal(successorStatus.status, 'completed');
        if (scenario === 'fault-revision') await inspectReport(work, command, runId, successor, 'delivery.md');
        assert.equal(readFileSync(audit, 'utf8'), 'verified\n');
        assert.deepEqual(snapshot(runId).definition, failed.definition);
        assert.deepEqual(writes, w5 ? [...prior, 'inspect'] : ['scan', 'inspect', 'review']);
        assert.deepEqual(attempts().slice(prior.length + 1).map(a => [a.root, a.accepted]), Array(w5 ? 2 : 3).fill([successor, 1]));
        if (w5) {
          const done = snapshot(successor).state;
          assert.equal(done.priorSteps, 5);
          assert.equal(done.budget.charged.length, 7);
          assert(done.budget.elapsedMs >= failed.state.budget.elapsedMs);
          evidence.reused = Object.values(done.engine.instances).filter(i => i.reused).length;
          assert.equal(evidence.reused, 4);
          assert.equal(successorStatus.dynamic?.reused, 4, JSON.stringify(successorStatus.dynamic));
          assert.equal(successorStatus.dynamic.reused, evidence.reused);
          evidence.reusedWidget = frames.filter(lines => /\breused 4\b/.test(lines.join(' '))).length;
          assert(evidence.reusedWidget >= 1, 'native Pi setWidget did not report reused 4');
          assert.deepEqual(requests.slice(seedCount), [...prior.flatMap(id => [id,id]), 'inspect','inspect','inspect']);
          const listed = JSON.parse(await command('/dynamic list'));
          assert.deepEqual(listed.map(r => r.runId).sort(), [runId, successor].sort());
          assert.equal(listed.find(r => r.runId === runId).successor, successor);
          const old = JSON.parse(await command('/dynamic history ' + runId));
          assert.equal(old.snapshot.root, runId);
          assert.equal(old.snapshot.state.control.frozen, true);
          assert.equal(old.events.at(-1).operation, `superseded:${successor}`);
        }
        assert.equal(snapshot(successor).state.checks.length, 1);
      }
    } else if (!cancelled) {
      await wait(() => existsSync(audit) && frames.at(-1)?.length === 0, 'real final gate and widget removal');
      assert.equal(readFileSync(audit, 'utf8'), 'verified\n');
      assert.match((await status()).status, /^(completed|succeeded)$/i);
      if (scenario === 'restart') {
        assert.equal(snapshot(runId).definition.sourceDraft.format, 'typescript');
        assert.equal((await status()).report.path, `.pi/forge/reports/${runId}.md`);
        await inspectReport(work, command, runId, runId);
      }
    }
    if (scenario === 'idle-history') {
      const { snapshot, events } = JSON.parse(await command('/dynamic history ' + runId));
      const proof = events.at(-1).change;
      assert.equal(events.at(-1).operation, 'complete');
      assert.equal(proof.root, runId);
      assert.equal(snapshot.state.complete, true);
      for (const key of ['source', 'version', 'revision']) {
        assert(proof[key]);
        assert.equal(proof[key], snapshot.definition[key]);
      }
      assert.deepEqual(proof.attempts, snapshot.state.attempts.map(({ id, instance, dispatch }) => ({ id, instance, dispatch })));
      assert.deepEqual(proof.attempts.map(a => a.dispatch), attempts().map(a => a.dispatch_id));
      assert.deepEqual(proof.checks.map(c => c.ref), ['suite']);
      assert.deepEqual(proof.artifacts.map(a => a.key), ['audit']);
      for (const item of [...proof.checks, ...proof.artifacts]) {
        const producer = snapshot.state.attempts.find(a => a.id === item.attempt);
        assert(producer.acceptance && producer.stop && producer.instance);
        assert.equal(producer.instance, item.instance);
        assert.equal(producer.receipt.id, item.receipt);
      }
      evidence.traced = proof.attempts.length;
    }
    if (scenario === 'owner-wake') {
      await wait(() => script.count() === 4, 'one ordinary technical follow-up');
      assert.equal(snapshot(runId).state.overlay.installed.length, 1);
      assert.equal((await status()).goal, null);
      assert.equal(proc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'dynamic_respond' && !e.isError).length, 2);
      evidence.ownerCalls = script.count();
    }
    if (supervised) {
      await wait(() => script.count() === 6 && proc.records.some(e => e.type === 'tool_execution_end' && e.toolName === 'goal_complete' && !e.isError), 'one pending and one terminal Goal wake');
      assert.equal(snapshot(runId).state.overlay.installed.length, 1);
      assert.equal(proc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'dynamic_respond' && !e.isError).length, 2);
      evidence.ownerCalls = script.count();
    }
    if (!fault) await wait(() => frames.at(-1)?.length === 0, 'workflow widget withdrawn');
    if (scenario === 'updates') {
      const widgets = proc.records.flatMap((e, i) => e.type === 'extension_ui_request' && e.method === 'setWidget' &&
        e.widgetKey === 'pi-forge-workflows' ? [{ i, lines: e.widgetLines }] : []);
      const answer = widgets.findLastIndex(w => w.i < evidence.widgetOffset && /answer required|待答复/i.test(w.lines?.join(' ')));
      assert(answer > 0);
      assert(widgets.slice(0, answer).some(w => w.lines?.length && !/answer required|待答复/i.test(w.lines.join(' '))));
      assert(widgets.at(-1).i >= evidence.widgetOffset);
      assert.equal(widgets.at(-1).lines, undefined);
      evidence.withdrawn = widgets.at(-1).i;
    }
    assert.equal(await proc.stop(), 0);
    if (errors.length) throw errors[0];
    if (scenario === 'mixed') {
      for (const dir of ['crews', 'swarms']) assert(!existsSync(path.join(work, '.pi/forge', dir)));
      const workers = snapshot(runId).state.attempts.filter(a => a.child && a.child !== a.id).map(a => a.child);
      assert.equal(new Set(workers).size, 3);
      evidence.distinctWorkers = workers.length;
    }
    const allRows = attempts();
    if (evidence.design) assert.deepEqual(allRows.filter(row => row.root === null), [evidence.design]);
    const rows = evidence.design ? allRows.filter(row => row.root !== null) : allRows;
    if (retry) assert.deepEqual(rows.map(row => [row.root, row.stopped, row.accepted]), [0, 1, 1, 1, 1].map(accepted => [runId, 1, accepted]));
    else if (!fault) assert(rows.every(row => row.root === runId && row.accepted === 1));
    assert.equal(new Set(rows.map(row => row.dispatch_id)).size, rows.length);
    if (scenario === 'loop-fill') {
      const { engine, overlay } = snapshot(runId).state;
      assert.equal(overlay.installed.length, 1);
      evidence.flags = Object.values(engine.instances).filter(i => i.intent?.step.id === 'result').map(i => i.intent.args.flag);
      assert.deepEqual(evidence.flags, [false, true]);
      assert.deepEqual(writes, ['scan', 'inspect', 'inspect', 'review']);
    } else if (!fault) assert.deepEqual(writes, cancelled ? ['scan', 'inspect'] : scenario === 'revision' ? ['inspect', 'scan', 'review'] : ['scan', 'inspect', 'review']);
    assert.equal(existsSync(audit), !cancelled && scenario !== 'fault');
    assert.equal(requests.length, seedCount + writes.length * 2 + Number(asked) + Number(fault || !!retry));
    assert.deepEqual(confirmations.map(c => c.confirmed), Array({ owner: 3, 'owner-goal': 2, 'owner-wake': 2, rebind: 2, w5: 2, 'loop-fill': 4, fault: 2, 'fault-revision': 2, 'bad-root': 4, 'background-conflict': 4, mixed: 2, capacity: 2, delegate: 2, revision: 2, roots: 6, questions: 5, 'paused-restart': 5, 'retry-restart': 5, 'same-process': 5 }[scenario] ?? 3).fill(true));
    for (const lines of frames) {
      assert(Array.isArray(lines));
      for (const line of lines) {
        assert.equal(typeof line, 'string');
        assert.doesNotMatch(line, /[\x00-\x1f\x7f-\x9f]/);
      }
    }
    assert(new Set(frames.filter(lines => lines.length).map(lines => lines.join(' '))).size >= 2);
    const local = assertLoopbackOnly(networkLog, port);
    assert(local.length > 0);
    assertZeroRealTokens(usage);
    checkExecutedSdk(coverage);
    console.log(JSON.stringify({ scenario, versions, runId, rows, writes, confirmations, requests,
      ...evidence, finalWrites: Number(existsSync(audit)), frames, localConnections: local.length }));
  } catch (error) { console.error(JSON.stringify({requests,writes,confirmations,frames,rows: attempts()})); throw error; } finally {
    if (proc && !proc.isClosed()) await proc.stop(3000);
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
