// Windows, after build: node tests/offline/tui-workflow-draft.mjs
// Real interactive Pi, native keystrokes, scripted loopback model. Never seed workflow state.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import xterm from '@xterm/headless';
import { assertLoopbackOnly, createIsolatedEnv } from './hardened-env.mjs';
import { defaultPi, offlineDir, until } from './rpc-harness.mjs';
import { checkVersions } from './version-check.mjs';
import { draftProvider } from './tui-workflow-draft-provider.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'forge-tui-draft-'));
const work = path.join(root, 'work');
const pkg = path.resolve(process.env.PI_FORGE_SKILL_PACKAGE || path.resolve(offlineDir, '../..'));
const extension = path.join(pkg, 'dist/index.js');
const provider = draftProvider();
const terminal = new xterm.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
const enter = '\r', esc = '\x1b', down = '\x1b[B', tab = '\t';
let child, closed = false, failure, stderr = '';

function ledger() {
  const file = path.join(root, 'forge', 'ledger.sqlite');
  if (!existsSync(file)) return { states: [], attempts: [], decisions: [] };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=1500; BEGIN');
    return {
      states: db.prepare('SELECT state FROM workflows').all().map(row => JSON.parse(row.state)),
      attempts: db.prepare('SELECT dispatch_id, stopped, accepted, state, observation_state, observation_reason, claims_released FROM attempts').all(),
      decisions: db.prepare('SELECT action, scope, consumed FROM decisions').all(),
    };
  } finally { db.close(); }
}
function noLaunch() {
  const { states, attempts, decisions } = ledger();
  assert.deepEqual(attempts, []);
  assert(!states.some(s => s.rootId || s.executionAuthorization || s.goal));
  assert(!decisions.some(d => d.scope.startsWith('launch:')));
  assert.equal(provider.workers.length, 0);
}
function screen() {
  const b = terminal.buffer.active;
  return Array.from({ length: 24 }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true) || '').join('\n');
}
function capture(label) { console.log(JSON.stringify({ label, screen: screen().trimEnd() })); }
function check() {
  provider.check();
  if (failure) throw failure;
  assert(!closed, `Pi exited: ${stderr}`);
}
const wait = (label, predicate) => until(() => { check(); return predicate(screen()); }, label, { timeout: 20000 });
const visible = pattern => wait(String(pattern), text => pattern.test(text));
async function key(input, ms = 135) { check(); child.stdin.write(input); await delay(ms); }
async function type(text) { for (const ch of text) await key(ch, 12); await delay(175); }
async function command(text) { await type(text); await key(enter); }

async function launch() {
  provider.server.listen(0, '127.0.0.1');
  await once(provider.server, 'listening');
  const { port } = provider.server.address();
  const { env, agent, networkLog } = createIsolatedEnv(root, { port });
  env.PI_FORGE_AUTO_WAKE_ENABLED = '0';
  const { hostVersion, localSdkVersion } = checkVersions(defaultPi, env, path.join(root, 'coverage'));
  const version = JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version;
  console.log(JSON.stringify({ hostVersion, localSdkVersion, version, extension, cols: 80, rows: 24 }));
  mkdirSync(work);
  mkdirSync(path.join(agent, 'agents'));
  writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), [
    '---', 'name: fixture-reader', 'description: Inspect fixtures', 'tools: read', 'model: offline-script/script',
    'extensions: false', 'skills: false', 'prompt_mode: replace', '---', 'Inspect only the requested file.',
  ].join('\n'));
  writeFileSync(path.join(work, 'brief.md'), '检查加载、缓存与汇总结果。');
  writeFileSync(path.join(work, 'check.mjs'), `throw Error('unexpected check before cancellation')`);
  for (const name of ['scan', 'load', 'cache', 'review']) writeFileSync(path.join(work, `${name}.txt`), name);
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always', defaultProvider: 'offline-script', defaultModel: 'script' }));
  writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ language: 'zh', progressiveToolDisclosure: false }));
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
    models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }));
  const pipe = path.join(root, 'terminal.cjs');
  writeFileSync(pipe, `require(${JSON.stringify(path.join(offlineDir, 'tui-pipe.cjs'))}); process.stdout.columns=80; process.stdout.rows=24;`);
  env.NODE_OPTIONS += ` --require="${pipe.replaceAll('\\', '/')}"`;
  const args = [defaultPi, '--session-id', 'draft-tui', '--offline', '--no-extensions', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = args.map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, windowsHide: true, windowsVerbatimArguments: true });
  child.stdout.setEncoding('utf8').on('data', chunk => terminal.write(chunk));
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-1500); });
  child.once('close', () => { closed = true; });
  child.once('error', e => { failure = e; });
  child.stdin.on('error', e => { failure = e; });
  await visible(/offline-script|\bscript\b/i);
  await delay(600);
  capture('empty session');
  assert.deepEqual(ledger().states, []);
  noLaunch();
  return { networkLog, port };
}

async function draft(kind, form, edit) {
  const id = `${kind}-${form}`, object = edit ? edit.object : id;
  const requirement = edit ? '调整并发上限为一' : '检查 "brief.md" 和 /cache';
  const title = edit ? '调整并发检查' : `${kind}方案${form}`;
  const before = provider.requests.length;
  const step = { id, object, kind, title, requirement, cancel: form === 'short' && kind !== 'dynamic', edit: edit?.ref };
  provider.expect(step);
  if (form === 'tab') {
    await type(`/${kind} n`);
    await visible(/→\s*new\b/);
    capture(`${kind} argument completion`);
    await key(tab);
    await visible(new RegExp(`/${kind} new\\b`));
    assert.equal(provider.requests.length, before);
    await type(requirement);
    assert(screen().includes(requirement));
    assert.equal(provider.requests.length, before);
    await key(enter);
  } else {
    await command(`/${kind} ${form === 'short' ? '' : `${form} `}${requirement}`);
    if (edit) {
      await visible(/选择要修改的方案版本/);
      assert.equal(provider.requests.length, before);
      await select(edit.title);
    }
  }
  if (kind !== 'dynamic') {
    await visible(/\[取消\]/);
    noLaunch();
    assert(!ledger().states.some(s => s.object === object));
    assert(screen().includes(object));
    await confirm(id, !step.cancel);
  }
  await wait(`${id} tool receipt`, () => provider.idle());
  if (kind === 'dynamic') {
    await visible(/准备预览|方案预览|工作流预览/);
    capture(`${id} automatic preview`);
    assert(screen().includes(title));
  } else {
    await visible(new RegExp(`ACK-${id}`));
    const state = ledger().states.find(s => s.object === object);
    if (step.cancel) assert(!state);
    else {
      assert.equal(state.mode, kind);
      assert.equal(state.swarm.objective, title);
      assert.equal(state.swarm.tasks[0].state, 'ready');
      if (kind === 'crew') assert.equal(state.wave.inspect, 1);
    }
  }
  assert.deepEqual(provider.requests.slice(before).map(r => r.role), ['user', 'tool']);
  noLaunch();
  console.log(JSON.stringify({ id, object, ref: step.ref, cancel: step.cancel, attempts: 0 }));
  return step;
}

async function select(label) {
  if (!/^\s*[→▶❯>]/m.test(screen())) await key('\x1b[A');
  for (let i = 0; i < 12; i++) {
    const focused = screen().split('\n').find(line => /^\s*[→▶❯>]/.test(line));
    if (focused?.includes(label)) {
      capture(`select ${label}`);
      await key(enter);
      return;
    }
    await key(down);
  }
  assert.fail(`unreachable item ${label}`);
}

async function confirm(label, accept) {
  await visible(/\[取消\]/);
  if (accept) {
    await key(tab);
    await visible(/\[确认此范围\]/);
  }
  capture(`${label} ${accept ? 'confirm' : 'decline'}`);
  await key(enter);
}

async function previewAction(label) {
  await visible(/准备预览|方案预览/);
  for (let i = 0; i < 6; i++) {
    const compact = screen().replace(/\s/g, '');
    if (compact.includes(`[${label}]`) || compact.includes(`▶${label}`)) {
      capture(`preview ${label}`);
      await key(enter);
      return;
    }
    await key('\x1b[C');
  }
  assert.fail(`unreachable preview action ${label}`);
}

async function readPages(label) {
  const pages = [];
  for (let i = 0; i < 15; i++) {
    const page = screen();
    if (pages.at(-1) === page) break;
    capture(`${label} page ${i + 1}`);
    pages.push(page);
    await key('\x1b[6~');
  }
  assert(pages.length > 1, `${label} must scroll`);
  return pages.join('\n');
}

async function status(kind, step) {
  const before = provider.requests.length;
  await command(`/${kind}`);
  await wait(`${kind} populated status`, text => /Esc (关闭|返回)/.test(text) && (text.includes(step.title) || text.includes(step.object)));
  assert.match(screen().split('\n').find(line => line.trim()), new RegExp(kind, 'i'));
  assert(screen().includes(step.title) && screen().includes(step.object));
  capture(`${kind} status`);
  assert.match(screen(), /运行|阻塞|待启动|就绪|等待|未启动/);
  assert.equal(provider.requests.length, before);
}

async function dynamicFlow() {
  const target = await draft('dynamic', 'short');
  await previewAction('暂缓；不执行');
  for (const form of ['new', 'tab']) {
    await draft('dynamic', form);
    await previewAction('暂缓；不执行');
  }
  await status('dynamic', target);
  await select(target.object);
  await previewAction('修改所选方案');
  await visible(/项目资料/);
  await key(esc);
  await visible(/\/dynamic edit/);
  noLaunch();
  const revised = await draft('dynamic', 'edit', target);
  assert.notEqual(revised.ref, target.ref);
  assert.notEqual(revised.digest, target.digest);
  await previewAction('查看完整详情');
  const details = await readPages('revised details');
  for (const term of ['brief.md', 'fixture-reader', 'scan.txt', '并行', '汇合', '补写', 'check.mjs', 'review.txt', '旧决定']) assert(details.includes(term), term);
  assert.match(details, /(?:并发|并行|席位)[^\n]*2\s*(?:→|->|改为|至)\s*1/);
  await previewAction('暂缓；不执行');
  noLaunch();
  await status('dynamic', revised);
  await select(revised.object);
  await previewAction('仅批准来源（不执行）');
  await visible(/\[取消\]/);
  assert(screen().includes('brief.md'));
  await confirm('source only', true);
  await visible(/准备预览|方案预览/);
  noLaunch();
  await previewAction('开始执行');
  await visible(/\[取消\]/);
  const scope = await readPages('start');
  for (const term of [revised.title, 'brief.md', 'fixture-reader', 'check.mjs', 'review.txt']) assert(scope.includes(term), term);
  noLaunch();
  await confirm('ordinary start', true);
  const running = () => ledger().states.find(s => s.object === revised.object);
  await wait('one live worker', () => provider.workers.length === 1 && running()?.executionAuthorization);
  const launched = running();
  assert.equal(launched.rootId, revised.rootId);
  assert.equal(launched.composite.record.ref, revised.ref);
  assert.equal(launched.composite.record.proposal.seats, 1);
  assert.equal(launched.sourceReceipt.preparation, revised.digest);
  assert(!launched.goal);
  const { attempts, states, decisions } = ledger();
  const starts = decisions.filter(d => d.scope.startsWith('launch:'));
  assert.equal(starts.length, 1);
  assert.equal(starts[0].scope, launched.executionAuthorization.scope);
  assert.equal(starts[0].consumed, 1);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].stopped, 0);
  assert.equal(states.filter(s => s.rootId).length, 1);
  console.log(JSON.stringify({ launched: revised.ref, root: launched.rootId, attempt: attempts[0].dispatch_id, goal: false }));
  await visible(/项目资料/);
  await key(esc);
  for (const [action, applied] of [['暂停派发', s => s.paused], ['恢复派发', s => !s.paused], ['取消工作流', s => s.stopped]]) {
    await status('dynamic', revised);
    const paused = action === '恢复派发';
    capture(`live worker before ${action}`);
    assert.match(screen().split('\n')[0], paused ? /运行中 0 · 等待 1/ : /运行中 1/);
    assert.match(screen().split('待预览')[0].split('\n').slice(1).join(''), paused ? /派发已暂停/ : /运行中/);
    assert(screen().includes(revised.title));
    assert(!screen().split('待预览')[0].includes(launched.rootId));
    assert.equal(provider.workers[0].destroyed, false);
    await select(revised.object);
    await visible(/工作流详情/);
    assert(screen().includes(launched.rootId));
    capture(`details before ${action}`);
    await key(enter);
    await select('运行控制');
    await select(action);
    await confirm(action, true);
    await wait(action, () => applied(running()));
    assert.equal(running().rootId, launched.rootId);
    if (!running().stopped) {
      assert.deepEqual(ledger().attempts, attempts);
      assert(!provider.workers[0].destroyed);
    }
    capture(`after ${action}`);
    await key(esc);
  }
  const stopEvidence = () => ({ attempt: ledger().attempts[0], responseDestroyed: provider.workers[0].destroyed,
    socketDestroyed: provider.workers[0].socket?.destroyed, workflowStopped: running().stopped });
  try {
    // A cancelled Runner does not prove whole-tree exit. Forge must retain the
    // attempt for observation, even when this particular script socket closes.
    await wait('cancellation reported without stop proof', () => ledger().attempts[0].observation_state === 'unknown');
    await wait('worker loopback closed', () => provider.workers[0].destroyed || provider.workers[0].socket?.destroyed);
    const { attempt } = stopEvidence();
    assert.equal(attempt.state, 'reported');
    assert.equal(attempt.stopped, 0);
    assert.equal(attempt.accepted, 0);
    assert.equal(attempt.claims_released, 0);
    assert.match(attempt.observation_reason, /cancelled|interrupted|did not resolve normally/);
  } finally { console.log(JSON.stringify(stopEvidence())); }
  assert.equal(ledger().attempts.length, 1);
  assert.deepEqual(ledger().states.filter(s => s.object !== revised.object), states.filter(s => s.object !== revised.object));
  await status('dynamic', revised);
  capture('cancelled status');
  assert.match(screen(), /派发已取消\s*·\s*停止待核实/);
  await key(esc);
}

try {
  const { networkLog, port } = await launch();
  for (const kind of process.argv.includes('--dynamic') ? [] : ['crew', 'swarm']) {
    await draft(kind, 'short');
    await draft(kind, 'new');
    const completed = await draft(kind, 'tab');
    await status(kind, completed);
    await key(esc);
    noLaunch();
  }
  await dynamicFlow();
  assert.equal(provider.requests.length, process.argv.includes('--dynamic') ? 8 : 20);
  assert.equal(provider.workers.length, 1);
  await command('/quit');
  await until(() => closed, 'Pi shutdown');
  assert.equal(child.exitCode, 0);
  provider.check();
  console.log(JSON.stringify({ requests: provider.requests, workers: provider.workers.length, loopback: assertLoopbackOnly(networkLog, port).length }));
} catch (e) {
  console.error(screen(), stderr, provider.requests);
  throw e;
} finally {
  if (!closed && child?.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
  provider.server.closeAllConnections();
  provider.server.close();
  terminal.dispose();
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
