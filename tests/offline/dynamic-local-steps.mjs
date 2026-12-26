import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { until } from './rpc-harness.mjs';

function setup(root, work, env) {
  const git = (...args) => execFileSync('git', args, { cwd: work, env, windowsHide: true });
  git('init', '--quiet');
  const sample = path.join(work, 'example.txt');
  writeFileSync(sample, 'original');
  git('add', '--', 'example.txt');
  writeFileSync(sample, 'LOCAL_SAMPLE_CHANGED');
  const index = path.join(work, '.git', 'index'), before = readFileSync(index);
  writeFileSync(path.join(work, 'brief.md'), 'Check local results');
  writeFileSync(path.join(work, 'branch.mjs'), `import {appendFileSync} from 'node:fs'; appendFileSync('branch.txt', 'once'); process.exit(7);`);
  writeFileSync(path.join(work, 'verify.mjs'), `import {readFileSync} from 'node:fs'; if (readFileSync('branch.txt','utf8') !== 'once') process.exit(2);`);
  const check = entry => ({ entry, cwd: '.', args: [], timeout: 10, artifacts: [] });
  const bindings = { modules: { docs: ['example.txt'] }, inputs: { sample: { type: 'int', value: 7 } },
    artifacts: {}, questions: {}, roles: ['fixture-reader'], groups: { scan: { mode: 'solo', inputs: {}, result: 'job', tasks: {
      job: { role: 'fixture-reader', description: 'Unused scan', acceptance: ['receipt'], attempts: 1, dependencies: [], resources: [], output: 'bool' },
    } } }, checks: { branch: check('branch.mjs'), verify: check('verify.mjs') } };
  const body = [
    { id: 'files', op: 'git.changedFiles', module: 'docs', max: 8 },
    { id: 'sorted', op: 'local.sort', over: 'files.items', field: '', order: 'asc' },
    { id: 'selected', op: 'local.select', over: 'sorted', field: '', compare: 'eq', value: 'example.txt' },
    { id: 'exit', op: 'local.checkResult', ref: 'sample', equalsExit: 7 },
    { id: 'route', op: 'if', test: 'exit.matched', then: [{ id: 'yes', op: 'local.read', module: 'docs', path: 'example.txt', bytes: 128, lines: 2 }],
      else: [{ id: 'no', op: 'local.read', module: 'docs', path: 'example.txt', bytes: 1, lines: 2 }] },
  ];
  const limits = { steps: 12, attempts: 10, parallel: 1, seconds: 120 };
  const trial = JSON.stringify({ program: JSON.stringify({ v: 1, body, final: [], limits }), bindings: JSON.stringify(bindings) });
  body[3].ref = 'probe'; body.splice(3, 0, { id: 'probe', op: 'check', ref: 'branch' });
  const draft = { objectId: 'sample-root', targetId: 'sample', source: { kind: 'file', path: 'brief.md' }, objective: 'Check local results',
    program: JSON.stringify({ v: 1, body, final: ['verify'], limits }), bindings: JSON.stringify(bindings) };
  function state() {
    const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT checkpoint FROM dynamic_roots').all();
      assert(rows.length <= 1);
      return { attempts: db.prepare('SELECT count(*) AS n FROM attempts').get().n,
        run: rows.length ? JSON.parse(rows[0].checkpoint).snapshot.state : undefined };
    } finally { db.close(); }
  }
  function untouched() {
    assert.deepEqual(readFileSync(index), before);
    assert.equal(readFileSync(sample, 'utf8'), 'LOCAL_SAMPLE_CHANGED');
    assert(!existsSync(path.join(work, 'branch.txt')));
    assert.deepEqual(state(), { attempts: 0, run: undefined });
  }
  async function completed() {
    let diagnostic;
    await until(() => {
      const { run, attempts } = state();
      diagnostic = { attempts, error: run?.error, complete: run?.complete, frozen: run?.control.frozen,
        pending: Object.values(run?.engine.instances ?? {}).filter(i => i.state !== 'accepted').map(({ path, state }) => ({ path, state })),
        checks: run?.checks.map(c => c.exit), charged: run?.budget.charged.length, maxAttempts: run?.budget.maxAttempts };
      return run?.complete || run?.error || run?.control.frozen;
    }, 'local workflow completion', { timeout: 60000, interval: 100 }).catch(error => {
      throw new Error(`${error.message}: ${JSON.stringify(diagnostic)}`);
    });
    assert(diagnostic.complete && !diagnostic.error, JSON.stringify(diagnostic));
    const { run, attempts } = state();
    assert.equal(attempts, 2);
    assert.deepEqual(run.checks.map(c => c.exit), [7, 0]);
    assert.equal(readFileSync(path.join(work, 'branch.txt'), 'utf8'), 'once');
    assert.deepEqual(readFileSync(index), before);
    const values = Object.fromEntries(Object.values(run.engine.instances).map(i => [i.path, i.value]));
    assert.deepEqual(values['body/selected'], ['example.txt']);
    assert.deepEqual(values['body/exit'], { ok: false, exit: 7, matched: true });
    assert.equal(values['body/route'].text, 'LOCAL_SAMPLE_CHANGED');
    assert.equal(run.budget.charged.length, 7);
    console.log(JSON.stringify({ scenario: 'local-steps', attempts, checks: run.checks.map(c => c.exit), indexUnchanged: true }));
  }
  return { trial, draft, untouched, completed };
}

export async function localStepsRpc({ root, work, env, command, requests }) {
  const f = setup(root, work, env);
  const trial = JSON.parse(await command(`/dynamic eval ${f.trial}`));
  assert.equal(trial.result.text, 'LOCAL_SAMPLE_CHANGED');
  assert.deepEqual(trial.results['body/selected'], ['example.txt']);
  assert.equal(trial.truncated, false);
  f.untouched();
  const prepared = JSON.parse(await command(`/dynamic prepare ${JSON.stringify(f.draft)}`));
  assert.equal(prepared.status, 'prepared');
  const ref = prepared.prepared.ref;
  assert.match(await command(`/dynamic approve-source ${ref}`, /Approve source only/i), /source approved only/i);
  f.untouched();
  assert.equal(JSON.parse(await command(`/dynamic start ${ref}`, /Start .*workflow/i)).status, 'started');
  await f.completed();
  assert.deepEqual(requests, []);
}

export async function localStepsTui({ root, cwd, env, command, visible, wait }) {
  const f = setup(root, cwd, env);
  await command(`/dynamic eval ${f.trial}`);
  await visible(/LOCAL_SAMPLE_CHANGED/);
  f.untouched();
  await command(`/dynamic prepare ${JSON.stringify(f.draft)}`);
  let ref;
  await wait('local prepared', lines => !!(ref = /"ref"\s*:\s*"([a-f0-9-]{36})"/i.exec(lines.join(''))?.[1]));
  await command(`/dynamic approve-source ${ref}`, /Approve source only/i);
  await visible(/source approved only/i);
  f.untouched();
  await command(`/dynamic start ${ref}`, /Start prepared workflow/i);
  await f.completed();
}
