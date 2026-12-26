// Default Pi tool declarations alongside native Skill discovery (dynamic-example fixture).
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { defaultPi, spawnPiRpc } from './rpc-harness.mjs';
import { createIsolatedEnv, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { checkExecutedSdk, checkVersions } from './version-check.mjs';

const repo = path.resolve(import.meta.dirname, '../..');
const skill = path.join(repo, 'skills/dynamic-workflow/SKILL.md');
const reference = new Map();
for (const name of ['default-declarations', 'native-search', 'disabled-skill']) {
  const selected = name !== 'default-declarations';
  const enabledSkill = name !== 'disabled-skill';
  const dynamic = ['dynamic_eval', 'dynamic_prepare', 'dynamic_respond', 'dynamic_status', 'dynamic_template'];
  const schedule = [null, ...(selected ? ['tool_search'] : []), 'dynamic_status', 'dynamic_eval', null, ...(enabledSkill ? [null] : [])];
  const trial = { draft: JSON.stringify({
    program: JSON.stringify({ v: 1, limits: { steps: 2, parallel: 1, attempts: 2, seconds: 10 },
      body: [{ id: 'exit', op: 'local.checkResult', ref: 'sample', equalsExit: 7 }], final: [] }),
    bindings: JSON.stringify({ roles: [], groups: {}, modules: {}, questions: {}, artifacts: {}, checks: {}, inputs: { sample: { type: 'int', value: 7 } } }),
  }) };
  const root = mkdtempSync(path.join(import.meta.dirname, '.boundary7-'));
  const live = path.join(root, 'live'), work = path.join(live, 'work');
  const calls = [], errors = [], usage = [];
  let proc, expected, seq = 0;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const { messages, tools, model } = JSON.parse(raw);
      assert.equal(model, 'script');
      const text = JSON.stringify(messages);
      const bodyCount = text.split('Reserve a continuation').length - 1;
      const defs = tools.map(t => t.function).filter(f => f.name.startsWith('dynamic_'));
      assert(calls.length < schedule.length, 'unexpected model round');
      const action = schedule[calls.length];
      const previous = schedule[calls.length - 1];
      const names = tools.map(t => t.function.name);
      assert(!names.includes('forge_prepare'));
      assert.equal(names.includes('tool_search'), selected);
      if (previous === 'tool_search') {
        assert.equal(messages.at(-1).role, 'tool');
        for (const tool of dynamic) assert(messages.at(-1).content.includes(tool), tool);
      }
      if (previous === 'dynamic_status') {
        assert.equal(messages.at(-1).role, 'tool');
        assert.deepEqual(JSON.parse(messages.at(-1).content), [], 'discovery created a Dynamic run');
      }
      if (previous === 'dynamic_eval') {
        assert.equal(messages.at(-1).role, 'tool');
        assert.deepEqual(JSON.parse(messages.at(-1).content).result, { ok: false, exit: 7, matched: true });
      }
      calls.push({ bodyCount, names, bytes: Buffer.byteLength(JSON.stringify(tools)), hints: text.split('Consult when drafting, filling').length - 1, defs });
      const id = 'local-' + calls.length, content = 'Acknowledged.';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const reply = action ? { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
        function: { name: action, arguments: JSON.stringify(action === 'tool_search'
          ? { query: dynamic.join(' '), limit: 64 } : action === 'dynamic_eval' ? trial : {}) } }] } : { role: 'assistant', content };
      for (const finish_reason of [null, action ? 'tool_calls' : 'stop']) res.write(`data: ${JSON.stringify({ id, model, created: 1,
        object: 'chat.completion.chunk', choices: [{ index: 0, finish_reason, delta: finish_reason ? {} : reply }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    } catch (error) { errors.push(error); res.writeHead(400).end(); }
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
    if (selected) writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ progressiveToolDisclosure: true }));
    writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': {
      baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
      models: [{ id: 'script', name: 'script', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    function launch() {
      proc = spawnPiRpc({ pi: defaultPi, cwd: work, env, label: `example-${name}`, args: [
        '--mode', 'rpc', '--offline', '--approve', '--no-extensions', '--extension', 'builtin:tool-search', '--no-mcp', '--no-prompt-templates', '--no-themes', '--no-context-files',
        '--provider', 'offline-script', '--model', 'script',
        ...(enabledSkill ? ['--skill', path.dirname(skill)] : ['--no-skills']),
        ...(selected ? ['--tools', '+tool_search'] : []),
        '--extension', path.join(repo, 'dist/index.js'),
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
    async function prompt(message, command = false, title) {
      const offset = proc.records.length;
      expected = title;
      await rpc('prompt', { message });
      const event = await proc.waitRecordFrom(offset, e => command ? e.type === 'extension_ui_request' && e.method === 'notify' && !e.message.startsWith('Todo entry conflict:') : e.type === 'agent_end', 'example response');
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
    {
      const found = (await rpc('get_commands')).commands.filter(c => c.source === 'skill' && c.name === 'skill:dynamic-workflow');
      assert.equal(found.length, Number(enabledSkill));
      if (found.length) assert.equal(path.resolve(found[0].sourceInfo.path).toLowerCase(), skill.toLowerCase());
      await prompt('Hello');
      await prompt('Explain the status of a workflow without drafting one.');
      if (found.length) await prompt('/skill:dynamic-workflow Draft a survey.');
      const executed = proc.records.filter(e => e.type === 'tool_execution_end');
      assert.deepEqual(executed.map(e => e.toolName), schedule.filter(Boolean));
      for (const e of executed) assert.equal(e.isError, false, JSON.stringify(e.result));
      if (selected) {
        const loaded = executed[0].result.details.loaded;
        assert.deepEqual(calls[2].names, [...calls[1].names, ...loaded]);
        assert.deepEqual(calls[1].names, calls[0].names);
      }
      await checkFreshSessions('skill:dynamic-workflow', found.length, 2);
      assert.equal(calls.length, schedule.length);
    }
    assert.equal(await proc.stop(), 0);
    if (errors.length) throw errors[0];
    assertZeroRealTokens(usage);
    const local = assertLoopbackOnly(networkLog, port);
    assert(local.length);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(env.PI_FORGE_DATA_DIR, 'ledger.sqlite'), { readOnly: true });
    try {
      for (const table of ['dynamic_roots', 'workflow_admissions', 'workflows', 'attempts', 'decisions', 'supervised_bindings']) {
        assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, `unexpected ${table}`);
      }
    } finally { db.close(); }
    const sdkCalls = checkExecutedSdk(coverage).reduce((n, item) => n + item.calls, 0);
    for (const [index, {defs,hints,bodyCount}] of calls.entries()) {
      assert.equal(bodyCount, Number(enabledSkill && index === calls.length - 1));
      assert.equal(hints, Number(enabledSkill));
      if (selected && index < 2) { assert.deepEqual(defs, []); continue; }
      assert.deepEqual(defs.map(d => d.name).sort(), dynamic);
      for (const def of defs) {
        if (!reference.has(def.name)) reference.set(def.name, def);
        assert.deepEqual(def, reference.get(def.name));
      }
      assert.equal(JSON.stringify(defs).split('dynamic-workflow Skill').length, 2);
      assert(!JSON.stringify(defs).includes('Reserve a continuation'));
    }
    console.log(JSON.stringify({ name, versions, sdkCalls, connections: local.length,
      calls: calls.map(({bodyCount,hints,bytes,names}) => ({bodyCount,hints,bytes,names})),
      ownerDeclarationBytes: Buffer.byteLength(JSON.stringify(calls.at(-1).defs.find(d => d.name === 'dynamic_respond'))), descriptions: calls.at(-1).defs.map(d => d.description), discoveryRounds: Number(selected),
      actualTokenAndCacheReadings: 'not measured' }));
  } finally {
    if (proc && !proc.isClosed()) await proc.stop(3000);
    server.closeAllConnections(); server.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  }
}
