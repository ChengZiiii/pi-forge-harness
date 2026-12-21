import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, countProviderRequests } from './hardened-env.mjs';

// Real Pi interactive TUI (xterm screen model) todo fixture:
// - persistent isolated session (never --no-session) with scripted provider
// - empty `/todos`, create/update/conflict widget progress, read-only `/todos`
// - overview coexistence without clearing the todo widget
// - restart into 60x24 narrow window, long list with hidden count and paging
// - completion withdraws only pi-forge-todos; branch recovery via same-file
//   ctx.navigateTree using the test-only /todo-goto command
// - provider call counts before/after read-only screens stay unchanged

const { Terminal } = xterm;
const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(here, '../../dist/index.js');
const providerExtension = path.join(here, 'todo-provider.js');
const probeExtension = path.join(here, 'todo-test-extension.js');
const root = mkdtempSync(path.join(here, '.tui-todos-'));
const agent = path.join(root, 'agent');
const work = path.join(root, 'work');
mkdirSync(agent, { recursive: true });
mkdirSync(work, { recursive: true });
const network = path.join(root, 'network.jsonl');
const providerLog = path.join(root, 'provider.jsonl');
const pipeShim = path.join(root, 'tui-pipe-fixture.cjs');
writeFileSync(pipeShim, `Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
process.stdout.columns = Number(process.env.TUI_COLS || 120);
process.stdout.rows = Number(process.env.TUI_ROWS || 40);
`);
const baseFs = createIsolatedEnv(root, {
  extra: {
    NODE_OPTIONS: ['network-guard.cjs'].map(f => `--require="${path.join(here, f).replaceAll('\\', '/')}"`).concat(`--require="${pipeShim.replaceAll('\\', '/')}"`).join(' '),
  },
});
const baseEnv = baseFs.env;
const versions = checkVersions(pi, baseEnv, path.join(root, 'coverage'));
const stages = [];
let child;
let raw = '';
let stderr = '';
let term;
let provider;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function log(file) {
  try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; }
}
function screenLines() {
  return new Promise(resolve => {
    term.write('', () => {
      const buffer = term.buffer.active;
      const lines = [];
      for (let i = 0; i < term.rows; i++) {
        lines.push((buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '').replace(/\s+$/, ''));
      }
      resolve(lines);
    });
  });
}
async function screenText() {
  await delay(60);
  return (await screenLines()).join('\n');
}
function send(data) {
  child.stdin.write(data);
  return delay(160);
}
async function waitFor(predicate, label, timeout = 25000) {
  const deadline = Date.now() + timeout;
  let last = '';
  while (Date.now() < deadline) {
    last = await screenText();
    if (typeof predicate === 'function' ? predicate(last) : typeof predicate === 'string' ? last.includes(predicate) : predicate.test(last)) return last;
    if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode} while waiting for ${label}: ${stderr}`);
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}\n--- screen ---\n${last}\n--- provider ---\n${log(providerLog)}`);
}
function visibleWidth(text) {
  let width = 0;
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}
function listSessionFiles() {
  const dir = path.join(root, 'sessions');
  const out = [];
  const walk = current => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.jsonl')) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}
function readEntries(file) {
  return log(file).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
function sessionPath() {
  const files = listSessionFiles();
  assert(files.length >= 1, 'expected a persistent session file in the isolated session dir');
  return files[files.length - 1];
}
function findEntryByToolCall(file, toolCallId) {
  const entries = readEntries(file);
  const found = entries.find(entry => entry.type === 'message' && entry.message?.role === 'toolResult' && entry.message?.toolCallId === toolCallId);
  assert(found, `toolResult entry ${toolCallId} not found in session`);
  return { entry: found, entries };
}

async function launch({ sessionId, scriptFile, cols, rows, phase, extraEnv = {} }) {
  const env = {
    ...baseEnv,
    TUI_COLS: String(cols),
    TUI_ROWS: String(rows),
    OFFLINE_SCRIPT_FILE: scriptFile,
    OFFLINE_TURN_FILE: `${scriptFile}.turns`,
    OFFLINE_PROVIDER_LOG: providerLog,
    ...extraEnv,
  };
  provider = providerLog;
  term = new Terminal({ cols, rows, allowProposedApi: true });
  const args = [
    '--session-id', sessionId, '--offline', '--approve',
    '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-script', '--model', 'script',
    '--extension', providerExtension, '--extension', probeExtension, '--extension', extension,
  ];
  const quoted = [pi, ...args].map(value => `"${String(value).replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
    cwd: work,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  child.stdout.on('data', chunk => { const text = chunk.toString(); raw += text; term.write(text); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  await waitFor(/offline-script|Script/i, `${phase} Pi TUI ready`);
  await delay(2500);
  stages.push(`${phase}-startup-${cols}x${rows}`);
}

async function stop({ graceful = true } = {}) {
  if (child?.pid && child.exitCode === null) {
    if (graceful) {
      try { child.stdin.write('/quit\r'); } catch { /* ignore */ }
      for (let i = 0; i < 60 && child.exitCode === null; i++) await delay(100);
    }
    if (child.exitCode === null) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      await delay(800);
    }
  }
  try { term?.dispose(); } catch { /* ignore */ }
  child = undefined;
  term = undefined;
}

function makeScript(groups, prefix) {
  const out = [];
  groups.forEach((calls, gi) => {
    out.push({ calls: calls.map((call, ci) => ({ id: `${prefix}-g${gi}-c${ci}`, name: 'todo', args: call })) });
    out.push({ text: `${prefix}-PHASE${gi}-DONE` });
  });
  return out;
}

try {
  const phase1Script = path.join(root, 'phase1-script.json');
  writeFileSync(phase1Script, JSON.stringify(makeScript([
    [
      { action: 'create', subject: '第一项任务：设计接口并保持中文标题足够长以便验证窄屏截断行为', status: 'pending', priority: 'high' },
      { action: 'create', subject: '第二项任务：实现逻辑', status: 'pending', priority: 'medium' },
    ],
    [
      { action: 'update', id: 1, status: 'in_progress', activeForm: '正在实现接口' },
      { action: 'get', id: 2 },
    ],
    [
      { action: 'update', id: 2, status: 'in_progress' },
    ],
  ], 'tui1')));

  await launch({ sessionId: 'tui-todo-main', scriptFile: phase1Script, cols: 120, rows: 40, phase: 'main' });
  assert.equal(countProviderRequests(providerLog), 0, 'startup must not call the scripted provider');

  // Empty /todos overlay is read-only and does not request a model turn.
  const emptyBefore = countProviderRequests(providerLog);
  await send('/todos\r');
  let screen = await waitFor(t => t.includes('Todo list is empty (0/0 completed).') && t.includes('Esc close'), 'empty /todos overlay');
  assert.match(screen, /1-1\/1/);
  await send('\u001b');
  await waitFor(t => !t.includes('Esc close'), 'close empty /todos overlay');
  assert.equal(countProviderRequests(providerLog), emptyBefore, '/todos must not call provider');
  stages.push('empty-todos-readonly-overlay');

  // Group 0: two sequential creates in one scripted turn.
  await send('fixture group 0\r');
  screen = await waitFor('tui1-PHASE0-DONE', 'group0 scripted turn');
  screen = await waitFor(t => t.includes('Todos: 0/2 completed') && t.includes('#1 [pending]') && t.includes('#2 [pending]') && t.includes('/todos'), 'widget after two creates');
  assert.match(screen, /第一项任务：设计接口并保持中文标题足够长/, `long subject missing:\n${screen}`);
  assert.match(screen, /第二项任务：实现逻辑/);
  assert.equal(countProviderRequests(providerLog), 2, 'group0 consumes two scripted provider turns');
  stages.push('create-two-widget-progress');

  // Group 1: #1 in progress with activeForm, #2 read keeps full snapshot.
  await send('fixture group 1\r');
  await waitFor('tui1-PHASE1-DONE', 'group1 scripted turn');
  screen = await waitFor(t => t.includes('Todos: 0/2 completed') && t.includes('#1 [in_progress]') && t.includes('(active: 正在实现接口)') && t.includes('#2 [pending]'), 'widget after in-progress update');
  assert.equal(countProviderRequests(providerLog), 4);
  stages.push('update-in-progress-activeform-widget');

  // Group 2: conflicting second in_progress must fail without changing widget.
  await send('fixture group 2\r');
  await waitFor('tui1-PHASE2-DONE', 'group2 conflict turn');
  screen = await waitFor(t => t.includes('Todos: 0/2 completed') && t.includes('#1 [in_progress]') && t.includes('#2 [pending]'), 'widget after conflict');
  assert(!screen.includes('#2 [in_progress]'), 'conflicting update must not show fake progress');
  assert.equal(countProviderRequests(providerLog), 6);
  stages.push('conflict-rejected-widget-unchanged');

  // /todos full table is read-only and scrolls within an overlay.
  const readBefore = countProviderRequests(providerLog);
  await send('/todos\r');
  screen = await waitFor(t => t.includes('Todo list (0/2 completed):') && t.includes('Esc close'), '/todos full table');
  assert.match(screen, /#1 \[in_progress, high\] 第一项任务.*\(active: 正在实现接口\)/);
  assert.match(screen, /#2 \[pending, medium\] 第二项任务：实现逻辑/);
  const readScreen = screen;
  await send('\u001b');
  await waitFor(t => !t.includes('Esc close'), 'close /todos overlay');
  assert.equal(countProviderRequests(providerLog), readBefore, '/todos read must not call provider');
  screen = await waitFor(t => t.includes('Todos: 0/2 completed'), 'widget still visible after /todos');
  stages.push('todos-full-readonly-overlay');

  // Overview category menu opens and cancels without clearing the todo widget.
  const menuBefore = countProviderRequests(providerLog);
  await send('/agents\r');
  screen = await waitFor(t => t.includes('Runs') && t.includes('Roles') && t.includes('Workflows') && t.includes('Settings & schedules') && t.includes('Health & diagnostics') && t.includes('Top widget'), 'overview select');
  await send('\u001b');
  screen = await waitFor(t => !t.includes('Runs') && t.includes('Todos: 0/2 completed') && t.includes('/todos'), 'widget after overview cancel');
  assert.equal(countProviderRequests(providerLog), menuBefore, 'overview open/cancel must not call provider');
  stages.push('overview-cancel-keeps-todo-widget');

  await stop();

  // ---- Narrow restart: restore widget, add 25 long tasks, page and complete all ----
  const creates25 = [];
  for (let i = 1; i <= 25; i++) {
    creates25.push({
      action: 'create',
      subject: `窄屏长任务${i}：中文标题用于验证多字节宽度截断与分页完整性`,
      status: 'pending',
      priority: i % 3 === 0 ? 'high' : i % 3 === 1 ? 'medium' : 'low',
    });
  }
  const completeAll = [];
  for (let id = 1; id <= 27; id++) completeAll.push({ action: 'update', id, status: 'completed' });
  const phase2Script = path.join(root, 'phase2-script.json');
  writeFileSync(phase2Script, JSON.stringify(makeScript([
    creates25,
    completeAll,
  ], 'tui2')));

  await launch({ sessionId: 'tui-todo-main', scriptFile: phase2Script, cols: 60, rows: 24, phase: 'narrow' });
  screen = await waitFor(t => t.includes('Todos: 0/2 completed') && t.includes('/todos') && t.includes('#1 [in_progress]'), 'narrow restored widget');
  // Narrow rendering stays inside 60 columns and never emits replacement chars.
  for (const line of screen.split('\n')) {
    assert(visibleWidth(line) <= 60, `narrow line exceeds 60 columns (${visibleWidth(line)}): ${line}`);
  }
  assert(!screen.includes('\uFFFD'), 'replacement character in narrow restored screen');
  stages.push('restart-restores-widget-narrow-60x24');

  const narrowBefore = countProviderRequests(providerLog);
  await send('fixture narrow creates\r');
  await waitFor('tui2-PHASE0-DONE', 'narrow long list turn', 40000);
  screen = await waitFor(t => t.includes('Todos: 0/27 completed') && t.includes('... 24 more') && t.includes('/todos'), 'narrow long-list widget');
  assert.match(screen, /#1 \[in_progress\]/, 'in-progress task should sort first in widget');
  assert(!/\uFFFD/.test(screen), 'replacement character in narrow long-list widget');
  for (const line of screen.split('\n')) {
    assert(visibleWidth(line) <= 60, `narrow long-list line exceeds 60 columns (${visibleWidth(line)}): ${line}`);
  }
  assert.equal(countProviderRequests(providerLog), narrowBefore + 2);
  stages.push('narrow-hidden-count-and-truncation');

  const pageBefore = countProviderRequests(providerLog);
  await send('/todos\r');
  screen = await waitFor(t => t.includes('Todo list (0/27 completed):') && t.includes('Esc close'), 'narrow /todos first page');
  assert.match(screen, /1-23\/28/);
  assert.match(screen, /#1 \[in_progress, high\]/);
  assert(!screen.includes('#25 [pending'), 'first page should not include tail task');
  assert(!screen.includes('\uFFFD'), 'replacement character in narrow /todos page');
  await send('\u001b[6~'); // PgDn
  screen = await waitFor(t => /6-28\/28/.test(t) && t.includes('Esc close'), 'narrow /todos last page');
  assert.match(screen, /#25 \[pending/);
  assert.match(screen, /#27 \[pending/);
  assert.equal(countProviderRequests(providerLog), pageBefore, 'narrow /todos paging must not call provider');
  await send('\u001b');
  await waitFor(t => !t.includes('Esc close') && t.includes('Todos: 0/27 completed'), 'close narrow /todos overlay');
  stages.push('narrow-todos-paging-full-table');

  // Complete all 27 tasks: widget withdraws, history remains readable.
  await send('fixture complete all\r');
  await waitFor('tui2-PHASE1-DONE', 'complete-all turn', 40000);
  await waitFor(t => !t.includes('Todos:') && !t.includes('/todos'), 'widget withdrawn after all completed');
  const doneBefore = countProviderRequests(providerLog);
  await send('/todos\r');
  screen = await waitFor(t => t.includes('Todo list (27/27 completed):') && t.includes('Esc close'), 'all-completed /todos history');
  assert.match(screen, /#1 \[completed, high\]/);
  await send('\u001b');
  await waitFor(t => !t.includes('Esc close') && !t.includes('Todos:'), 'close all-completed overlay');
  assert.equal(countProviderRequests(providerLog), doneBefore);
  stages.push('all-completed-withdraw-widget-history-readable');

  // Same-file branch restore: jump to the first create result, widget returns
  // with only task #1; then jump back to the original leaf and widget hides again.
  const sessionFile = sessionPath();
  const firstCreate = findEntryByToolCall(sessionFile, 'tui1-g0-c0').entry;
  const entriesBefore = readEntries(sessionFile);
  const originalLeafId = entriesBefore[entriesBefore.length - 1].id;
  assert(firstCreate.id && originalLeafId, 'missing session entry ids');
  await send(`/todo-goto ${firstCreate.id}\r`);
  screen = await waitFor(t => t.includes('Todos: 0/1 completed') && t.includes('#1 [pending]') && t.includes('/todos'), 'branch widget after navigate to first create');
  assert(!screen.includes('#2 [pending]'), 'branch view must not include task 2');
  await send('/todos\r');
  screen = await waitFor(t => t.includes('Todo list (0/1 completed):') && t.includes('Esc close'), 'branch /todos table');
  assert.match(screen, /#1 \[pending, high\]/);
  assert(!screen.includes('#2 '), 'branch /todos must not leak sibling task');
  await send('\u001b');
  await waitFor(t => !t.includes('Esc close'), 'close branch /todos overlay');
  stages.push('same-file-branch-restore-widget');

  await send(`/todo-goto ${originalLeafId}\r`);
  await waitFor(t => !t.includes('Todos:') && !t.includes('/todos'), 'widget hidden again on original all-completed leaf', 20000);
  await send('/todos\r');
  screen = await waitFor(t => t.includes('Todo list (27/27 completed):') && t.includes('Esc close'), 'original leaf /todos after branch return');
  await send('\u001b');
  await waitFor(t => !t.includes('Esc close') && !t.includes('Todos:'), 'close original leaf overlay');
  stages.push('branch-return-restores-original-leaf');

  assert.deepEqual(readJsonl(network), [], 'network guard must record zero outbound attempts');
  assert.equal(log(providerLog).trim().split('\n').filter(Boolean).length, 10, 'scripted provider turns exactly match fixture groups');
  stages.push('zero-network-scripted-provider-only');

  console.log(JSON.stringify({
    versions,
    entry: extension,
    stages,
    providerTurns: countProviderRequests(providerLog),
    blockedOutboundAttempts: 0,
    narrow: { cols: 60, rows: 24, longTasks: 27 },
    readOnlyChecks: { emptyTodos: true, fullTodos: true, overviewCancelKeepsWidget: true },
    evidence: 'Real Pi TUI todo fixture: persistent session, widget progress/hidden count, read-only /todos overlay with paging, overview cancellation preserves widget, restart restores branch, all-completed withdraws widget, same-file branch navigateTree restores history.',
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    stages,
    screen: term ? (await screenLines().catch(() => [])).join('\n') : '',
    rawTail: raw.slice(-6000),
    stderr,
    network: log(network),
    provider: log(providerLog),
  }, null, 2));
  await stop({ graceful: false });
  throw error;
} finally {
  await stop({ graceful: false });
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}
