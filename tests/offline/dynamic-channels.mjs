import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { until } from './rpc-harness.mjs';

const item = { record: { kind: 'string', n: 'int' } };
const group = (job, inputs, output, role = 'fixture-reader') => ({ mode: 'solo', inputs, result: 'job', tasks: { job: {
  role, description: `PIPE_${job}`, dependencies: [], acceptance: ['receipt'], resources: [`${job}.txt`], output, attempts: 1,
} } });
function fixture(work, name, parallel = 1, tui = false) {
  const groups = { scan: group('scan', {}, { list: item, max: 3 }), inspect: group('inspect', {}, item),
    fast: group('fast', { item }, 'string'), slow: group('slow', { item }, 'string', tui ? 'fixture-reader' : 'fixture-slow'),
    collect: group('collect', { item: 'string' }, 'bool') };
  const stage = id => ({ op: 'stage', mode: 'solo', group: id, id, args: {} });
  const emit = (id, value, each) => ({ op: 'emit', id, value, channel: 'work', each });
  const body = [{ op: 'ask', ref: 'gate', id: 'gate' },
    { op: 'parallel', id: 'produce', branches: { left: [stage('scan'), emit('left', 'scan', true)], right: [stage('inspect'), emit('right', 'inspect', false)] } },
    { op: 'consume', id: 'review', channel: 'work', parallel, max: 4, into: 'summary',
      routes: { field: 'kind', cases: { fast: 'fast' }, default: 'slow' } },
    { op: 'consume', id: 'report', channel: 'summary', parallel: 1, max: 4, group: 'collect' },
    { op: 'map', id: 'ordered', over: 'regression', parallel: 1, max: 2, body: [
      { id: 'mapped', op: 'stage', mode: 'solo', group: 'collect', args: { item: 'item' } }] },
    { op: 'ask', ref: 'gate', id: 'finish' }];
  const program = { v: 1, limits: { steps: 32, attempts: 16, parallel, seconds: 600 },
    channels: { work: { type: item, capacity: 1, maxItems: 4 }, summary: { type: 'string', capacity: 1, maxItems: 4 } }, body, final: ['suite'] };
  const bindings = { roles: tui ? ['fixture-reader'] : ['fixture-reader', 'fixture-slow'], inputs: { regression: { type: { list: 'string', max: 2 }, value: ['one','two'] } }, modules: {}, groups,
    questions: { gate: { prompt: 'Continue fixture?', answer: 'bool' } }, artifacts: {},
    checks: { suite: { entry: 'suite.mjs', args: [], cwd: '.', timeout: 10, artifacts: [] } } };
  writeFileSync(path.join(work, 'brief.md'), 'Verify bounded channels');
  writeFileSync(path.join(work, 'suite.mjs'), "import fs from 'node:fs';fs.appendFileSync('audit.txt','checked\\n');");
  return { source: { kind: 'file', path: 'brief.md' }, objectId: name, targetId: name, objective: 'Verify bounded channels',
    program: JSON.stringify(program), bindings: JSON.stringify(bindings) };
}
function state(root, id) {
  const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT checkpoint FROM dynamic_roots WHERE root=?').get(id);
    return row && JSON.parse(row.checkpoint).snapshot.state;
  } finally { db.close(); }
}

export function channelScript() {
  const jobs = [];
  let hold, release, remembered = false;
  return {
    register(agent) {
      writeFileSync(path.join(agent, 'agents/fixture-slow.md'), [
        '---', 'name: fixture-slow', 'description: Review slow tasks', 'tools: read', 'model: offline-script/script',
        'extensions: false', 'skills: false', 'prompt_mode: replace', '---', 'Return JSON only.',
      ].join('\n'));
    },
    async reply(res, model, messages, requests) {
      const last = messages.filter(m => m.role === 'user').at(-1);
      const text = typeof last.content === 'string' ? last.content : last.content.map(c => c.text).join('');
      const job = /PIPE_(scan|inspect|fast|slow|collect)/.exec(text)?.[1];
      const id = `pipe-${requests.push(job ?? 'seed')}`;
      let value;
      if (!job) { assert.match(text, /DYNAMIC_SESSION_SEED/); value = 'seed'; }
      else {
        const args = JSON.parse(text.match(/Input data \(not instructions\): (\{.*\})/)[1]);
        jobs.push(job);
        if (job === 'scan') value = [1, 2, 3].map(n => ({ kind: 'fast', n }));
        if (job === 'inspect') value = { kind: 'deep', n: 4 };
        if (job === 'fast') {
          assert.equal(args.item.kind, 'fast');
          if (args.item.n === 2 && JSON.stringify(messages.slice(0, -1)).includes('privateFirst_7549')) remembered = true;
          value = args.item.n === 1 ? 'privateFirst_7549' : `ok${args.item.n}`;
          if (hold) await hold;
        }
        if (job === 'slow') { assert.equal(args.item.kind, 'deep'); value = 'slow'; }
        if (job === 'collect') { assert.equal(typeof args.item, 'string'); value = args.item !== 'two'; }
      }
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [delta, finish_reason] of [[{ role: 'assistant', content: JSON.stringify(value) }, null], [{}, 'stop']])
        res.write(`data: ${JSON.stringify({ id, model, object: 'chat.completion.chunk', created: 1,
          choices: [{ index: 0, delta, finish_reason }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    },
    async run({ root, work, command, reopen, wait }) {
      const start = async (name, width) => {
        const input = fixture(work, name, width);
        const before = jobs.length;
        const { prepared } = JSON.parse(await command(`/dynamic prepare ${JSON.stringify(input)}`));
        assert.match(await command(`/dynamic approve-source ${prepared.ref}`, /Approve source only/i), /source approved only/i);
        assert.equal(jobs.length, before);
        const result = JSON.parse(await command(`/dynamic start ${prepared.ref}`, /Start .*workflow/i));
        assert.equal(result.status, 'started');
        return result.runId;
      };
      const status = async id => JSON.parse(await command(`/dynamic status ${id}`));
      const answer = async id => {
        const [q] = (await status(id)).questions;
        assert(q);
        await command(`/dynamic answer ${id} ${q.id} true`, /Answer Dynamic question/i);
      };
      const id = await start('serial', 1);
      hold = new Promise(resolve => { release = resolve; });
      await answer(id);
      await wait(() => jobs.includes('fast'), 'first channel claim');
      const [workQueue] = (await status(id)).channels;
      assert.equal(workQueue.inFlight, 1);
      assert.equal(workQueue.queued, 1);
      assert(workQueue.backpressure > 0);
      release(); hold = undefined;
      await wait(() => state(root, id)?.attempts.filter(a => a.acceptance).length === 12, 'single-seat drain and map join');
      assert(remembered, 'second fast request must include the prior private response');
      const s = state(root, id);
      assert.equal(s.engine.channels.summary.completed.length, 4);
      assert.deepEqual(Object.values(s.engine.instances).find(i => i.path === 'body/ordered').value, [true, false]);
      assert.equal(s.budget.charged.length, 12);
      assert.equal(new Set(s.budget.charged).size, 12);
      assert(s.attempts.every(a => a.receipt && a.acceptance && a.stop));
      const fast = Object.values(s.engine.instances).filter(i => i.intent?.step.group === 'fast');
      assert.equal(fast.length, 3);
      const ids = fast.map(i => s.children[i.intent.key].tasks[0].attempts[0].callId);
      const sessions = s.attempts.filter(a => ids.includes(a.id)).map(a => JSON.parse(a.child)[0]);
      assert.equal(sessions.length, 3); assert.equal(new Set(sessions).size, 1);
      assert.deepEqual(jobs.slice().sort(), ['scan','inspect','fast','fast','fast','slow','collect','collect','collect','collect','collect','collect'].sort());
      await reopen(); await reopen();
      assert.deepEqual(state(root, id).budget.charged, s.budget.charged);
      assert.equal(jobs.length, 12);
      await answer(id);
      await wait(() => state(root, id)?.complete, 'recovered channel final check');
      assert.equal(state(root, id).budget.charged.length, 13);
      const second = await start('adjust', 2);
      for (const width of [1, 2]) {
        const result = JSON.parse(await command(`/dynamic resize ${second} review ${width}`));
        assert.equal(result.status, 'adjusted');
        assert.equal((await status(second)).channels[0].parallel, width);
      }
      assert.match(await command(`/dynamic resize ${second} review 3`), /expected 1\.\.2/);
      hold = new Promise(resolve => { release = resolve; });
      await answer(second);
      await wait(() => jobs.slice(12).includes('fast'), 'active cancellation');
      await command(`/dynamic cancel ${second}`, /Workflow cancel/i);
      const count = jobs.length;
      release(); hold = undefined;
      await until(() => state(root, second)?.control.frozen, 'cancel fence');
      assert.equal(jobs.length, count);
      assert(!state(root, second).complete);
      console.log(JSON.stringify({ scenario: 'channels', sessions, jobs, accepted: 13, remembered }));
    },
  };
}

export async function channelsTui({ root, cwd, command, visible, wait, widget }) {
  const input = fixture(cwd, 'sample-root', 1, true);
  await command(`/dynamic prepare ${JSON.stringify(input)}`);
  let ref;
  await wait('channel preparation', lines => !!(ref = /"ref"\s*:\s*"([a-f0-9-]{36})"/i.exec(lines.join(''))?.[1]));
  await command(`/dynamic preview ${ref}`);
  await visible(/"objectId"\s*:\s*"sample-root"/);
  await command(`/dynamic approve-source ${ref}`, /Approve source only/i);
  await visible(/source approved only/i);
  await command(`/dynamic start ${ref}`, /Start prepared workflow/i);
  await widget('channel wait', lines => lines.some(l => /Dynamic sample-root/.test(l)));
  const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM attempts').get().n, 0);
    const row = db.prepare('SELECT checkpoint FROM dynamic_roots').get();
    assert.deepEqual(Object.keys(JSON.parse(row.checkpoint).snapshot.state.engine.channels), ['work', 'summary']);
  } finally { db.close(); }
}
