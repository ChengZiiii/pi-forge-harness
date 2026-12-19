import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertZeroRealTokens, countProviderRequests } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc, until } from './rpc-harness.mjs';

// Real Pi 1.10.0 RPC acceptance for the Forge todo tool and /todos viewer.
// Uses persistent isolated sessions (never --no-session on the main fixture),
// explicit toolCallIds, and separate scripted traffic for prep-like actions.
// Validates tool events + session JSONL + widget frames across create/update/
// conflict/handoff/delete/clear/id-reuse, fork/switch, same-file navigateTree,
// compaction, process restart, 100-item bounds, nested-call rejection, and
// print/json behavior.

const pi = defaultPi;
const extension = path.resolve(offlineDir, '../../dist/index.js');
const providerExtension = path.join(offlineDir, 'todo-provider.js');
const probeExtension = path.join(offlineDir, 'todo-test-extension.js');
const root = mkdtempSync(path.join(offlineDir, '.todo-rpc-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
const networkLog = path.join(root, 'network.jsonl');

function makeScript(groups, prefix, extraTextTurns = []) {
  const out = [];
  groups.forEach((calls, gi) => {
    if (calls === null) {
      out.push({ text: extraTextTurns.shift() ?? `fixture ${prefix} ${gi}` });
      return;
    }
    out.push({
      calls: calls.map((call, ci) => ({
        id: `${prefix}-g${gi}-c${ci}`,
        name: call.name,
        args: call.args,
      })),
    });
    out.push({ text: `fixture ${prefix} step ${gi} complete` });
  });
  return out;
}

function readSessionEntries(file) {
  const text = readFileSync(file, 'utf8').trim();
  if (!text) return [];
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function messageEntries(entries) {
  return entries.filter(entry => entry.type === 'message');
}

function todoToolResultEntries(entries) {
  return messageEntries(entries).filter(entry =>
    entry.message?.role === 'toolResult' && entry.message?.toolName === 'todo');
}

function hasAssistantAncestor(entries, resultEntry, toolCallId, expectedArgs) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  let current = resultEntry;
  let sawAssistant = false;
  while (current) {
    if (current.type === 'message' && current.message?.role === 'assistant' && Array.isArray(current.message.content)) {
      const call = current.message.content.find(part => part.type === 'toolCall' && part.id === toolCallId);
      if (call) {
        assert.equal(call.name, 'todo');
        if (expectedArgs) assert.deepEqual(call.arguments, expectedArgs);
        sawAssistant = true;
        break;
      }
    }
    if (!current.parentId) break;
    current = byId.get(current.parentId);
  }
  return sawAssistant;
}

function validateTodoSnapshotDetails(details, { action, params } = {}) {
  assert.equal(details?.source, 'pi-forge');
  assert.equal(details?.version, 1);
  assert(typeof details.action === 'string');
  if (action) assert.equal(details.action, action);
  if (params) assert.deepEqual(details.params, params);
  assert.equal(details.params?.action, details.action);
  assert(Number.isSafeInteger(details.nextId) && details.nextId >= 1, `bad nextId ${details.nextId}`);
  assert(Array.isArray(details.tasks));
  assert(Array.isArray(details.todos));
  assert.equal(details.todos.length, details.tasks.length);
  const seen = new Set();
  for (let i = 0; i < details.tasks.length; i++) {
    const task = details.tasks[i];
    const view = details.todos[i];
    assert(Number.isSafeInteger(task.id) && task.id >= 1);
    assert(!seen.has(task.id), `duplicate task id ${task.id}`);
    seen.add(task.id);
    assert(task.id < details.nextId, `task id ${task.id} >= nextId ${details.nextId}`);
    assert.equal(typeof task.subject, 'string');
    assert(task.subject.length >= 1 && task.subject.length <= 200);
    assert(['pending', 'in_progress', 'completed'].includes(task.status));
    assert(['high', 'medium', 'low'].includes(task.priority));
    if (task.activeForm !== undefined) {
      assert.equal(typeof task.activeForm, 'string');
      assert(task.activeForm.length >= 1 && task.activeForm.length <= 200);
    }
    assert.deepEqual(view, {
      id: task.id,
      content: task.subject,
      status: task.status,
      priority: task.priority,
    });
  }
  return details;
}

function todoEvents(events) {
  return events.filter(event => event.type === 'tool_execution_end' && event.toolName === 'todo');
}

function assertToolEvent(event, expectations = {}) {
  const details = event.result?.details;
  const text = (event.result?.content ?? []).map(part => part.text ?? '').join('\n');
  assert(text.length > 0, 'todo tool result text missing');
  if (event.isError === true || expectations.fail) {
    assert.equal(event.isError, true, `expected failure for ${event.toolCallId}: ${JSON.stringify(event.result)}`);
    assert.equal(details?.source, 'pi-forge');
    assert.equal(details?.version, 1);
    assert.equal(typeof details?.error?.code, 'string');
    assert.equal(typeof details?.error?.message, 'string');
    assert(!Array.isArray(details?.tasks), 'failure must not publish a success tasks snapshot');
    assert(!Array.isArray(details?.todos), 'failure must not publish a success todos projection');
    if (expectations.errorCode) assert.equal(details.error.code, expectations.errorCode);
    return { ok: false, details };
  }
  assert.equal(event.isError, false, `unexpected failure: ${text}`);
  validateTodoSnapshotDetails(details, expectations);
  return { ok: true, details };
}

function widgetFrames(events) {
  return events.filter(event =>
    event.type === 'extension_ui_request' && event.method === 'setWidget' && event.widgetKey === 'pi-forge-todos');
}

function validateWidgetFrame(event, { allowClear = true } = {}) {
  assert.equal(event.type, 'extension_ui_request');
  assert.equal(event.method, 'setWidget');
  assert.equal(event.widgetKey, 'pi-forge-todos');
  const hasLines = Object.prototype.hasOwnProperty.call(event, 'widgetLines') && event.widgetLines !== undefined;
  if (!hasLines) {
    assert(allowClear, 'unexpected clear frame');
    assert(!Array.isArray(event.widgetLines), 'clear must not send []');
    return { clear: true };
  }
  assert(Array.isArray(event.widgetLines), 'widgetLines must be string[]');
  assert(event.widgetLines.length > 0, 'setWidget must not send an empty array');
  for (const line of event.widgetLines) {
    assert.equal(typeof line, 'string');
    assert(!/[\u001b\u0000-\u001f\u007f-\u009f]/.test(line), `ANSI/control in widget line: ${JSON.stringify(line)}`);
  }
  assert.equal(event.widgetPlacement, 'aboveEditor');
  return { clear: false, lines: event.widgetLines };
}

function latestWidgetLines(records) {
  let lines;
  for (const event of records.filter(item => item.type === 'extension_ui_request' && item.method === 'setWidget' && item.widgetKey === 'pi-forge-todos')) {
    const frame = validateWidgetFrame(event, { allowClear: true });
    lines = frame.clear ? undefined : frame.lines;
  }
  return lines;
}

async function waitSpawnReady(proc) {
  // get_commands proves session_start completed and todo + /todos registered.
  const start = proc.records.length;
  proc.send({ id: `commands-${Math.random().toString(36).slice(2)}`, type: 'get_commands' });
  await proc.waitRecordFrom(start, event => event.type === 'response' && String(event.id).startsWith('commands-') && event.success === true, 'get_commands ready');
  await until(() => proc.extensionErrors().length === 0, 'no extension_errors on startup');
}

function makeProc(sessionId, scriptFile, extraArgs = [], envExtra = {}) {
  const providerLog = path.join(root, `${sessionId}-provider.jsonl`);
  const env = {
    ...baseEnv,
    OFFLINE_SCRIPT_FILE: scriptFile,
    OFFLINE_TURN_FILE: `${scriptFile}.turns`,
    OFFLINE_PROVIDER_LOG: providerLog,
    ...envExtra,
  };
  const args = [
    '--mode', 'rpc', `--session-id`, sessionId, '--offline', '--approve',
    '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
    '--no-context-files', '--provider', 'offline-script', '--model', 'script',
    '--extension', providerExtension, '--extension', probeExtension,
    '--extension', extension, ...extraArgs,
  ];
  const proc = spawnPiRpc({ pi, args, cwd: work, env, label: sessionId });
  proc.sessionId = sessionId;
  proc.providerLog = providerLog;
  proc.offlineEnv = env;
  return proc;
}

const baseFs = createIsolatedEnv(root, {
  extra: { OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe') },
});
// Small compaction thresholds so the scripted session can exercise a real
// RPC /compact summary turn without inflating fixture content.
writeFileSync(path.join(baseFs.agent, 'settings.json'), JSON.stringify({
  compaction: { enabled: true, keepRecentTokens: 64, reserveTokens: 128 },
}, null, 2));
const baseEnv = baseFs.env;
const versions = checkVersions(pi, baseEnv, path.join(root, 'coverage'));

const mainGroups = [
  // 0: sequential same-turn two creates
  [
    { name: 'todo', args: { action: 'create', subject: '第一项任务：设计接口并保持中文标题足够长以便验证多字节投影', status: 'pending', priority: 'high' } },
    { name: 'todo', args: { action: 'create', subject: '第二项任务：实现逻辑', status: 'pending', priority: 'medium' } },
  ],
  // 1: start first + get second (read keeps full snapshot)
  [
    { name: 'todo', args: { action: 'update', id: 1, status: 'in_progress', activeForm: '正在实现接口' } },
    { name: 'todo', args: { action: 'get', id: 2 } },
  ],
  // 2: conflict (second in progress while first in progress)
  [
    { name: 'todo', args: { action: 'update', id: 2, status: 'in_progress' } },
  ],
  // 3: complete first then start second (explicit handoff)
  [
    { name: 'todo', args: { action: 'update', id: 1, status: 'completed' } },
    { name: 'todo', args: { action: 'update', id: 2, status: 'in_progress', activeForm: '编写测试' } },
  ],
  // 4: get completed first
  [{ name: 'todo', args: { action: 'get', id: 1 } }],
  // 5: delete first
  [{ name: 'todo', args: { action: 'delete', id: 1 } }],
  // 6: update deleted id fails
  [{ name: 'todo', args: { action: 'update', id: 1, status: 'pending' } }],
  // 7: list
  [{ name: 'todo', args: { action: 'list' } }],
  // 8: fork branch: create new item (id 3 in fork)
  [{ name: 'todo', args: { action: 'create', subject: '分叉分支新增', status: 'pending', priority: 'low' } }],
  // 9: same-file branch moved after first create: create new item (id 2 in branch)
  [{ name: 'todo', args: { action: 'create', subject: '分支推进新增', status: 'pending', priority: 'medium' } }],
  // 10: clear
  [{ name: 'todo', args: { action: 'clear' } }],
  // 11: create after clear reuses nextId (3)
  [{ name: 'todo', args: { action: 'create', subject: '清空后重建', status: 'pending', priority: 'high' } }],
];
const mainScriptFile = path.join(root, 'main-script.json');
writeFileSync(mainScriptFile, JSON.stringify(makeScript(mainGroups, 'main')));

// Restart script for the same session: 9 turns (list, create, compact summary,
// complete-all, create-after-all-complete).
const restartScriptFile = path.join(root, 'restart-script.json');
function callEntry(id, args) {
  return { calls: [{ id, name: 'todo', args }] };
}
writeFileSync(restartScriptFile, JSON.stringify([
  callEntry('restart-list', { action: 'list' }),
  { text: 'restart list complete' },
  callEntry('restart-create-4', { action: 'create', subject: '重启后新增', status: 'pending', priority: 'medium' }),
  { text: 'restart create complete' },
  { text: 'offline compaction summary' },
  { text: 'offline turn prefix summary' },
  { calls: [
    { id: 'restart-complete-3', name: 'todo', args: { action: 'update', id: 3, status: 'completed' } },
    { id: 'restart-complete-4', name: 'todo', args: { action: 'update', id: 4, status: 'completed' } },
  ] },
  { text: 'restart complete-all complete' },
  callEntry('restart-create-5', { action: 'create', subject: '全部完成后新增', status: 'pending', priority: 'low' }),
  { text: 'restart final complete' },
]));

const summary = { main: {}, restart: {}, boundary: {}, nested: {}, hosts: {} };
let proc = makeProc('todo-main', mainScriptFile);
let exitCode;

async function promptSettle(p, id, message, scriptFileExpectations) {
  const start = p.records.length;
  p.send({ id, type: 'prompt', message });
  const response = await p.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `prompt response ${id}`);
  assert.equal(response.success, true, `${id} failed: ${JSON.stringify(response)}`);
  await p.waitRecordFrom(start, event => event.type === 'agent_settled', `settled ${id}`);
  return { start, events: p.records.slice(start), response };
}

async function command(p, id, message, { expectHandled = true } = {}) {
  const start = p.records.length;
  p.send({ id, type: 'prompt', message });
  const response = await p.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `command response ${id}`);
  assert.equal(response.success, true, `${id} failed: ${JSON.stringify(response)}`);
  if (expectHandled && response.data && 'disposition' in response.data) {
    assert.equal(response.data.disposition, 'handled', `${id} not handled: ${JSON.stringify(response)}`);
  }
  return { start, response, events: p.records.slice(start) };
}

async function todosCommand(p, id, expectedPattern) {
  const beforeProvider = countProviderRequests(p.providerLog);
  const beforeWidgetCount = widgetFrames(p.records).length;
  const result = await command(p, id, '/todos');
  const notify = await p.waitRecordFrom(result.start, event =>
    event.type === 'extension_ui_request' && event.method === 'notify' && expectedPattern.test(event.message ?? ''),
  `todos notify ${id}`);
  assert.equal(countProviderRequests(p.providerLog), beforeProvider, '/todos must not call provider');
  assert.equal(widgetFrames(p.records).length, beforeWidgetCount, '/todos must not emit widget frames');
  assert(notify.message.length > 0);
  return notify.message;
}

async function getState(p, id) {
  const start = p.records.length;
  p.send({ id, type: 'get_state' });
  const response = await p.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `get_state ${id}`);
  assert.equal(response.success, true);
  return response.data;
}

async function getEntries(p, id) {
  const start = p.records.length;
  p.send({ id, type: 'get_entries' });
  const response = await p.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `get_entries ${id}`);
  assert.equal(response.success, true);
  return response.data;
}

function assertEventsAgainstJsonl(file, events, { expectCount } = {}) {
  const entries = readSessionEntries(file);
  const results = todoToolResultEntries(entries);
  const byCallId = new Map();
  for (const entry of results) {
    const key = entry.message?.toolCallId;
    if (!byCallId.has(key)) byCallId.set(key, []);
    byCallId.get(key).push(entry);
  }
  let matched = 0;
  for (const event of todoEvents(events)) {
    const starts = event; // alignment relies on explicit ids below
    const startEvent = events.find(candidate => candidate.type === 'tool_execution_start' && candidate.toolCallId === event.toolCallId);
    const matches = byCallId.get(event.toolCallId) ?? [];
    assert.equal(matches.length, 1, `JSONL toolResult count for ${event.toolCallId}: ${matches.length}`);
    const entry = matches[0];
    const message = entry.message;
    assert.equal(event.isError === true, message.isError === true, `isError mismatch for ${event.toolCallId}`);
    assert.deepEqual(event.result?.details, message.details, `details mismatch for ${event.toolCallId}`);
    const eventText = (event.result?.content ?? []).map(part => part.text ?? '').join('\n');
    const entryText = (message.content ?? []).map(part => part.text ?? '').join('\n');
    assert.equal(eventText, entryText, `text mismatch for ${event.toolCallId}`);
    if (startEvent) {
      assert(hasAssistantAncestor(entries, entry, event.toolCallId, startEvent.args), `missing assistant toolCall ancestor for ${event.toolCallId}`);
    }
    matched++;
  }
  if (expectCount !== undefined) assert.equal(matched, expectCount);
  return { matched, entries: entries.length, results: results.length };
}

try {
  await waitSpawnReady(proc);
  // Verify todo command registered once from dist source.
  const cmdStart = proc.records.length;
  proc.send({ id: 'cmds', type: 'get_commands' });
  const cmds = await proc.waitRecordFrom(cmdStart, event => event.type === 'response' && event.id === 'cmds', 'cmds');
  const cmdList = cmds.data.commands.filter(command => command.source === 'extension');
  const todoCmd = cmdList.filter(command => command.name === 'todos');
  assert.equal(todoCmd.length, 1);
  assert.equal(path.resolve(todoCmd[0].sourceInfo?.path ?? '').toLowerCase(), extension.toLowerCase());
  assert(!cmdList.some(command => command.source === 'extension' && command.name.startsWith('todos:')));

  // Initial /todos on empty branch.
  const initialEmpty = await todosCommand(proc, 'todos-empty', /^Todo list is empty \(0\/0 completed\)\.$/);
  assert.equal(initialEmpty, 'Todo list is empty (0/0 completed).');
  assert.equal(latestWidgetLines(proc.records), undefined);

  // ---- Main sequence groups 0..7 ----
  const promptTexts = [
    'GROUP0 create two tasks in one turn',
    'GROUP1 start first and get second',
    'GROUP2 attempt conflicting in_progress',
    'GROUP3 complete first then start second',
    'GROUP4 read completed first',
    'GROUP5 delete first',
    'GROUP6 update deleted id',
    'GROUP7 list after delete',
    'GROUP8 fork branch create',
    'GROUP9 same-file branch create',
    'GROUP10 clear',
    'GROUP11 create after clear',
  ];
  const results = [];
  for (let gi = 0; gi <= 7; gi++) {
    const run = await promptSettle(proc, `main-${gi}`, promptTexts[gi]);
    const events = todoEvents(run.events);
    results.push({ gi, events, start: run.start, run });
  }
  // Group 0: two sequential creates with ids 1,2 and one widget frame with both.
  {
    const ev = results[0].events;
    assert.equal(ev.length, 2);
    const first = assertToolEvent(ev[0], { action: 'create', params: { action: 'create', subject: mainGroups[0][0].args.subject, status: 'pending', priority: 'high' } });
    assert.deepEqual(first.details.tasks.map(t => t.id), [1]);
    assert.equal(first.details.nextId, 2);
    const second = assertToolEvent(ev[1], { action: 'create', params: { action: 'create', subject: '第二项任务：实现逻辑', status: 'pending', priority: 'medium' } });
    assert.deepEqual(second.details.tasks.map(t => t.id), [1, 2]);
    assert.equal(second.details.nextId, 3);
    const lines = latestWidgetLines(results[0].run.events);
    assert.deepEqual(lines, [
      'Todos: 0/2 completed',
      '  #1 [pending] 第一项任务：设计接口并保持中文标题足够长以便验证多字节投影',
      '  #2 [pending] 第二项任务：实现逻辑',
    ]);
  }
  // Group 1: update first in_progress + get second; full snapshot preserved.
  {
    const ev = results[1].events;
    assert.equal(ev.length, 2);
    const update = assertToolEvent(ev[0]);
    assert.equal(update.details.tasks[0].status, 'in_progress');
    assert.equal(update.details.tasks[0].activeForm, '正在实现接口');
    const get = assertToolEvent(ev[1], { action: 'get', params: { action: 'get', id: 2 } });
    assert.deepEqual(get.details.tasks.map(t => t.id), [1, 2]);
    assert.equal(get.details.nextId, 3);
    const lines = latestWidgetLines(results[1].run.events);
    assert.equal(lines[0], 'Todos: 0/2 completed');
    assert.match(lines[1], /#1 \[in_progress\].*\(active: 正在实现接口\)/);
    assert.match(lines[2], /#2 \[pending\]/);
  }
  // Group 2: conflict rejected, no snapshot change, widget unchanged.
  {
    const ev = results[2].events;
    assert.equal(ev.length, 1);
    const conflict = assertToolEvent(ev[0], { fail: true, errorCode: 'in_progress_conflict' });
    assert.match(conflict.details.error.message, /#1/);
    // A rejected conflict must not emit any widget frame.
    assert.equal(widgetFrames(results[2].run.events).length, 0, 'rejected conflict must not emit widget frames');
    const lines = latestWidgetLines(proc.records.slice(0, results[2].start + results[2].run.events.length));
    assert.equal(lines[0], 'Todos: 0/2 completed');
    assert.match(lines[1], /#1 \[in_progress\]/);
    assert.match(lines[2], /#2 \[pending\]/);
  }
  // Group 3: complete first + start second; widget hides completed, shows active.
  {
    const ev = results[3].events;
    assert.equal(ev.length, 2);
    const complete = assertToolEvent(ev[0]);
    assert.equal(complete.details.tasks[0].status, 'completed');
    const start = assertToolEvent(ev[1]);
    assert.equal(start.details.tasks[1].status, 'in_progress');
    assert.equal(start.details.tasks[1].activeForm, '编写测试');
    const lines = latestWidgetLines(results[3].run.events);
    assert.deepEqual(lines, [
      'Todos: 1/2 completed',
      '  #2 [in_progress] 第二项任务：实现逻辑 (active: 编写测试)',
    ]);
  }
  // Group 4: get completed task works and preserves full list.
  {
    const ev = results[4].events;
    assert.equal(ev.length, 1);
    const get = assertToolEvent(ev[0], { action: 'get', params: { action: 'get', id: 1 } });
    assert.equal(get.details.tasks.length, 2);
    assert.equal(get.details.tasks[0].status, 'completed');
  }
  // Group 5: delete first.
  {
    const ev = results[5].events;
    assert.equal(ev.length, 1);
    const del = assertToolEvent(ev[0], { action: 'delete', params: { action: 'delete', id: 1 } });
    assert.deepEqual(del.details.tasks.map(t => t.id), [2]);
    assert.equal(del.details.nextId, 3);
    const lines = latestWidgetLines(results[5].run.events);
    assert.deepEqual(lines, [
      'Todos: 0/1 completed',
      '  #2 [in_progress] 第二项任务：实现逻辑 (active: 编写测试)',
    ]);
  }
  // Group 6: update deleted id fails without mutating snapshot.
  {
    const ev = results[6].events;
    assert.equal(ev.length, 1);
    const fail = assertToolEvent(ev[0], { fail: true });
    assert.equal(fail.details.error.code, 'not_found');
  }
  // Group 7: list keeps full ordered snapshot and nextId.
  {
    const ev = results[7].events;
    assert.equal(ev.length, 1);
    const list = assertToolEvent(ev[0], { action: 'list', params: { action: 'list' } });
    assert.deepEqual(list.details.tasks.map(t => t.id), [2]);
    assert.equal(list.details.nextId, 3);
  }
  // All widget frames so far: set frames with aboveEditor and plain string[],
  // never an empty array and no clear frame yet.
  for (const frame of widgetFrames(proc.records)) {
    const validated = validateWidgetFrame(frame, { allowClear: false });
    assert(validated.lines.length >= 1);
  }
  // /todos full table read-only.
  const listText = await todosCommand(proc, 'todos-after-list', /^Todo list \(0\/1 completed\):/);
  assert.match(listText, /#2 \[in_progress, medium\] 第二项任务：实现逻辑 \(active: 编写测试\)/);
  const stateMain = await getState(proc, 'state-main');
  const mainSessionFile = stateMain.sessionFile;
  assert(mainSessionFile && existsSync(mainSessionFile));
  const mainBeforeFork = assertEventsAgainstJsonl(mainSessionFile, proc.records);
  assert.equal(mainBeforeFork.matched, results.reduce((sum, item) => sum + item.events.length, 0));

  // ---- Fork at GROUP3 user entry (before group 3) ----
  const entriesBeforeFork = await getEntries(proc, 'entries-before-fork');
  const forkTarget = entriesBeforeFork.entries.find(entry =>
    entry.type === 'message' && entry.message?.role === 'user' &&
    JSON.stringify(entry.message.content).includes('GROUP3'));
  assert(forkTarget, 'GROUP3 user entry not found');
  const forkStart = proc.records.length;
  proc.send({ id: 'fork', type: 'fork', entryId: forkTarget.id });
  const forkResp = await proc.waitRecordFrom(forkStart, event => event.type === 'response' && event.id === 'fork', 'fork response');
  assert.equal(forkResp.success, true, JSON.stringify(forkResp));
  assert.equal(forkResp.data?.cancelled, false);
  // Forked session should restore the branch state at group2 and emit a widget.
  await until(() => widgetFrames(proc.records.slice(forkStart)).length > 0, 'fork widget frame');
  const forkEmptyText = await todosCommand(proc, 'todos-fork-state', /^Todo list \(0\/2 completed\):/);
  assert.match(forkEmptyText, /#1 \[in_progress, high\] 第一项任务/);
  assert.match(forkEmptyText, /#2 \[pending, medium\] 第二项任务/);
  const forkState = await getState(proc, 'state-fork');
  const forkSessionFile = forkState.sessionFile;
  assert.notEqual(path.resolve(forkSessionFile).toLowerCase(), path.resolve(mainSessionFile).toLowerCase(), 'fork must create a new session file');
  const forkCreateRun = await promptSettle(proc, 'main-8-fork', promptTexts[8]);
  const forkCreateEvents = todoEvents(forkCreateRun.events);
  assert.equal(forkCreateEvents.length, 1);
  const forkCreate = assertToolEvent(forkCreateEvents[0], { action: 'create' });
  assert.deepEqual(forkCreate.details.tasks.map(t => t.id), [1, 2, 3]);
  assert.equal(forkCreate.details.tasks[2].subject, '分叉分支新增');
  assert.equal(forkCreate.details.nextId, 4);
  const forkEntries = await getEntries(proc, 'entries-fork-after-create');
  assert.equal(forkEntries.leafId !== forkTarget.id, true);
  assertEventsAgainstJsonl(forkSessionFile, proc.records.slice(forkStart), { expectCount: 1 });

  // ---- Switch back to original session file (cross-file) ----
  const switchStart = proc.records.length;
  proc.send({ id: 'switch-main', type: 'switch_session', sessionPath: mainSessionFile });
  const switchResp = await proc.waitRecordFrom(switchStart, event => event.type === 'response' && event.id === 'switch-main', 'switch response');
  assert.equal(switchResp.success, true, JSON.stringify(switchResp));
  await until(() => widgetFrames(proc.records.slice(switchStart)).length > 0, 'switch widget frame');
  const restoredText = await todosCommand(proc, 'todos-after-switch', /^Todo list \(0\/1 completed\):/);
  assert.match(restoredText, /#2 \[in_progress, medium\]/);
  assert(!restoredText.includes('分叉分支新增'), 'fork-created item must not leak into original session');

  // ---- Same-file navigateTree branch: move to first create result ----
  const entriesMain = await getEntries(proc, 'entries-main-for-branch');
  const originalLeafId = entriesMain.leafId;
  const firstCreateEntry = todoToolResultEntries(entriesMain.entries)
    .find(entry => entry.message.toolCallId === 'main-g0-c0');
  assert(firstCreateEntry, 'first create toolResult entry not found');
  const gotoStart = proc.records.length;
  const goto1 = await command(proc, 'goto-first', `/todo-goto ${firstCreateEntry.id}`);
  const gotoNotify = await proc.waitRecordFrom(gotoStart, event => event.type === 'extension_ui_request' && event.method === 'notify' && String(event.message ?? '').startsWith('todo-goto:'), 'todo-goto notify after navigate');
  assert.match(gotoNotify.message, /"cancelled":false/, `navigateTree failed: ${gotoNotify.message}`);
  const branchText = await todosCommand(proc, 'todos-branch-first', /^Todo list \(0\/1 completed\):/);
  assert.match(branchText, /#1 \[pending, high\] 第一项任务/);
  assert(!branchText.includes('#2'), 'branch after first create must not include second item');
  assert.match(branchText, /1\/1 completed|0\/1 completed/);
  // create in branch gets id 2 (nextId 2 restored from first create snapshot)
  const branchCreateRun = await promptSettle(proc, 'main-9-branch', promptTexts[9]);
  const branchCreateEvents = todoEvents(branchCreateRun.events);
  assert.equal(branchCreateEvents.length, 1);
  const branchCreate = assertToolEvent(branchCreateEvents[0], { action: 'create' });
  assert.deepEqual(branchCreate.details.tasks.map(t => t.id), [1, 2]);
  assert.equal(branchCreate.details.tasks[1].subject, '分支推进新增');
  assert.equal(branchCreate.details.nextId, 3);
  // Navigate back to original leaf and verify original state restored.
  const backStart = proc.records.length;
  await command(proc, 'goto-original', `/todo-goto ${originalLeafId}`);
  const backNotify = await proc.waitRecordFrom(backStart, event => event.type === 'extension_ui_request' && event.method === 'notify' && String(event.message ?? '').startsWith('todo-goto:'), 'todo-goto notify back');
  assert.match(backNotify.message, /"cancelled":false/, `navigateTree back failed: ${backNotify.message}`);
  const backText = await todosCommand(proc, 'todos-back-original', /^Todo list \(0\/1 completed\):/);
  assert.match(backText, /#2 \[in_progress, medium\]/);
  assert(!backText.includes('分支推进新增'), 'branch-created item must not remain on original leaf');
  const backEntries = await getEntries(proc, 'entries-main-after-back');
  assert.equal(backEntries.leafId, originalLeafId);

  // ---- Clear and re-create reusing branch nextId ----
  const clearRun = await promptSettle(proc, 'main-10-clear', promptTexts[10]);
  const clearEvents = todoEvents(clearRun.events);
  assert.equal(clearEvents.length, 1);
  const clear = assertToolEvent(clearEvents[0], { action: 'clear', params: { action: 'clear' } });
  assert.deepEqual(clear.details.tasks, []);
  assert.deepEqual(clear.details.todos, []);
  assert.equal(clear.details.nextId, 3);
  const clearWidget = widgetFrames(clearRun.events);
  assert.equal(clearWidget.length, 1, `expected one clear widget frame: ${JSON.stringify(clearWidget)}`);
  assert(validateWidgetFrame(clearWidget[0], { allowClear: true }).clear, 'clear must withdraw widget');
  const emptyText = await todosCommand(proc, 'todos-cleared', /^Todo list is empty \(0\/0 completed\)\.$/);
  assert.equal(emptyText, 'Todo list is empty (0/0 completed).');

  const recreateRun = await promptSettle(proc, 'main-11-recreate', promptTexts[11]);
  const recreateEvents = todoEvents(recreateRun.events);
  assert.equal(recreateEvents.length, 1);
  const recreate = assertToolEvent(recreateEvents[0], { action: 'create' });
  assert.equal(recreate.details.tasks.length, 1);
  assert.equal(recreate.details.tasks[0].id, 3);
  assert.equal(recreate.details.tasks[0].subject, '清空后重建');
  assert.equal(recreate.details.nextId, 4);
  const recreateWidget = widgetFrames(recreateRun.events).slice(-1)[0];
  assert.match(validateWidgetFrame(recreateWidget, { allowClear: false }).lines.join('\n'), /#3 \[pending\] 清空后重建/);

  // JSONL alignment for every todo call in original session file (original
  // branch + same-file branch entries all live in the original file).
  const mainEventsAll = proc.records.filter(event => event.type === 'tool_execution_end' && event.toolName === 'todo');
  // Exclude fork call events (they live in fork file).
  const forkCallIds = new Set(forkCreateEvents.map(event => event.toolCallId));
  const originalEvents = mainEventsAll.filter(event => !forkCallIds.has(event.toolCallId));
  const alignment = assertEventsAgainstJsonl(mainSessionFile, proc.records.filter(event => !(event.type === 'tool_execution_end' && forkCallIds.has(event.toolCallId))));
  assert.equal(alignment.matched, originalEvents.length);
  // Every widget frame in the process is valid and never an empty array.
  const allWidgetFrames = widgetFrames(proc.records);
  let setCount = 0, clearCount = 0;
  for (const frame of allWidgetFrames) {
    const validated = validateWidgetFrame(frame, { allowClear: true });
    if (validated.clear) clearCount++;
    else setCount++;
  }
  assert(setCount >= 8 && clearCount >= 1);
  assertZeroRealTokens(proc.records.filter(event => event.type === 'message_end' && event.message?.role === 'assistant').map(event => event.message));
  assert.deepEqual(readJsonl(networkLog), []);
  assert.equal(proc.extensionErrors().length, 0);

  summary.main = {
    alignedCalls: alignment.matched,
    jsonlEntries: alignment.entries,
    widgetSets: setCount,
    widgetClears: clearCount,
    forkSessionFile: path.basename(forkSessionFile),
    originalSessionFile: path.basename(mainSessionFile),
    providerTurns: countProviderRequests(proc.providerLog),
  };

  // ---- Graceful shutdown; widget must be withdrawn on session_shutdown ----
  const shutdownStart = proc.records.length;
  exitCode = await proc.stop();
  assert.equal(exitCode, 0, `main exit ${exitCode}: ${proc.stderr()}`);
  await until(() => widgetFrames(proc.records.slice(shutdownStart)).some(frame => validateWidgetFrame(frame).clear), 'shutdown widget clear');
  assert.equal(countProviderRequests(proc.providerLog), mainGroups.length * 2, 'scripted groups consume exactly two provider turns each');

  // ---- Restart same persistent session; restored widget + next id + compaction ----
  proc = makeProc('todo-main', restartScriptFile);
  await waitSpawnReady(proc);
  await until(() => {
    const lines = latestWidgetLines(proc.records);
    return Array.isArray(lines) && lines.some(line => line.includes('#3 [pending] 清空后重建'));
  }, 'restart restored widget');
  const restoredWidget = latestWidgetLines(proc.records);
  assert.equal(restoredWidget[0], 'Todos: 0/1 completed');
  const restartTodos = await todosCommand(proc, 'restart-todos', /^Todo list \(0\/1 completed\):/);
  assert.match(restartTodos, /#3 \[pending, high\] 清空后重建/);

  const rList = await promptSettle(proc, 'restart-list-prompt', 'restart list');
  const rListEv = todoEvents(rList.events);
  assert.equal(rListEv.length, 1);
  const rListResult = assertToolEvent(rListEv[0], { action: 'list' });
  assert.deepEqual(rListResult.details.tasks.map(t => t.id), [3]);
  assert.equal(rListResult.details.nextId, 4);

  const rCreate = await promptSettle(proc, 'restart-create-prompt', 'restart create');
  const rCreateEv = todoEvents(rCreate.events);
  assert.equal(rCreateEv.length, 1);
  const rCreateResult = assertToolEvent(rCreateEv[0], { action: 'create' });
  assert.deepEqual(rCreateResult.details.tasks.map(t => t.id), [3, 4]);
  assert.equal(rCreateResult.details.tasks[1].subject, '重启后新增');
  assert.equal(rCreateResult.details.nextId, 5);

  // Real compaction with scripted provider summary turn.
  const compactStart = proc.records.length;
  const providerBeforeCompact = countProviderRequests(proc.providerLog);
  proc.send({ id: 'compact-main', type: 'compact' });
  const compactResp = await proc.waitRecordFrom(compactStart, event => event.type === 'response' && event.id === 'compact-main', 'compact response');
  assert.equal(compactResp.success, true, JSON.stringify(compactResp));
  const compactEvent = await proc.waitRecordFrom(compactStart, event => event.type === 'compaction_end' && event.reason === 'manual', 'compaction_end event');
  assert(compactEvent && compactEvent.aborted !== true && typeof compactEvent.result?.summary === 'string' && compactEvent.result.summary.includes('offline compaction summary'), `compaction summary missing: ${JSON.stringify(compactEvent)}`);
  // Todo state must survive the compaction boundary: the replay keeps the
  // canonical snapshot and the widget is re-emitted from the projected state.
  await until(() => {
    const lines = latestWidgetLines(proc.records);
    return Array.isArray(lines) && lines.some(line => line.includes('#4 [pending] 重启后新增'));
  }, 'widget after compaction');
  const compactTurns = countProviderRequests(proc.providerLog) - providerBeforeCompact;
  assert(compactTurns >= 1 && compactTurns <= 2, `compaction uses scripted summary turns, got ${compactTurns}`);
  const compactText = await todosCommand(proc, 'restart-todos-after-compact', /^Todo list \(0\/2 completed\):/);
  assert.match(compactText, /#3 \[pending, high\] 清空后重建/);
  assert.match(compactText, /#4 \[pending, medium\] 重启后新增/);

  // Complete all items: widget withdraws (clear frame), history remains in /todos.
  const completeRun = await promptSettle(proc, 'restart-complete-prompt', 'complete all');
  const completeEv = todoEvents(completeRun.events);
  assert.equal(completeEv.length, 2);
  assertToolEvent(completeEv[0]);
  const completeAll = assertToolEvent(completeEv[1]);
  assert.deepEqual(completeAll.details.tasks.map(t => t.status), ['completed', 'completed']);
  assert.equal(completeAll.details.nextId, 5);
  const completeClear = widgetFrames(completeRun.events);
  assert(completeClear.length >= 1);
  assert(validateWidgetFrame(completeClear[completeClear.length - 1], { allowClear: true }).clear, 'all completed must withdraw widget');
  const historyText = await todosCommand(proc, 'restart-todos-complete-history', /^Todo list \(2\/2 completed\):/);
  assert.match(historyText, /#3 \[completed, high\] 清空后重建/);
  assert.match(historyText, /#4 \[completed, medium\] 重启后新增/);

  const rCreate5 = await promptSettle(proc, 'restart-create-5-prompt', 'create after all complete');
  const rCreate5Ev = todoEvents(rCreate5.events);
  assert.equal(rCreate5Ev.length, 1);
  const rCreate5Result = assertToolEvent(rCreate5Ev[0], { action: 'create' });
  assert.deepEqual(rCreate5Result.details.tasks.map(t => t.id), [3, 4, 5]);
  assert.equal(rCreate5Result.details.nextId, 6);
  const finalWidget = latestWidgetLines(proc.records);
  assert.match(finalWidget.join('\n'), /Todos: 2\/3 completed/);
  assert.match(finalWidget.join('\n'), /#5 \[pending\] 全部完成后新增/);

  // JSONL alignment on reused session file (unique explicit ids avoid collisions).
  const restartState = await getState(proc, 'state-restart');
  assert.equal(path.resolve(restartState.sessionFile).toLowerCase(), path.resolve(mainSessionFile).toLowerCase());
  const restartAlignment = assertEventsAgainstJsonl(mainSessionFile, proc.records, { expectCount: 5 });
  summary.restart = {
    sessionFile: path.basename(mainSessionFile),
    alignedCalls: restartAlignment.matched,
    compacted: true,
    providerTurns: countProviderRequests(proc.providerLog),
  };
  exitCode = await proc.stop();
  assert.equal(exitCode, 0, `restart exit ${exitCode}: ${proc.stderr()}`);
  assertZeroRealTokens(proc.records.filter(event => event.type === 'message_end' && event.message?.role === 'assistant').map(event => event.message));

  // ---- 100-item boundary fixture ----
  {
    const boundaryRoot = path.join(root, 'boundary');
    mkdirSync(boundaryRoot, { recursive: true });
    const calls = [];
    for (let i = 1; i <= 100; i++) {
      calls.push({
        id: `boundary-create-${i}`,
        name: 'todo',
        args: { action: 'create', subject: `边界任务${i}：多字节标题与投影完整性检查`, status: 'pending', priority: 'medium' },
      });
    }
    const boundaryScript = path.join(root, 'boundary-script.json');
    writeFileSync(boundaryScript, JSON.stringify([
      { calls },
      { text: 'boundary creates complete' },
      { calls: [
        { id: 'boundary-extra-101', name: 'todo', args: { action: 'create', subject: '第101项应被拒绝', status: 'pending', priority: 'high' } },
        { id: 'boundary-list', name: 'todo', args: { action: 'list' } },
      ] },
      { text: 'boundary final' },
    ]));
    const bProc = makeProc('todo-boundary', boundaryScript);
    try {
      await waitSpawnReady(bProc);
      const createRun = await promptSettle(bProc, 'boundary-create', 'create 100 tasks');
      const creates = todoEvents(createRun.events);
      assert.equal(creates.length, 100);
      const lastCreate = assertToolEvent(creates[99], { action: 'create' });
      assert.equal(lastCreate.details.tasks.length, 100);
      assert.equal(lastCreate.details.nextId, 101);
      assert.deepEqual(lastCreate.details.tasks.map(t => t.id), Array.from({ length: 100 }, (_, i) => i + 1));
      const widget = latestWidgetLines(bProc.records);
      assert.equal(widget[0], 'Todos: 0/100 completed');
      assert(widget.slice(1).some(line => /\.\.\. 97 more/.test(line)), `hidden count missing: ${JSON.stringify(widget)}`);
      assert(widget.length <= 5);
      const overRun = await promptSettle(bProc, 'boundary-over', 'attempt 101st');
      const overEvents = todoEvents(overRun.events);
      assert.equal(overEvents.length, 2);
      const extra = assertToolEvent(overEvents[0], { fail: true, errorCode: 'capacity_exceeded' });
      assert.match(extra.details.error.message, /100|capacity|limit/i);
      const list = assertToolEvent(overEvents[1], { action: 'list', params: { action: 'list' } });
      assert.equal(list.details.tasks.length, 100);
      assert.equal(list.details.nextId, 101);
      const todosText = await todosCommand(bProc, 'boundary-todos', /^Todo list \(0\/100 completed\):/);
      assert.equal((todosText.match(/\n/g) || []).length + 1, 101, 'todo list should show header + 100 rows');
      const state = await getState(bProc, 'boundary-state');
      const entries = readSessionEntries(state.sessionFile);
      const entry = todoToolResultEntries(entries).find(item => item.message.toolCallId === 'boundary-list');
      assert(entry, 'boundary list JSONL entry missing');
      assert.deepEqual(entry.message.details, list.details);
      const tasksJson = JSON.stringify(list.details.tasks);
      const todosJson = JSON.stringify(list.details.todos);
      assert.equal(JSON.stringify(entry.message.details.tasks), tasksJson, '100-item tasks projection changed across JSONL');
      assert.equal(JSON.stringify(entry.message.details.todos), todosJson, '100-item todos projection changed across JSONL');
      assert.equal(list.details.todos.length, 100);
      summary.boundary = {
        count: 100,
        nextId: list.details.nextId,
        rejected101: extra.details.error.code,
        widgetLines: widget,
        tasksBytes: Buffer.byteLength(tasksJson, 'utf8'),
        todosBytes: Buffer.byteLength(todosJson, 'utf8'),
        tasksSha256: createHash('sha256').update(tasksJson).digest('hex'),
        todosSha256: createHash('sha256').update(todosJson).digest('hex'),
        providerTurns: countProviderRequests(bProc.providerLog),
      };
    } finally {
      await bProc.stop().catch(() => {});
      await bProc.kill().catch(() => {});
    }
  }

  // ---- Nested-call rejection on the real candidate, then top-level + restart ----
  {
    const nestedScript = path.join(root, 'nested-script.json');
    writeFileSync(nestedScript, JSON.stringify([
      { calls: [{ id: 'nested-probe-call', name: 'todo_nested_probe', args: { action: 'create', subject: '嵌套不应创建', status: 'pending', priority: 'high' } }] },
      { text: 'nested probe complete' },
      { calls: [{ id: 'nested-top-create', name: 'todo', args: { action: 'create', subject: '嵌套拒绝后顶层创建', status: 'pending', priority: 'medium' } }] },
      { text: 'top after nested complete' },
    ]));
    let nProc = makeProc('todo-nested', nestedScript);
    try {
      await waitSpawnReady(nProc);
      const probeRun = await promptSettle(nProc, 'nested-probe', 'run nested probe');
      const probeEnd = probeRun.events.find(event => event.type === 'tool_execution_end' && event.toolName === 'todo_nested_probe');
      assert(probeEnd, 'nested probe tool result missing');
      assert.equal(probeEnd.isError, false);
      const probeDetails = probeEnd.result?.details;
      assert.equal(probeDetails.callableIncludesTodo, false, `todo must not be callable via ctx.tools: ${JSON.stringify(probeDetails)}`);
      assert.equal(probeDetails.nestedIsError, true, `nested call must be rejected: ${JSON.stringify(probeDetails)}`);
      const nestedTodoEvents = todoEvents(probeRun.events);
      for (const ev of nestedTodoEvents) {
        assert.equal(ev.isError, true, `nested attempt must not succeed: ${JSON.stringify(ev.result)}`);
        assert(!Array.isArray(ev.result?.details?.tasks), 'nested rejection must not publish a success tasks snapshot');
        assert(!Array.isArray(ev.result?.details?.todos), 'nested rejection must not publish a success todos projection');
      }
      const emptyAfterNested = await todosCommand(nProc, 'nested-todos', /^Todo list is empty \(0\/0 completed\)\.$/);
      assert.equal(emptyAfterNested, 'Todo list is empty (0/0 completed).');
      const topRun = await promptSettle(nProc, 'nested-top', 'top-level create after nested');
      const topEvents = todoEvents(topRun.events);
      assert.equal(topEvents.length, 1);
      const top = assertToolEvent(topEvents[0], { action: 'create' });
      assert.deepEqual(top.details.tasks.map(t => t.id), [1]);
      assert.equal(top.details.tasks[0].subject, '嵌套拒绝后顶层创建');
      assert.equal(top.details.nextId, 2);
      const nestedState = await getState(nProc, 'nested-state');
      const nestedFile = nestedState.sessionFile;
      await nProc.stop();
      // Restart preserves top-level progress and nextId=2; nested reject left no trace.
      const restartNestedScript = path.join(root, 'nested-restart-script.json');
      writeFileSync(restartNestedScript, JSON.stringify([
        { calls: [{ id: 'nested-restart-list', name: 'todo', args: { action: 'list' } }] },
        { text: 'nested restart list complete' },
      ]));
      nProc = makeProc('todo-nested', restartNestedScript);
      await waitSpawnReady(nProc);
      await until(() => Array.isArray(latestWidgetLines(nProc.records)), 'nested restart widget');
      const restartedText = await todosCommand(nProc, 'nested-restart-todos', /^Todo list \(0\/1 completed\):/);
      assert.match(restartedText, /#1 \[pending, medium\] 嵌套拒绝后顶层创建/);
      const restartedListRun = await promptSettle(nProc, 'nested-restart-list-prompt', 'restart list');
      const restartedList = assertToolEvent(todoEvents(restartedListRun.events)[0], { action: 'list' });
      assert.deepEqual(restartedList.details.tasks.map(t => t.id), [1]);
      assert.equal(restartedList.details.nextId, 2);
      const nestedAlignment = assertEventsAgainstJsonl(nestedFile, nProc.records, { expectCount: 1 });
      summary.nested = {
        callableIncludesTodo: probeDetails.callableIncludesTodo,
        nestedIsError: probeDetails.nestedIsError,
        nestedError: probeDetails.nestedText.slice(0, 160),
        topLevelId: top.details.tasks[0].id,
        restartAligned: nestedAlignment.matched,
      };
      await nProc.stop();
    } finally {
      await nProc.stop().catch(() => {});
      await nProc.kill().catch(() => {});
    }
  }

  // ---- Print and JSON host behavior for todo tool list + /todos ----
  for (const mode of ['print', 'json']) {
    const hostRoot = mkdtempSync(path.join(offlineDir, `.todo-${mode}-`));
    const hostWork = path.join(hostRoot, 'work');
    mkdirSync(hostWork, { recursive: true });
    const hostLog = path.join(hostRoot, 'provider.jsonl');
    const hostScript = path.join(hostRoot, 'script.json');
    writeFileSync(hostScript, JSON.stringify([
      { calls: [
        { id: `${mode}-create`, name: 'todo', args: { action: 'create', subject: `${mode} 模式待办`, status: 'pending', priority: 'low' } },
        { id: `${mode}-list`, name: 'todo', args: { action: 'list' } },
      ] },
      { text: `${mode} todo fixture done` },
    ]));
    const hostFs = createIsolatedEnv(hostRoot, {
      extra: {
        OFFLINE_SCRIPT_FILE: hostScript,
        OFFLINE_PROVIDER_LOG: hostLog,
        OPENCODE_CUA_DRIVER_CMD: path.join(hostRoot, 'missing-driver.exe'),
      },
    });
    const runMode = (message) => {
      const args = [
        '-p', ...(mode === 'json' ? ['--mode', 'json'] : []),
        '--no-session', '--offline', '--approve',
        '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
        '--no-context-files', '--provider', 'offline-script', '--model', 'script',
        '--extension', providerExtension, '--extension', extension,
        '--', message,
      ];
      const quoted = [pi, ...args].map(value => `"${String(value).replaceAll('"', '""')}"`).join(' ');
      return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
        cwd: hostWork,
        env: hostFs.env,
        encoding: 'utf8',
        timeout: 45000,
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    };
    try {
      const toolRun = runMode(`${mode} fixture invoke todo`);
      assert.equal(toolRun.error, undefined, `${mode} tool spawn error: ${String(toolRun.error)}`);
      assert.equal(toolRun.status, 0, `${mode} tool exit ${toolRun.status}: ${toolRun.stderr}`);
      assert.equal(countProviderRequests(hostLog), 2, `${mode} tool run uses scripted create+list turns`);
      assert.deepEqual(readJsonl(hostFs.networkLog), []);
      assert(!/\u001b/.test(toolRun.stdout ?? ''), `${mode} stdout must not contain ANSI/widget protocol`);
      if (mode === 'json') {
        const lines = (toolRun.stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean);
        assert(lines.length > 0);
        for (const line of lines) assert.doesNotThrow(() => JSON.parse(line), `json mode non-JSON line: ${line}`);
        const toolResults = [];
        for (const line of lines) {
          const event = JSON.parse(line);
          if (event.type === 'tool_execution_end' || (event.type === 'message_end' && event.message?.role === 'toolResult')) {
            toolResults.push(event);
          }
        }
        assert(toolResults.length > 0, 'json mode should emit tool result events');
        assert(JSON.stringify(toolResults).includes(`${mode} 模式待办`));
      }
      const todosRun = runMode('/todos');
      assert.equal(todosRun.error, undefined, `${mode} /todos spawn error: ${String(todosRun.error)}`);
      assert.equal(todosRun.status, 0, `${mode} /todos exit ${todosRun.status}: ${todosRun.stderr}`);
      // /todos is read-only and must not call the provider again or print stray text.
      assert.equal(countProviderRequests(hostLog), 2, `${mode} /todos must not call the provider`);
      if (mode === 'json') {
        for (const line of (todosRun.stdout ?? '').split('\n').map(line => line.trim()).filter(Boolean)) {
          assert.doesNotThrow(() => JSON.parse(line), `json /todos non-JSON line: ${line}`);
        }
      }
      summary.hosts[mode] = {
        toolExit: toolRun.status,
        todosExit: todosRun.status,
        toolStdoutBytes: (toolRun.stdout ?? '').length,
        todosStdoutBytes: (todosRun.stdout ?? '').length,
        providerTurns: 2,
      };
    } finally {
      rmSync(hostRoot, { recursive: true, force: true });
    }
  }

  console.log(JSON.stringify({ versions, entry: extension, ...summary }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    stderr: proc?.stderr?.(),
    recent: proc?.records?.slice(-30),
    widgets: proc ? widgetFrames(proc.records).slice(-10) : [],
    notifies: proc ? proc.uiRequests('notify').slice(-10) : [],
    network: readJsonl(networkLog),
  }, null, 2));
  await proc?.kill?.().catch(() => {});
  throw error;
} finally {
  try { await proc?.stop?.(); } catch { /* best effort */ }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
