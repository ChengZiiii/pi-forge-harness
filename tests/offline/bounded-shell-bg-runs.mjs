import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs';

// Independent real-Pi-RPC acceptance driver for the /agents → Runs →
// Background commands management UI (tasks 5.3/6.6, candidate5):
//
//  1. A long foreground-started background build (`npm run build`, approved
//     through the real confirm dialog) must journal START exactly once (one
//     PID, one process) and keep writing 100ms TICK rows while running.
//  2. Via a real `/agents` prompt in RPC mode, walk the actual extension
//     menus: overview → Runs → Background commands → task row →
//     "View output & status" (captures the read-only editor payload) →
//     "Stop task" (one "Stop requested..." notice) → poll "View output &
//     status" until the task reports stopped → Back all the way out.
//  3. After the real stop settles: TICK must not grow any further (two
//     spaced samples), the build helper must never reach its natural DONE
//     row, the completion notification must fire exactly once, and the
//     scripted provider must receive no new model requests (menus, stop and
//     notification must not wake the model).
//
// This file is self-contained on purpose: it does not modify or depend on
// changes to bounded-shell-lib / the other drivers. Its fixture lives in its
// own mkdtemp root; the long build helper self-stops at 60s so a failed run
// can never leave a permanent process (no blind PID kills here).
//
// Run (defaults to candidate5; override with PI_FORGE_DIST):
//   node tests/offline/bounded-shell-bg-runs.mjs

const pi = defaultPi;
const extension = path.resolve(offlineDir, process.env.PI_FORGE_DIST || '../../archive/2026-12-21-shell/candidate5/dist/index.js');
const root = mkdtempSync(path.join(offlineDir, '.bounded-shell-bg-runs-'));
const work = path.join(root, 'work');
const evidenceDir = path.join(root, 'evidence');
mkdirSync(work, { recursive: true });
mkdirSync(evidenceDir, { recursive: true });
const bgLog = path.join(evidenceDir, 'build-long.log');
const WORK_WINDOWS = work; // exact cwd string the confirm/details UI must disclose

const BUILD_LONG = `
import { appendFileSync } from 'node:fs';
const [log, secondsArg] = process.argv.slice(2);
const logFile = log || 'build-long.log';
// Self-stop ceiling so a failed driver run leaves no permanent leaf process.
const seconds = Math.min(Math.max(Number(secondsArg) || 60, 5), 600);
const pid = process.pid;
const startedAt = Date.now();
try { appendFileSync(logFile, 'START ' + pid + ' ' + startedAt + '\\n'); } catch {}
console.log('BG_START ' + pid);
let tick = 0;
const timer = setInterval(() => {
  tick++;
  try { appendFileSync(logFile, 'TICK ' + pid + ' ' + Date.now() + ' ' + tick + '\\n'); } catch {}
  if (tick % 5 === 0) console.log('BG_PROGRESS ' + tick + ' ' + (Date.now() - startedAt) + 'ms');
}, 100);
setTimeout(() => {
  clearInterval(timer);
  try { appendFileSync(logFile, 'DONE ' + pid + ' ' + Date.now() + '\\n'); } catch {}
  console.log('BG_DONE');
  process.exit(0);
}, seconds * 1000);
`;

function writeFixture() {
  const helpers = path.join(work, 'helpers');
  mkdirSync(helpers, { recursive: true });
  writeFileSync(path.join(helpers, 'build-long.mjs'), BUILD_LONG, 'utf8');
  // Model-facing command stays `npm run build`; the scenario fixture maps it
  // to the long build helper with a forward-slash log path (safe in cmd.exe).
  const script = `node helpers/build-long.mjs "${bgLog.replaceAll('\\', '/')}" 60`;
  writeFileSync(path.join(work, 'package.json'), JSON.stringify({
    name: 'bg-runs-fixture',
    private: true,
    scripts: { build: script },
  }, null, 2), 'utf8');
}
writeFixture();

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function readRows(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (!['START', 'TICK', 'DONE', 'HARDSTOP'].includes(parts[0])) continue;
    rows.push({ kind: parts[0], pid: Number(parts[1]) || 0, ts: Number(parts[2]) || 0, raw: trimmed });
  }
  return rows;
}

// ---- scripted loopback provider (main session only) -----------------------
const providerRequests = [];
let failure;

function sse(res, id, payload) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...payload }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: payload.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function toolCall(name, args, id) {
  return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}
function textReply(text) { return { content: text }; }
function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
  return '';
}
function lastUserText(messages) {
  const users = (messages || []).filter(message => message.role === 'user');
  return messageText(users.at(-1));
}
function activeToolResults(messages) {
  let lastUser = -1;
  for (let i = 0; i < (messages || []).length; i++) if (messages[i].role === 'user') lastUser = i;
  return (messages || []).slice(lastUser + 1).filter(message => message.role === 'tool' || message.role === 'toolResult');
}

const server = createServer(async (req, res) => {
  try {
    if (req.method !== 'POST' || !/\/chat\/completions\/?$/.test(req.url || '')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body || '{}');
    const messages = request.messages || [];
    const user = lastUserText(messages);
    const toolCount = activeToolResults(messages).length;
    providerRequests.push({ n: providerRequests.length + 1, at: Date.now(), toolCount, userPreview: user.slice(0, 120) });
    const id = `bgreq-${providerRequests.length}`;
    let reply;
    if (user.includes('START_LONG_BUILD')) {
      // First turn requests the long background build; second turn (after the
      // background receipt) just closes the foreground turn.
      reply = toolCount === 0
        ? toolCall('bash', { command: 'npm run build', run_in_background: true }, 'bg-main-0')
        : textReply('START_LONG_BUILD requested; waiting for operator stop via /agents.');
    } else {
      // Any other model request is unexpected in this scenario; answer so the
      // run cannot hang, and the request counter exposes the violation.
      reply = textReply('UNEXPECTED_PROVIDER_REQUEST');
    }
    sse(res, id, reply);
  } catch (error) {
    failure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// npm's update notifier opens a socket on `npm run`; keep npm offline so the
// loopback-only network assertion measures only the provider traffic.
const fsState = createIsolatedEnv(root, {
  port,
  extra: {
    OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe'),
    NO_UPDATE_NOTIFIER: '1',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    NPM_CONFIG_OFFLINE: 'true',
  },
});
const env = fsState.env;
const agent = fsState.agent;
writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({
  providers: {
    'offline-script': {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: 'openai-completions',
      apiKey: 'fixture-only',
      models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }],
    },
  },
}));
const versions = checkVersions(pi, env, path.join(root, 'coverage'));

const summary = { confirm: {}, menus: {}, view: {}, stop: {}, notifications: {}, requests: {}, ticks: {} };
let proc;
const confirmsSeen = [];
const notifies = [];
const selectLog = [];
const editorLog = [];
const answeredSelects = new Set();
let confirmPolicy = 'allow';

function toolResultTexts(records, from = 0) {
  return records.slice(from)
    .filter(e => e.type === 'message_end' && e.message?.role === 'toolResult')
    .map(e => messageText(e.message))
    .filter(Boolean);
}

async function waitUntil(cond, label, { timeout = 20000, interval = 25 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = cond();
    if (value) return value;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${label} (selects=${JSON.stringify(selectLog.map(s => ({ title: String(s.title).split('\n')[0], answered: answeredSelects.has(s.id) })))} notifies=${JSON.stringify(notifies.map(n => n.message.slice(0, 120)))})`);
    }
    await sleep(interval);
  }
}
function takeSelect(label, timeout = 15000) {
  return waitUntil(() => selectLog.find(e => !answeredSelects.has(e.id)), `select: ${label}`, { timeout });
}
function answerSelect(ev, value) {
  assert(ev && !answeredSelects.has(ev.id), `select already answered: ${JSON.stringify(ev)}`);
  answeredSelects.add(ev.id);
  ev.answer = value === undefined ? '<cancelled>' : value;
  proc.respond(ev, value === undefined ? { cancelled: true } : { value });
  return ev;
}
function takeEditor(label, timeout = 15000) {
  return waitUntil(() => editorLog.find(e => !e.answered), `editor: ${label}`, { timeout });
}
function closeEditor(ev) {
  assert(ev && !ev.answered, 'editor already answered');
  ev.answered = true;
  proc.respond(ev, { cancelled: true });
  return ev;
}
function traceSelect(ev) {
  return { id: ev.id, title: ev.title, options: [...(ev.options ?? [])], answer: ev.answer ?? null };
}

try {
  proc = spawnPiRpc({
    pi,
    args: [
      '--mode', 'rpc', '--session-id', 'bounded-shell-bg-runs', '--offline', '--approve',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
      '--tools', 'read,bash,grep,find,todo',
      '--provider', 'offline-script', '--model', 'script', '--extension', extension,
    ],
    cwd: work,
    env,
    label: 'bounded-shell-bg-runs',
    onEvent(event) {
      if (event.type !== 'extension_ui_request') return;
      if (event.method === 'confirm') {
        confirmsSeen.push({ id: event.id, title: event.title, message: event.message, policy: confirmPolicy, at: Date.now() });
        try { proc.respond(event, { confirmed: confirmPolicy === 'allow' }); } catch { /* best effort */ }
      } else if (event.method === 'notify') {
        notifies.push({ id: event.id, message: String(event.message ?? ''), notifyType: event.notifyType, at: Date.now() });
      } else if (event.method === 'select') {
        selectLog.push({ id: event.id, title: String(event.title ?? ''), options: [...(event.options ?? [])], at: Date.now() });
      } else if (event.method === 'editor') {
        editorLog.push({ id: event.id, title: String(event.title ?? ''), prefill: String(event.prefill ?? event.text ?? ''), at: Date.now(), answered: false });
      } else if (event.method === 'input') {
        try { proc.respond(event, { cancelled: true }); } catch { /* best effort */ }
      }
    },
  });

  // ---- 1. start the long background build through the real confirm dialog ----
  const startRecord = proc.records.length;
  proc.send({ id: 'start-bg', type: 'prompt', message: 'START_LONG_BUILD run the long build in background' });
  const startResp = await proc.waitRecordFrom(startRecord, e => e.type === 'response' && e.id === 'start-bg', 'start prompt response', { timeout: 30000 });
  assert.equal(startResp.success, true, `start prompt failed: ${JSON.stringify(startResp)}`);
  await proc.waitRecordFrom(startRecord, e => e.type === 'agent_settled', 'agent_settled after start', { timeout: 60000 });

  assert.equal(confirmsSeen.length, 1, `expected exactly one background confirm: ${JSON.stringify(confirmsSeen.map(c => c.title))}`);
  const startConfirm = confirmsSeen[0];
  assert(/background/i.test(startConfirm.title), `confirm title: ${JSON.stringify(startConfirm.title)}`);
  for (const expected of [
    'Command: npm run build',
    `Directory: ${WORK_WINDOWS}`,
    'Initiator: Main session',
    'Call: bg-main-0',
  ]) {
    assert(startConfirm.message.includes(expected), `start confirm dialog missing ${JSON.stringify(expected)}: ${JSON.stringify(startConfirm.message)}`);
  }
  assert(/Budget: \d+(?:\.\d+)?s/.test(startConfirm.message), `start confirm missing budget: ${JSON.stringify(startConfirm.message)}`);
  summary.confirm = { title: startConfirm.title, message: startConfirm.message };

  const startToolTexts = toolResultTexts(proc.records, startRecord);
  const receiptText = startToolTexts.find(text => /^bg-/.test(text.trim()));
  assert(receiptText, `background receipt not found in tool results: ${JSON.stringify(startToolTexts.map(t => t.slice(0, 200)))}`);
  const taskId = receiptText.trim().split(/\s+/)[0];
  assert.match(taskId, /^bg-bg-main-0-[0-9a-f]{8}$/, `unexpected task id: ${JSON.stringify(taskId)} (receipt ${JSON.stringify(receiptText.slice(0, 200))})`);

  // START exactly once (one process), then real progress via TICK rows.
  await waitUntil(() => readRows(bgLog).some(r => r.kind === 'START'), 'background build START row', { timeout: 20000 });
  await waitUntil(() => readRows(bgLog).filter(r => r.kind === 'TICK').length >= 8, 'background build TICK progress', { timeout: 20000 });
  const rowsBeforeMenu = readRows(bgLog);
  const startsBeforeMenu = rowsBeforeMenu.filter(r => r.kind === 'START');
  assert.equal(startsBeforeMenu.length, 1, `background build must START exactly once: ${JSON.stringify(startsBeforeMenu)}`);
  assert.equal(new Set(startsBeforeMenu.map(r => r.pid)).size, 1, 'START must bind one PID');
  assert(!rowsBeforeMenu.some(r => r.kind === 'DONE' || r.kind === 'HARDSTOP'), 'long build ended before the /agents stop flow');

  const requestsBeforeMenus = providerRequests.length;
  assert(requestsBeforeMenus >= 2, `expected at least tool-call + closing turns, got ${requestsBeforeMenus}: ${JSON.stringify(providerRequests)}`);

  // ---- 2. real /agents menu interaction in RPC mode --------------------------
  proc.send({ id: 'agents-open', type: 'prompt', message: '/agents' });

  const overviewSelect = await takeSelect('overview');
  assert(/^Pi Forge/.test(overviewSelect.title), `overview title: ${JSON.stringify(overviewSelect.title)}`);
  assert(overviewSelect.options.includes('Runs'), `overview options: ${JSON.stringify(overviewSelect.options)}`);
  answerSelect(overviewSelect, 'Runs');

  const runsSelect = await takeSelect('Runs menu');
  assert.match(runsSelect.title, /^Runs\n/, `runs menu title: ${JSON.stringify(runsSelect.title)}`);
  assert(runsSelect.options.includes('Background commands'), `runs menu options: ${JSON.stringify(runsSelect.options)}`);
  answerSelect(runsSelect, 'Background commands');

  const bgMenu = await takeSelect('Background commands list');
  assert.match(bgMenu.title, /^Background commands\n/, `background list title: ${JSON.stringify(bgMenu.title)}`);
  const bgRows = bgMenu.options.filter(o => o !== 'Back');
  assert.equal(bgRows.length, 1, `expected exactly one owned background row: ${JSON.stringify(bgMenu.options)}`);
  const runningRow = bgRows[0];
  assert(runningRow.startsWith(`#${taskId} · `), `row is not bound to task ${taskId}: ${JSON.stringify(runningRow)}`);
  assert(runningRow.includes('npm run build'), `row command summary: ${JSON.stringify(runningRow)}`);
  assert(/ · running$/.test(runningRow), `row must show running status: ${JSON.stringify(runningRow)}`);
  answerSelect(bgMenu, runningRow);
  summary.menus.listTitle = bgMenu.title;
  summary.menus.runningRow = runningRow;

  const taskMenu = await takeSelect('Background task menu');
  assert(taskMenu.title.startsWith(`Background task #${taskId}`), `task menu title: ${JSON.stringify(taskMenu.title)}`);
  assert.deepEqual(taskMenu.options, ['View output & status', 'Stop task', 'Back'], `task menu options: ${JSON.stringify(taskMenu.options)}`);
  answerSelect(taskMenu, 'View output & status');

  const viewEditor = await takeEditor('running details');
  assert.equal(viewEditor.title, `Background task #${taskId}`, `view editor title: ${JSON.stringify(viewEditor.title)}`);
  const runningDetails = viewEditor.prefill;
  // The management UI renders the task directory relative to the session
  // cwd (here the build starts in `work`), so it must show `.`.
  for (const expected of [
    `Task: #${taskId}`,
    'Command: npm run build',
    'Directory: .',
    'Initiator: Main session',
  ]) {
    assert(runningDetails.includes(expected), `running details missing ${JSON.stringify(expected)}: ${JSON.stringify(runningDetails.slice(0, 600))}`);
  }
  assert(/^Status: running$/m.test(runningDetails), `running details status line: ${JSON.stringify(runningDetails.slice(0, 300))}`);
  assert(/Output summary \(last \d+ line\(s\), bounded\):/.test(runningDetails), `bounded output header missing: ${JSON.stringify(runningDetails.slice(0, 600))}`);
  assert(/BG_(?:START|PROGRESS)/.test(runningDetails), `bounded output tail has no build lines: ${JSON.stringify(runningDetails.slice(0, 800))}`);
  closeEditor(viewEditor);
  summary.view.running = runningDetails;

  const taskMenuBeforeStop = await takeSelect('task menu before stop');
  assert(taskMenuBeforeStop.title.startsWith(`Background task #${taskId}`), `task menu (2) title: ${JSON.stringify(taskMenuBeforeStop.title)}`);
  answerSelect(taskMenuBeforeStop, 'Stop task');

  const stopNotice = await waitUntil(
    () => notifies.find(n => n.message === `Stop requested for background task #${taskId}; waiting for observed root exit. This does not claim all descendants stopped.`),
    'stop requested notification',
    { timeout: 15000 },
  );
  const cannotStop = notifies.find(n => n.message.startsWith('Cannot stop background task'));
  assert(!cannotStop, `stop was refused: ${JSON.stringify(cannotStop)}`);

  // Poll the real UI (View output & status) until the stopped state is
  // verified there; stop settles asynchronously after the request notice.
  let stoppedDetails = '';
  let pollCount = 0;
  for (;;) {
    const menu = await takeSelect('task menu after stop');
    assert(menu.title.startsWith(`Background task #${taskId}`), `unexpected menu while waiting for stop: ${JSON.stringify(menu.title)}`);
    answerSelect(menu, 'View output & status');
    const ed = await takeEditor('details after stop');
    if (/^Status: stopped\b/m.test(ed.prefill)) {
      stoppedDetails = ed.prefill;
      closeEditor(ed);
      break;
    }
    closeEditor(ed);
    pollCount++;
    assert(pollCount < 60, `task never reached stopped in the UI: last=${JSON.stringify(ed.prefill.slice(0, 400))}`);
    await sleep(150);
  }
  assert(stoppedDetails.includes('Reason: stopped by user'), `stopped details reason: ${JSON.stringify(stoppedDetails.slice(0, 400))}`);
  assert(!/Stop was not confirmed/.test(stoppedDetails), `stopped details still report unconfirmed stop: ${JSON.stringify(stoppedDetails)}`);

  // ---- 3. real stop verification: TICK must stay frozen ---------------------
  const ticksAtStop = readRows(bgLog).filter(r => r.kind === 'TICK').length;
  await sleep(1500);
  const ticksAfter1 = readRows(bgLog).filter(r => r.kind === 'TICK').length;
  await sleep(1500);
  const ticksAfter2 = readRows(bgLog).filter(r => r.kind === 'TICK').length;
  assert.equal(ticksAfter1, ticksAtStop, `TICK grew after observed stop: ${ticksAtStop} -> ${ticksAfter1}`);
  assert.equal(ticksAfter2, ticksAfter1, `TICK grew after observed stop: ${ticksAfter1} -> ${ticksAfter2}`);
  const rowsAfterStop = readRows(bgLog);
  assert(!rowsAfterStop.some(r => r.kind === 'DONE'), 'build helper reached its natural DONE row — stop did not terminate it');
  assert(!rowsAfterStop.some(r => r.kind === 'HARDSTOP'), 'build helper hit its own hard stop');
  assert.equal(rowsAfterStop.filter(r => r.kind === 'START').length, 1, 'START count changed during stop flow');
  summary.ticks = { atStop: ticksAtStop, after1: ticksAfter1, after2: ticksAfter2, rows: rowsAfterStop.length, done: false };
  summary.stop = { notice: stopNotice.message, noticeAt: stopNotice.at, stoppedRow: pollCount, details: stoppedDetails };
  summary.view.stopped = stoppedDetails;

  // Leave the management menus through the real Back path.
  const taskMenuLeave = await takeSelect('task menu to leave');
  assert(taskMenuLeave.title.startsWith(`Background task #${taskId}`), `task menu (leave) title: ${JSON.stringify(taskMenuLeave.title)}`);
  assert(/stopped/.test(taskMenuLeave.title), `task menu title must show stopped: ${JSON.stringify(taskMenuLeave.title)}`);
  answerSelect(taskMenuLeave, 'Back');

  const bgMenuAfter = await takeSelect('Background commands after stop');
  assert.match(bgMenuAfter.title, /^Background commands\n/, `background list (after) title: ${JSON.stringify(bgMenuAfter.title)}`);
  const rowsAfterMenu = bgMenuAfter.options.filter(o => o !== 'Back');
  assert.equal(rowsAfterMenu.length, 1, `row count after stop: ${JSON.stringify(bgMenuAfter.options)}`);
  assert(rowsAfterMenu[0].startsWith(`#${taskId} · `), `row after stop id: ${JSON.stringify(rowsAfterMenu[0])}`);
  assert(/ · stopped/.test(rowsAfterMenu[0]), `row after stop must show stopped: ${JSON.stringify(rowsAfterMenu[0])}`);
  answerSelect(bgMenuAfter, 'Back');
  summary.menus.stoppedRow = rowsAfterMenu[0];

  const runsAfter = await takeSelect('Runs menu return');
  assert.match(runsAfter.title, /^Runs\n/, `runs menu return title: ${JSON.stringify(runsAfter.title)}`);
  answerSelect(runsAfter, 'Back');

  const overviewAfter = await takeSelect('overview return');
  assert(/^Pi Forge/.test(overviewAfter.title), `overview return title: ${JSON.stringify(overviewAfter.title)}`);
  answerSelect(overviewAfter, undefined); // cancel ends /agents

  await sleep(200);
  assert(!selectLog.some(s => !answeredSelects.has(s.id)), `pending select left after /agents exit: ${JSON.stringify(selectLog.filter(s => !answeredSelects.has(s.id)))}`);

  // ---- 4. completion notification exactly once, no extra model requests -----
  const finishedNotices = () => notifies.filter(n => n.message.startsWith(`Background task #${taskId} finished`));
  await waitUntil(() => finishedNotices().length >= 1, 'completion notification', { timeout: 15000 });
  await sleep(1500);
  const finished = finishedNotices();
  assert.equal(finished.length, 1, `completion notification must fire exactly once: ${JSON.stringify(finished.map(n => n.message))}`);
  assert(/\(stopped/.test(finished[0].message), `completion notification status: ${JSON.stringify(finished[0].message)}`);
  assert(finished[0].message.includes('View via /agents → Runs → Background commands.'), `completion notification guidance: ${JSON.stringify(finished[0].message)}`);
  const stopNotices = notifies.filter(n => n.message === `Stop requested for background task #${taskId}; waiting for observed root exit. This does not claim all descendants stopped.`);
  assert.equal(stopNotices.length, 1, `stop-request notice must appear once: ${JSON.stringify(stopNotices.map(n => n.message))}`);
  const allFinishedLike = notifies.filter(n => /finished/i.test(n.message));
  assert.equal(allFinishedLike.length, 1, `unexpected extra completion notifications: ${JSON.stringify(allFinishedLike.map(n => n.message))}`);
  summary.notifications = { total: notifies.length, all: notifies.map(n => ({ message: n.message, type: n.notifyType, at: n.at })), completionCount: finished.length, stopRequestCount: stopNotices.length };

  const requestsAfterAll = providerRequests.length;
  assert.equal(requestsAfterAll, requestsBeforeMenus, `menu/stop/notification flow must not trigger model requests: before=${requestsBeforeMenus} after=${requestsAfterAll} ${JSON.stringify(providerRequests.map(r => r.userPreview))}`);
  summary.requests = { beforeMenus: requestsBeforeMenus, afterAll: requestsAfterAll, list: providerRequests.map(r => ({ n: r.n, toolCount: r.toolCount, userPreview: r.userPreview })) };

  // ---- exit hygiene ----------------------------------------------------------
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `main exit ${exitCode}: ${proc.stderr()}`);
  const outbound = assertLoopbackOnly(path.join(root, 'network.jsonl'), port);
  assert(outbound.length > 0, 'loopback provider traffic must be recorded');
  assertZeroRealTokens(proc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message));

  // TICK must still be frozen after the host exited as well.
  await sleep(300);
  assert.equal(readRows(bgLog).filter(r => r.kind === 'TICK').length, ticksAfter2, 'TICK grew after host exit');

  summary.task = { id: taskId, receiptText: receiptText.trim(), callId: 'bg-main-0' };
  summary.menus.trace = selectLog.map(traceSelect);
  summary.editors = editorLog.map(e => ({ title: e.title, prefill: e.prefill }));
  summary.network = { loopbackRequests: outbound.length };
  summary.observe = [];

  console.log(JSON.stringify({
    versions,
    entry: extension,
    task: summary.task,
    confirm: summary.confirm,
    menus: summary.menus,
    view: summary.view,
    stop: summary.stop,
    ticks: summary.ticks,
    notifications: summary.notifications,
    requests: summary.requests,
    network: summary.network,
    observe: [],
    realInference: 0,
    outboundAttempts: 0,
  }, null, 2));
  console.log('DRIVER_OK bounded-shell-bg-runs observe=0');
} catch (error) {
  console.error(error.stack || String(error));
  console.error(JSON.stringify({
    observe: [],
    root,
    failure: String(failure || ''),
    confirms: confirmsSeen.map(c => ({ title: c.title, message: c.message })),
    selects: selectLog.map(s => ({ title: s.title, options: s.options, answer: s.answer ?? null })),
    editors: editorLog.map(e => ({ title: e.title, prefill: e.prefill.slice(0, 1200) })),
    notifies: notifies.map(n => ({ message: n.message, type: n.notifyType })),
    providerRequests: providerRequests.map(r => ({ n: r.n, toolCount: r.toolCount, userPreview: r.userPreview })),
    tickRows: readRows(bgLog).slice(0, 12),
    tickRowCount: readRows(bgLog).length,
    recent: proc?.records?.slice(-15),
    stderr: proc?.stderr?.(),
  }, null, 2));
  process.exitCode = 1;
} finally {
  try { await proc?.stop?.(); } catch { /* best effort */ }
  await new Promise(resolve => server.close(resolve));
  // Keep the temp root on failure (raw evidence); clean it on success.
  if (!process.exitCode) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  } else {
    console.error(`bounded-shell-bg-runs evidence kept at ${root}`);
  }
  // No blind kill: the long build helper self-stops at its own 60s ceiling.
}
