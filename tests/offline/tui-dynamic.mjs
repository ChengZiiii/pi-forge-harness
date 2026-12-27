// Windows Pi after build. Run all or select one with --scenario=entry|preview|goal|goal-switch|narrow|switch|hole.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/headless';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, offlineDir, until } from './rpc-harness.mjs';

import { channelsTui } from './dynamic-channels.mjs';
import { localStepsTui } from './dynamic-local-steps.mjs';
import { inspectorTui } from './inspector-scenes.mjs';
import { asTypedDraft } from './typed-authoring.mjs';
const scenarios = ['channels', 'local-steps', 'entry', 'preview', 'goal', 'goal-switch', 'narrow', 'switch', 'hole'];
const [arg, ...extra] = process.argv.slice(2);
assert(!extra.length && (!arg || scenarios.some(s => arg === `--scenario=${s}`)), `choose --scenario=${scenarios.join('|')}`);
const id = 'sample-root';
// Keep the command adapter separate from the assertions; no writes to production storage.
function prepare(hole, typed) {
  const body = hole ? [{ op: 'hole', id: 'next', inputs: {}, returns: 'bool', groups: ['scan'], checks: ['suite'], maxSteps: 2, maxFills: 1 }]
    : [{ op: 'ask', id: 'decision', ref: 'proceed' }, { op: 'stage', id: 'inspect', mode: 'solo', group: 'scan', args: {} }];
  const program = { v: 1, limits: { steps: 12, parallel: 1, attempts: 8, seconds: 600, ...(hole && { fills: 1 }) }, body, final: ['suite'] };
  const bindings = { roles: ['fixture-reader'], modules: {}, groups: {
    scan: { mode: 'solo', inputs: {}, result: 'job', tasks: { job: { role: 'fixture-reader', description: 'Inspect sample', dependencies: [], acceptance: ['receipt'], resources: ['sample.txt'], output: 'bool', attempts: 1 } } }
  }, inputs: {}, questions: { proceed: { prompt: '[user] Continue sample?', answer: 'bool' } },
    artifacts: { sample: 'sample.txt' }, checks: { suite: { entry: 'check.mjs', args: [], cwd: '.', timeout: 10, artifacts: ['sample'] } } };
  const draft = { objectId: id, targetId: 'sample', source: { kind: 'file', path: 'brief.md' }, objective: 'Inspect sample', program: JSON.stringify(program), bindings: JSON.stringify(bindings) };
  return `/dynamic prepare ${JSON.stringify(typed ? asTypedDraft(draft) : draft)}`;
}
function snapshot(root) {
  const db = new DatabaseSync(path.join(root, 'forge', 'ledger.sqlite'), { readOnly: true });
  try {
    const records = db.prepare('SELECT state FROM workflows').all().map(row => JSON.parse(row.state));
    const attempts = db.prepare('SELECT count(*) AS n FROM attempts').get().n;
    return { state: records.find(r => r.object === id), attempts };
  } finally { db.close(); }
}

async function session(cwd, env, cols, run, name) {
  const terminal = new xterm.Terminal({ cols, rows: 512, allowProposedApi: true });
  const args = [defaultPi, '--session-id', 'dynamic-sample', '--offline', '--no-extensions', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files', ...(name === 'local-steps' ? ['--tools', 'read,bash', '--approve'] : ['--no-builtin-tools']), '--provider', 'offline-script', '--model', 'script',
    '--extension', path.resolve(process.env.PI_FORGE_SKILL_PACKAGE || path.resolve(offlineDir, '../..'), 'dist/index.js'), '--extension', path.join(offlineDir, 'widget-neighbours.mjs')];
  const quoted = args.map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd, env, windowsHide: true, windowsVerbatimArguments: true });
  child.stdout.setEncoding('utf8').on('data', chunk => terminal.write(chunk));
  child.stderr.resume();
  let closed = false, failed = true, error;
  child.once('close', () => { closed = true; });
  child.once('error', e => { error = e; });
  child.stdin.on('error', e => { error = e; });
  const screen = () => {
    const b = terminal.buffer.active;
    return Array.from({ length: terminal.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true).trim() ?? '').filter(Boolean);
  };
  const wait = (phase, matches) => until(() => {
    if (error) throw error;
    if (closed || child.exitCode !== null) throw Error(`Pi exited during ${phase}`);
    return matches(screen());
  }, phase, { timeout: 25000 }).catch(e => { console.error(screen().join('\n')); throw e; });
  const visible = pattern => wait(String(pattern), lines => lines.some(l => pattern.test(l)));
  const key = async k => { child.stdin.write(k); await delay(150); };
  async function command(text, title) {
    // Paste atomically so slash autocomplete cannot consume the submit key.
    await key(`\x1b[200~${text}\x1b[201~`);
    await key('\r');
    if (title) {
      await visible(title);
      if (/^\/dynamic (approve-source|attach-goal|start|pause-supervision|resume-supervision) /.test(text)) {
        await visible(/\[Cancel\]/);
        await key("\t");
        await visible(/\[Confirm this exact scope\]/);
      }
      await key('\r');
      await wait('confirmation dismissed', lines => !lines.some(l => title.test(l)));
    }
  }
  const widget = (phase, predicate) => wait(phase, lines => {
    const a = lines.findLastIndex(l => l.includes('TodoNeighbour'));
    const b = lines.findLastIndex(l => l.includes('WorkerNeighbour'));
    if (a < 0 || b < 0) return false;
    const near = lines.slice(Math.max(0, Math.min(a, b) - 5), Math.max(a, b) + 7);
    return predicate(near.filter(l => !/[{}"]|^\//.test(l) && /Dynamic|动态|Goal|目标/i.test(l)));
  });
  try {
    await visible(/offline-script|\bscript\b/i);
    await widget('mounted neighbours', () => true);
    await delay(600);
    await run({ command, visible, wait, key, widget });
    failed = false;
  } finally {
    try {
      if (failed) console.error('Failure screen:', screen().join('\n'));
      // Unwind inspector/details and both /agents menus before quitting Pi.
      if (failed) {
        for (let i = 0; i < 4 && child.stdin.writable && screen().some(l => /select\/scroll|Running & queued list|Top widget/.test(l)); i++) await key('\x1b');
        if (child.stdin.writable) await key('\x03');
      }
      if (!closed && child.stdin.writable) await command('/quit');
      await until(() => closed, 'Pi shutdown', { timeout: 15000 });
      if (!failed) assert.equal(child.exitCode, 0);
    } catch (shutdownError) {
      console.error('Shutdown screen:', screen().join('\n'));
      if (!failed) throw shutdownError;
      console.error(shutdownError);
    } finally {
      if (!closed && child.exitCode === null && child.pid) {
        const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
        assert.equal(result.status, 0, 'isolated Pi tree cleanup');
      }
      terminal.dispose();
    }
  }
}

async function scenario(name) {
  const root = mkdtempSync(path.join(offlineDir, '.dynamic-tui-'));
  try {
    const cwd = path.join(root, 'work');
    const { env, agent, networkLog } = createIsolatedEnv(root);
    env.PI_FORGE_AUTO_WAKE_ENABLED = '0'; // No provider is attached to this manual-control fixture.
    mkdirSync(cwd);
    mkdirSync(path.join(agent, 'agents'));
    writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), ['---','name: fixture-reader','description: Inspect sample','tools: read','model: offline-script/script','extensions: false','skills: false','---','Inspect sample.'].join(String.fromCharCode(10)));
    writeFileSync(path.join(cwd, 'brief.md'), 'Inspect sample');
    writeFileSync(path.join(cwd, 'sample.txt'), 'fixture');
    writeFileSync(path.join(cwd, 'check.mjs'), `throw Error('unexpected check before answer')`);
    writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
    writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': {
      baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture-only',
      models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 512,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    } } }));
    const cols = name === 'narrow' ? 48 : 120;
    const pipe = path.join(root, 'terminal.cjs');
    writeFileSync(pipe, `require(${JSON.stringify(path.join(offlineDir, 'tui-pipe.cjs'))}); process.stdout.columns = ${cols}; process.stdout.rows = 512;`);
    env.NODE_OPTIONS += ` --require="${pipe.replaceAll('\\', '/')}"`;
    const host = run => session(cwd, env, cols, run, name);
    const active = lines => lines.some(l => /Dynamic sample-root/.test(l));
    let goalId, runId;
    await host(async ({ command, visible, key, wait, widget }) => {
      if (name === 'channels') return channelsTui({ root, cwd, command, visible, wait, widget });
      if (name === 'local-steps') return localStepsTui({ root, cwd, env, command, visible, wait });
      if (name === 'entry') {
        await command('/agents');
        await visible(/Workflows|工作流/);
        await key('\x1b[B'); await key('\x1b[B'); await key('\r');
        await wait('five workflow choices', lines => ['Plan', 'Crew', 'Goal', 'Swarm'].every(label =>
          lines.some(line => line.includes(label) && /status|状态/i.test(line))) && lines.some(line => line.includes("/dynamic")));
        await key('\x1b'); await key('\x1b');
        return;
      }
      await command(prepare(name === 'hole', name === 'switch'));
      let ref;
      await wait('prepared reference', lines => {
        ref = /"ref"\s*:\s*"([a-f0-9-]{36})"/i.exec(lines.join(''))?.[1];
        return !!ref;
      });
      await command(`/dynamic preview ${ref}`);
      await visible(/"objectId"\s*:\s*"sample-root"/);
      await command(`/dynamic approve-source ${ref}`, /Approve source only/i);
      await visible(/source approved only/i);
      const before = snapshot(root);
      assert(!before.attempts);
      if (name === 'preview') {
        await inspectorTui({ command, visible, wait, key }, root, true);
        await command(`/dynamic start ${ref}`);
        await visible(/Start prepared workflow/i);
        await key('\x1b');
        await visible(/trusted confirmation cancelled/i);
        assert.deepEqual(snapshot(root), before);
        return;
      }
      if (name === 'goal' || name === 'goal-switch') {
        const goal = { description: 'Inspect sample', checks: [{ kind: 'contains', file: 'sample.txt', text: 'fixture' }], maxTurns: 10 };
        await command(`/dynamic attach-goal ${ref} ${JSON.stringify(goal)}`, /Attach Goal supervision/i);
        await wait('Goal launch decision', lines => {
          if (lines.some(line => /pre-dispatch veto is unavailable/i.test(line))) {
            assert.deepEqual(snapshot(root), before);
            throw Error('Goal recovery unverified: host lacks pre-dispatch veto');
          }
          return lines.some(line => /"status"\s*:\s*"started"/.test(line));
        });
        runId = snapshot(root).state.rootId;
        assert(runId);
        await widget('Goal first', lines => /Goal|目标/i.test(lines[0]) && /\d+\s*\/\s*10/.test(lines[0]));
        if (name === 'goal-switch') {
          const previous = snapshot(root).state;
          await command(`/dynamic switch ${runId} solo`, /Switch sample-root without resetting/i);
          await visible(/"ownerEpoch"\s*:\s*2/);
          const current = snapshot(root).state;
          assert.equal(current.mode, 'solo');
          assert.equal(current.rootId, runId);
          assert.deepEqual(current.goal, previous.goal);
          assert.equal(snapshot(root).attempts, 0);
          return;
        }
        await command(`/dynamic pause-supervision ${runId}`, /Workflow pause-supervision/i);
        await widget('paused Goal', lines => /paused|暂停/i.test(lines[0]));
        goalId = snapshot(root).state.goal.id;
        assert(goalId);
        assert.equal(snapshot(root).attempts, 0);
        return;
      }
      await command(`/dynamic start ${ref}`, /Start prepared workflow/i);
      await widget('dynamic beside Todo and Workers', active);
      assert.equal(snapshot(root).attempts, 0);
      if (name === 'narrow') return inspectorTui({ command, visible, wait, key }, root, false);
      if (name === 'switch') {
        await command('/new');
        await visible(/New session started/i);
        await widget('old root removed on session change', lines => lines.length === 0);
        return;
      }
      if (name === 'hole') {
        await command(`/dynamic status ${snapshot(root).state.rootId}`);
        await visible(/dynamic_respond fill/);
        assert.equal(snapshot(root).attempts, 0);
        await widget('awaiting main session fill', lines => lines.some(l => /补写|awaiting fill|pending fill|fill required/i.test(l)));
        return;
      }
    });
    if (name === 'goal' || name === 'switch') await host(async ({ command, widget }) => {
      if (name === 'switch') return widget('original session restored', active);
      await widget('same paused Goal after restart', lines => /paused|暂停/i.test(lines[0]) && /\d+\s*\/\s*10/.test(lines[0]));
      await command(`/dynamic resume-supervision ${runId}`, /Workflow resume-supervision/i);
      await widget('resumed Goal', lines => /Goal|目标/i.test(lines[0]) && !/paused|暂停/i.test(lines[0]) && /\d+\s*\/\s*10/.test(lines[0]));
      const { goal } = snapshot(root).state;
      assert.equal(goal.id, goalId);
      assert.equal(goal.supervisionPaused, false);
    });
    assert.equal(readJsonl(networkLog).length, 0, 'unexpected provider traffic');
    console.log(JSON.stringify({ scenario: name, cols, network: 0, gui: 'not tested' }));
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
}
for (const name of scenarios) if (!arg || arg === `--scenario=${name}`) await scenario(name);
