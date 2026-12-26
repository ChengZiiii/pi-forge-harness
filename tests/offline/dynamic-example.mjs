import { migrationFixture } from './dynamic-migration.mjs';
import { fourModules } from './dynamic-modules.mjs';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { defaultPi, spawnPiRpc, until } from './rpc-harness.mjs';
import { createIsolatedEnv, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { checkExecutedSdk, checkVersions } from './version-check.mjs';

const repo = path.resolve(import.meta.dirname, '../..');
const installation = path.resolve(process.env.PI_FORGE_SKILL_PACKAGE || repo);
const skill = path.join(installation, 'skills/dynamic-workflow/SKILL.md');
const program = readFileSync(path.join(repo, 'README.md'), 'utf8').split('### Dynamic workflow v1 (development)')[1].split('```json')[1].split('```')[0].trim();
const scenarios = ['baseline', 'migration', 'migration-revision', 'modules', 'discover-search', 'disabled-search', 'discover', 'disabled', 'success', 'supervised', 'inherit-model', 'inherit-provider', 'fill-source', 'blocked', 'rollback'];
const selected = process.argv.slice(2);
assert(selected.length === 1 && scenarios.includes(selected[0]), `Choose one: ${scenarios.join(', ')}`);
await run(selected[0]);

async function run(name) {
  const root = mkdtempSync(path.join(import.meta.dirname, '.dynamic-example-'));
  const live = path.join(root, 'live'), work = path.join(live, 'work');
  const baseline = name === 'baseline';
  const discovery = baseline || /^(discover|disabled)/.test(name);
  const baselineDescription = baseline && readFileSync(skill, 'utf8').match(/^description:\s*(.+)$/m)?.[1].trim();
  if (baseline) assert(baselineDescription, 'Expected the baseline package skill description');
  const enabled = baseline || name.startsWith('discover');
  const search = name.endsWith('-search');
  const page = path.join(path.dirname(skill), 'references/four-modules.md');
  const modules = name === 'modules' ? fourModules(work, page) : undefined;
  const migration = name.startsWith('migration') ? migrationFixture(path.join(path.dirname(skill), 'references/migration.md'), work, name === 'migration-revision') : undefined;
  const actions = [null, null, ...(baseline ? [null] : enabled ? ['read', null] : []), ...(search ? ['tool_search'] : []), 'dynamic_status', 'dynamic_status', null];
  const fillSource = name === 'fill-source';
  const inherited = name.startsWith('inherit-');
  const supervised = inherited || name === 'supervised';
  const rollback = name === 'rollback';
  const calls = [], errors = [], usage = [];
  let proc, expected, seq = 0;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      req.setEncoding('utf8');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { messages, tools, model } = JSON.parse(raw);
      assert.equal(model, 'script');
      const text = JSON.stringify(messages);
      if (fillSource) assert.equal(text.split('SESSION_FIXTURE').length - 1, calls.length ? 0 : 1);
      let action;
      const bodyCount = text.split('Reserve a continuation').length - 1;
      if (discovery) {
        assert(calls.length < actions.length, 'unexpected model round');
        action = actions[calls.length];
        if (search && calls.length <= actions.indexOf('tool_search')) assert(!tools.some(t => t.function.name === 'dynamic_status'));
        const previous = actions[calls.length - 1];
        assert.equal(bodyCount, Number(enabled && calls.length >= 2));
        assert.equal(text.split('Four modules: a bounded pipeline').length - 1, Number(enabled && !baseline && calls.length >= 3));
        if (action === 'dynamic_status' || action === 'tool_search') assert(tools.some(t => t.function.name === action));
        if (previous === 'dynamic_status' || previous === 'read' || previous === 'tool_search') assert.equal(messages.at(-1).role, 'tool');
        if (previous === 'dynamic_status') assert.deepEqual(JSON.parse(messages.at(-1).content), []);
        if (previous === 'tool_search') assert(JSON.stringify(messages.at(-1)).includes('dynamic_status'));
        assert(tools.some(t => t.function.name === 'read'));
        if (baseline) assert.equal(text.split(baselineDescription).length, 2);
        else if (!enabled) assert(!text.includes('Consult when drafting, filling'));
        else assert.equal(text.split('Consult when drafting, filling').length, 2);
      } else if (supervised && calls.length >= 2) {
        assert(calls.length < 4 && text.includes('Continue the authorized Goal survey'));
        assert(tools.some(t => t.function.name === 'goal_complete'));
        assert.equal(readFileSync(path.join(work, 'verified.txt'), 'utf8'), 'checked');
      } else if (!migration && !modules && calls.length) {
        assert(!rollback && calls.length === 1 && text.includes('SURVEY_FIXTURE'));
        assert.deepEqual(tools.map(t => t.function.name), ['read']);
      } else if (!calls.length) assert(text.includes('SESSION_FIXTURE'));
      const id = `local-${calls.push({ model, bodyCount, action, bytes: Buffer.byteLength(raw), declarations: Buffer.byteLength(JSON.stringify(tools)),
        messages: Buffer.byteLength(text), tools: tools.map(t => t.function.name) })}`;
      const content = !discovery && calls.length === 2 ? '"survey-ok"' : 'Acknowledged.';
      const complete = supervised && calls.length === 3;
      const reply = migration && calls.length > 1 ? { role: 'assistant', ...migration.reply(messages, tools.map(t => t.function.name), id) }
        : modules && calls.length > 1 ? { role: 'assistant', ...await modules.reply(messages, id) }
        : action ? { role: 'assistant', tool_calls: [{ index: 0, id: id + '-tool', type: 'function', function: {
          name: action, arguments: JSON.stringify(action === 'read' ? { path: page } : action === 'tool_search' ? { query: 'dynamic_status', limit: 64 } : {}),
        } }] } : complete ? { role: 'assistant', tool_calls: [{ index: 0, id: 'finish_survey', type: 'function',
        function: { name: 'goal_complete', arguments: JSON.stringify({ object: 'survey' }) } }] } : { role: 'assistant', content };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const finish_reason of [null, reply.tool_calls ? 'tool_calls' : 'stop']) res.write(`data: ${JSON.stringify({ id, model, created: 1,
        object: 'chat.completion.chunk', choices: [{ index: 0, finish_reason, delta: finish_reason ? {} : reply }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    } catch (error) { errors.push(error); if (res.headersSent) res.destroy(error); else res.writeHead(400).end(); }
  });
  try {
    mkdirSync(work, { recursive: true });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address();
    const { agent, env, networkLog } = createIsolatedEnv(live, { port });
    const coverage = path.join(root, 'coverage');
    const versions = checkVersions(defaultPi, env, coverage);
    env.NODE_V8_COVERAGE = coverage;
    writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always', defaultProvider: 'offline-script', defaultModel: 'script' }));
    writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': {
      baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
      models: [{ id: 'script', name: 'script', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    if (search) writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ progressiveToolDisclosure: true }));
    if (inherited) {
      const file = path.join(agent, 'models.json');
      const config = JSON.parse(readFileSync(file, 'utf8'));
      const base = config.providers['offline-script'];
      base.models.push({ ...base.models[0], id: 'drift', name: 'drift' });
      config.providers['offline-other'] = { ...base, baseUrl: `http://127.0.0.1:${port}/other/v1` };
      writeFileSync(file, JSON.stringify(config));
    }
    mkdirSync(path.join(agent, 'agents'));
    const modelLine = inherited ? '' : 'model: offline-script/script\n';
    modules?.register(agent);
    migration?.register(agent);
    if (migration) env.PI_FORGE_AUTO_WAKE_ENABLED = '0';
    writeFileSync(path.join(agent, 'agents/fixture-reader.md'), `---\nname: fixture-reader\ndescription: Survey a fixture\ntools: read\n${modelLine}extensions: false\nskills: false\nprompt_mode: replace\n---\nReturn the requested JSON string.\n`);
    function launch(session, drift = false) {
      proc = spawnPiRpc({ pi: defaultPi, cwd: work, env, label: `example-${name}`, args: [
        '--mode', 'rpc', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-prompt-templates', '--no-themes', '--no-context-files',
        ...(discovery ? (search ? ['--extension', 'builtin:tool-search', '--tools', '+tool_search'] : []) : ['--tools', migration ? 'read,bash,dynamic_status,dynamic_prepare,dynamic_respond,answer_worker_question' : supervised ? 'read,bash,goal_complete' : 'read,bash']), '--provider', drift && name === 'inherit-provider' ? 'offline-other' : 'offline-script',
        '--model', drift && name === 'inherit-model' ? 'drift' : 'script',
        ...(enabled ? ['--skill', path.dirname(skill)] : ['--no-skills']),
        ...(session ? ['--session', session] : []),
        ...(session && rollback ? [] : ['--extension', path.join(installation, 'dist/index.js')]),
      ], onEvent(e) {
        if (e.type === 'message_end') usage.push(e.message);
        if (e.type === 'extension_ui_request' && e.method === 'confirm') {
          const confirmed = !!expected?.test(e.title);
          if (!confirmed) errors.push(Error('unexpected decision'));
          expected = undefined;
          proc.respond(e, { confirmed });
        }
      } });
    }
    async function rpc(type, fields = {}) {
      const id = `example-${++seq}`;
      proc.send({ id, type, ...fields });
      const result = await proc.waitResponse(id, { timeout: 30000 });
      assert(result.success, result.error);
      return result.data;
    }
    async function prompt(message, command = false, title, expectedTool) {
      const offset = proc.records.length;
      expected = title;
      await rpc('prompt', { message, ...(expectedTool && { streamingBehavior: 'followUp' }) });
      // A background notification can end a turn before our queued request runs.
      let after = offset;
      if (expectedTool) {
        const receipt = await proc.waitRecordFrom(offset, e => errors.length ||
          (e.type === 'tool_execution_end' && e.toolName === expectedTool), 'migration ' + expectedTool);
        if (errors.length) throw errors[0];
        after = proc.records.indexOf(receipt, offset) + 1;
      }
      const event = await proc.waitRecordFrom(after, e => command ? e.type === 'extension_ui_request' && e.method === 'notify' && !e.message.startsWith('Todo entry conflict:') : e.type === 'agent_end', 'example response');
      assert.equal(expected, undefined);
      if (errors.length) throw errors[0];
      return event.message;
    }
    // Exercise SDK session creation, not just additional prompts in one session.
    async function checkFreshSessions(command, expectedCount, count) {
      const seen = new Set([(await rpc('get_state')).sessionId]);
      for (let n = 0; n < count; n++) {
        const switched = await rpc('new_session');
        assert(!switched.cancelled);
        const { sessionId } = await rpc('get_state');
        assert(sessionId && !seen.has(sessionId));
        seen.add(sessionId);
        const commands = (await rpc('get_commands')).commands;
        assert.equal(commands.filter(c => c.name === command).length, expectedCount);
      }
    }
    launch();
    if (discovery) {
      const found = (await rpc('get_commands')).commands.filter(c => c.source === 'skill' && c.name === 'skill:dynamic-workflow');
      assert.equal(found.length, Number(enabled));
      if (found.length) assert.equal(path.resolve(found[0].sourceInfo.path).toLowerCase(), skill.toLowerCase());
      const assertNoForge = () => {
        if (name === 'discover') assert.equal(existsSync(path.join(work, '.pi', 'forge')), false);
      };
      await prompt('Hello');
      assertNoForge();
      await prompt('Explain the status of a workflow without drafting one.');
      assertNoForge();
      if (found.length) await prompt('/skill:dynamic-workflow Draft a survey.');
      await prompt('Inspect workflow status twice, without drafting or starting anything.');
      assertNoForge();
      await checkFreshSessions('skill:dynamic-workflow', found.length, 2);
      assert.equal(calls.length, actions.length);
    } else {
      await prompt('SESSION_FIXTURE');
      const { sessionId, sessionFile } = await rpc('get_state');
      assert(sessionFile.startsWith(env.PI_CODING_AGENT_SESSION_DIR + path.sep));
      writeFileSync(path.join(work, 'brief.md'), 'Survey the synthetic report and verify it.');
      writeFileSync(path.join(work, 'report.txt'), 'survey-ok');
      writeFileSync(path.join(work, 'suite.mjs'), `import fs from 'node:fs';
if(fs.readFileSync('report.txt','utf8')!=='survey-ok') throw Error('report');
fs.writeFileSync('verified.txt','checked',{flag:'wx'}); process.exitCode=${name === 'blocked' ? 1 : 0};`);
      const bindings = { roles: ['fixture-reader'], inputs: {}, modules: {}, questions: {},
        groups: { surveyGroup: { mode: 'solo', inputs: {}, result: 'job', tasks: { job: { role: 'fixture-reader',
          description: 'SURVEY_FIXTURE Return JSON string "survey-ok"', dependencies: [], acceptance: ['receipt'], resources: ['report.txt'], output: 'string', attempts: 1 } } } },
        artifacts: { report: 'report.txt' }, checks: { suite: { entry: 'suite.mjs', args: [], cwd: '.', timeout: 10, artifacts: ['report'] } } };
      const input = { objectId: 'survey', targetId: 'report', objective: 'Verify survey', source: { kind: 'file', path: 'brief.md' }, program, bindings: JSON.stringify(bindings) };
      if (fillSource) {
        const pending = JSON.parse(program);
        Object.assign(pending.limits, { steps: 4, attempts: 4, fills: 1 });
        pending.body = [{ op: 'hole', id: 'next', inputs: {}, returns: 'string', groups: ['surveyGroup'], checks: [], maxSteps: 2, maxFills: 1 }];
        input.program = JSON.stringify(pending);
      }
      if (rollback || inherited) {
        const pending = JSON.parse(program);
        pending.limits.steps++;
        pending.body.unshift({ id: 'hold', op: 'ask', ref: 'hold' });
        bindings.questions.hold = { prompt: 'Proceed?', answer: 'bool' };
        input.program = JSON.stringify(pending);
        input.bindings = JSON.stringify(bindings);
      }
      modules?.setup(input);
      migration?.setup(input);
      const prepared = migration ? await migration.prepare(proc, prompt, input) : JSON.parse(await prompt(`/dynamic prepare ${JSON.stringify(input)}`, true));
      assert.equal(prepared.status, 'prepared');
      const ref = prepared.prepared.ref;
      assert.match(await prompt(`/workflow approve-source ${ref}`, true, /Approve source only/i), /source approved only/i);
      assert.equal(calls.length, migration ? 3 : 1);
      const goal = { description: 'Check survey', checks: [{ kind: 'contains', file: 'verified.txt', text: 'checked' }], maxTurns: 5 };
      const start = JSON.parse(supervised ? await prompt(`/dynamic attach-goal ${ref} ${JSON.stringify(goal)}`, true, /Attach Goal/i)
        : await prompt(`/dynamic start ${ref}`, true, /Start .*workflow/i));
      assert.equal(start.status, 'started');
      const dbRows = (dir, rootId = start.runId) => {
        const db = new DatabaseSync(path.join(dir, 'forge/ledger.sqlite'), { readOnly: true });
        try { return { goal: supervised ? JSON.parse(db.prepare("SELECT state FROM workflows WHERE session_id=? AND object_id='survey'").get(sessionId).state).goal : undefined, attempts: db.prepare('SELECT accepted,stopped FROM attempts ORDER BY rowid').all(),
          checkpoint: db.prepare("SELECT checkpoint FROM dynamic_roots WHERE root=? AND json_extract(checkpoint, '$.snapshot.session')=?").get(rootId, sessionId).checkpoint }; }
        finally { db.close(); }
      };
      if (fillSource) {
        const status = async () => JSON.parse(await prompt(`/dynamic status ${start.runId}`, true));
        const [site] = (await status()).fills;
        const fragment = { body: JSON.parse(program).body, return: 'survey' };
        const fill = `/dynamic fill ${start.runId} ${site.id} ${JSON.stringify(fragment)}`;
        const source = path.join(work, 'brief.md');
        const original = readFileSync(source);
        writeFileSync(source, 'Scope changed');
        assert.match(await prompt(fill, true), /Source changed/i);
        assert.equal((await status()).fills[0].id, site.id);
        assert.deepEqual(dbRows(live).attempts, []);
        assert.equal(calls.length, 1);
        writeFileSync(source, original);
        // Ignore the command reply, recover from the overlay, then challenge it with a late duplicate.
        proc.send({ id: 'unobserved-fill', type: 'prompt', message: fill });
        const installed = () => JSON.parse(dbRows(live).checkpoint).snapshot.state.overlay.installed;
        await until(() => installed().length === 1, 'durable fill', { timeout: 10000 });
        const receipt = installed();
        await until(() => JSON.parse(dbRows(live).checkpoint).snapshot.state.complete, 'original terminal');
        assert.equal(await proc.stop(), 0);
        launch(sessionFile);
        assert.equal((await rpc('get_state')).sessionId, sessionId);
        assert.deepEqual((await status()).fills, []);
        assert.doesNotMatch(await prompt(fill, true), /"installed"/);
        assert.deepEqual(installed(), receipt);
      }
      if (inherited) {
        const status = async () => JSON.parse(await prompt(`/dynamic status ${start.runId}`, true));
        const [ask] = (await status()).questions;
        const original = dbRows(live).goal;
        assert.equal(await proc.stop(), 0);
        launch(sessionFile, true);
        assert.equal((await rpc('get_state')).sessionId, sessionId);
        const drifted = await status();
        assert.equal(drifted.reason, 'role drift');
        assert.deepEqual(dbRows(live).attempts, []);
        assert.equal(dbRows(live).goal.turnsUsed, 0);
        assert.equal(calls.length, 1);
        assert.equal(await proc.stop(), 0);
        launch(sessionFile);
        assert.equal((await rpc('get_state')).sessionId, sessionId);
        assert.deepEqual((await status()).questions, [ask]);
        assert.equal(dbRows(live).goal.id, original.id);
        if (dbRows(live).goal.supervisionPaused) await prompt(`/dynamic resume-supervision ${start.runId}`, true, /Resume/i);
        await prompt(`/dynamic answer ${start.runId} ${ask.id} true`, true, /Answer Dynamic question/);
      }
      if (migration) {
        await migration.exercise({ proc, prompt, runId: start.runId, rows: id => dbRows(live, id), errors });
      } else if (rollback) {
        assert.equal(JSON.parse(await prompt(`/dynamic status ${start.runId}`, true)).status, 'waiting');
        assert.match(await prompt(`/dynamic cancel ${start.runId}`, true, /Workflow cancel/), /applied/i);
        assert.equal(JSON.parse(await prompt(`/dynamic status ${start.runId}`, true)).status, 'cancelled');
        assert.deepEqual(dbRows(live).attempts, []);
      } else {
      await until(() => {
        if (errors.length) throw errors[0];
        const s = JSON.parse(dbRows(live).checkpoint).snapshot.state;
        return !!(s.complete || s.error);
      }, 'survey terminal', { timeout: 60000, interval: 100 });
      if (supervised) {
        await until(() => {
          if (errors.length) throw errors[0];
          const g = dbRows(live).goal;
          if (g.supervisionPaused || g.noProgress >= 2) throw Error(JSON.stringify(g));
          return g.completed;
        }, 'Goal after final verification', { timeout: 12000, interval: 100 });
        assert.equal(dbRows(live).goal.turnsUsed, 2);
      }
      const status = JSON.parse(await prompt(`/dynamic status ${start.runId}`, true));
      assert.equal(status.status, name === 'blocked' ? 'blocked' : 'completed', JSON.stringify(status));
      assert.equal(readFileSync(path.join(work, 'verified.txt'), 'utf8'), 'checked');
      if (modules) modules.verify(dbRows(live).attempts);
      else assert.deepEqual(dbRows(live).attempts.map(a => [a.accepted, a.stopped]), [[1,1],[Number(name !== 'blocked'),1]]);
      await checkFreshSessions('dynamic', 1, 1);
      assert.equal(calls.length, modules ? 22 : supervised ? 4 : 2);
      }
      if (rollback) {
        assert.equal(await proc.stop(), 0);
        const backup = path.join(root, 'backup');
        cpSync(live, backup, { recursive: true });
        const saved = dbRows(backup);
        assert.deepEqual(saved, dbRows(live));
        assert.equal(readFileSync(path.join(backup, 'work/report.txt'), 'utf8'), 'survey-ok');
        launch(sessionFile);
        assert.equal((await rpc('get_state')).sessionId, sessionId);
        assert(!(await rpc('get_commands')).commands.some(c => c.name === 'dynamic'));
        await checkFreshSessions('dynamic', 0, 1);
        assert.equal(await proc.stop(), 0);
        assert.deepEqual(dbRows(live), saved);
        assert.equal(calls.length, 1);
      }
    }
    if (!proc.isClosed()) assert.equal(await proc.stop(), 0);
    if (errors.length) throw errors[0];
    assertZeroRealTokens(usage);
    const local = assertLoopbackOnly(networkLog, port);
    assert(local.length);
    const sdkCalls = checkExecutedSdk(coverage).reduce((n, item) => n + item.calls, 0);
    console.log(JSON.stringify({ name, versions, sdkCalls, calls, connections: local.length }));
  } finally {
    if (proc && !proc.isClosed()) await proc.stop(3000);
    server.closeAllConnections(); server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
