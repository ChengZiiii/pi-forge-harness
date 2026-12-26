import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions } from './version-check.mjs';
import { assertLoopbackOnly, assertZeroRealTokens, createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, spawnPiRpc, until } from './rpc-harness.mjs';

// Real Pi 1.10.0 RPC acceptance for workflow origin settings, native slash
// submission, progressive disclosure, status, and prepared Dynamic preview.
// Every model response comes from the isolated deterministic provider fixture.
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const extension = path.join(repo, 'dist/index.js');
const providerExtension = path.join(here, 'rpc-workflow-entry-provider.mjs');
const archive = path.join(repo, 'archive/2026-12-26-workflow-entry');
const evidencePath = path.join(archive, 'rpc-entry.json');
const kinds = ['crew', 'swarm', 'dynamic'];
const keys = { crew: 'allowCrewFromChat', swarm: 'allowSwarmFromChat', dynamic: 'allowDynamicFromChat' };
const toolNames = { crew: 'crew_begin', swarm: 'swarm_begin', dynamic: 'dynamic_prepare' };
const script = [];
const trace = [];
let proc;
let sequence = 0;
  let expectedConfirm;
  let currentScenario;
  let confirmationFailure;

let root;
let work;
let env;
let networkLog;
let coverage;
let providerLog;
let scriptPath;
let agent;

assert(existsSync(extension), `built product entry missing: ${extension}`);
assert(existsSync(providerExtension), `provider fixture missing: ${providerExtension}`);

function draft(objectId) {
  const program = { v: 1, limits: { steps: 2, parallel: 1, attempts: 2, seconds: 60 },
    body: [{ id: 'inspect', op: 'stage', mode: 'solo', group: 'inspect', args: {} }], final: ['suite'] };
  const bindings = { roles: ['fixture-reader'], inputs: {}, modules: {}, questions: {},
    groups: { inspect: { mode: 'solo', inputs: {}, result: 'job', tasks: { job: {
      role: 'fixture-reader', description: 'Inspect the isolated fixture and return true', dependencies: [],
      acceptance: ['The fixture was inspected'], resources: [], output: 'bool', attempts: 1,
    } } } }, artifacts: {}, checks: { suite: { entry: 'suite.mjs', args: [], cwd: '.', timeout: 10, artifacts: [] } } };
  return { objectId, targetId: 'fixture', objective: `Inspect ${objectId}`, source: { kind: 'session' },
    program: JSON.stringify(program), bindings: JSON.stringify(bindings) };
}
function crewArgs(object) {
  return { object, objective: `Inspect ${object}`, seats: 1,
    tasks: [{ id: 'inspect', description: 'Inspect the isolated fixture', dependencies: [], wave: 1,
      acceptance: ['The fixture was inspected'], claims: [{ path: `${object}.txt`, mode: 'read' }], agent: 'fixture-reader' }] };
}
function swarmArgs(object) {
  const args = crewArgs(object);
  delete args.tasks[0].wave;
  return args;
}
function stepDirect(kind, mode, { marker, object, explicit = false, search = false } = {}) {
  const tool = toolNames[kind];
  const input = kind === 'dynamic' ? { draft: JSON.stringify(draft(object)) } : kind === 'crew' ? crewArgs(object) : swarmArgs(object);
  script.push({ kind: search ? 'search' : 'direct', tool, args: input, requireTool: !search,
    requireSystemEntry: explicit ? `Use ${tool}` : undefined,
    requireUserMarker: marker,
    route: mode,
  });
}
function stepText(text = 'workflow-entry fixture settled') { script.push({ kind: 'text', text }); }
function providerRows() { return readJsonl(providerLog); }
function requestsFrom(start) { return providerRows().slice(start); }
function saveScript() {
  if (scriptPath) writeFileSync(scriptPath, JSON.stringify(script));
}

async function rpc(type, fields = {}) {
  const id = `workflow-entry-rpc-${++sequence}`;
  proc.send({ type, id, ...fields });
  const response = await proc.waitResponse(id, { timeout: 45000 });
  assert.equal(response.success, true, `${type}: ${JSON.stringify(response)}`);
  return response.data;
}
function selectBy(event, matcher) {
  const value = event.options.find(option => matcher.test(option));
  assert(value, `select option did not match ${matcher}: ${JSON.stringify(event.options)}`);
  proc.respond(event, { value });
  return value;
}
async function nextUiOrResponse(promptId, from, timeout = 45000) {
  return await proc.waitRecordFrom(from, event =>
    (event.type === 'response' && event.id === promptId) ||
    (event.type === 'extension_ui_request' && ['select', 'confirm', 'custom'].includes(event.method)),
  `prompt ${promptId} UI or response`, { timeout });
}
async function unwindSelects(promptId, from = proc.records.length) {
  let cursor = from;
  for (let count = 0; count < 20; count++) {
    const event = await nextUiOrResponse(promptId, cursor);
    if (event.type === 'response') return event;
    cursor = proc.records.indexOf(event) + 1;
    if (event.method === 'custom') proc.respond(event, { value: undefined });
    else proc.respond(event, { cancelled: true });
  }
  throw new Error(`did not unwind UI for ${promptId}`);
}
function sendPrompt(message) {
  const id = `workflow-entry-prompt-${++sequence}`;
  const from = proc.records.length;
  saveScript();
  proc.send({ type: 'prompt', id, message });
  const response = proc.waitRecordFrom(from, event => event.type === 'response' && event.id === id,
    `prompt response ${message}`, { timeout: 45000 });
  return { id, from, response };
}
async function prompt(message, { settle = false, timeout = 45000 } = {}) {
  const pending = sendPrompt(message);
  const response = await pending.response;
  assert.equal(response.success, true, JSON.stringify(response));
  if (settle) await proc.waitRecordFrom(pending.from, event => event.type === 'agent_settled', `settled ${message}`, { timeout });
  return { ...pending, response };
}
async function command(message, { settle = false, timeout = 45000 } = {}) {
  const result = await prompt(message, { settle, timeout });
  if (settle) return result;
  return result;
}
async function selectCommand(message, matcher, label) {
  const pending = sendPrompt(message);
  const event = await proc.waitRecordFrom(pending.from, item => item.type === 'extension_ui_request' && item.method === 'select', label);
  const option = selectBy(event, matcher);
  const response = await pending.response;
  assert.equal(response.success, true, JSON.stringify(response));
  return { ...pending, event, option, response };
}
async function settingsPage() {
  const { id, from } = sendPrompt('/agents');
  let event = await proc.waitRecordFrom(from, item => item.type === 'extension_ui_request' && item.method === 'select', '/agents overview');
  selectBy(event, /Settings & schedules|设置与定时任务/);
  event = await proc.waitRecordFrom(proc.records.indexOf(event) + 1, item => item.type === 'extension_ui_request' && item.method === 'select', 'settings/schedules category');
  selectBy(event, /^Settings$|^设置$/);
  event = await proc.waitRecordFrom(proc.records.indexOf(event) + 1, item => item.type === 'extension_ui_request' && item.method === 'select', 'settings group menu');
  selectBy(event, /Permissions & desktop.*global|权限与桌面.*全局/);
  event = await proc.waitRecordFrom(proc.records.indexOf(event) + 1, item => item.type === 'extension_ui_request' && item.method === 'select', 'permission settings page');
  assert(event.options.some(option => /Progressive workflow disclosure/.test(option)), `missing progressive setting: ${JSON.stringify(event.options)}`);
  return { id, event, from };
}
async function setChatPreference(kind, enabled) {
  const { id, event, from } = await settingsPage();
  const regex = new RegExp(`${kind === 'dynamic' ? 'Dynamic' : kind === 'crew' ? 'Crew' : 'Swarm'} workflow origin.*${enabled ? 'commands only' : 'allow chat initiation'}`);
  const label = event.options.find(option => regex.test(option));
  if (!label) {
    const current = event.options.find(option => new RegExp(`${kind} workflow origin`, 'i').test(option));
    assert(current, `missing ${kind} origin preference: ${JSON.stringify(event.options)}`);
    assert.match(current, enabled ? /commands only/ : /allow chat initiation/);
    const cursor = proc.records.indexOf(event) + 1;
    proc.respond(event, { cancelled: true });
    await unwindSelects(id, cursor);
    return;
  }
  const refreshCursor = proc.records.indexOf(event) + 1;
  proc.respond(event, { value: label });
  await until(() => {
    try { return JSON.parse(readFileSync(path.join(agent, 'forgeharness.json'), 'utf8'))[keys[kind]] === enabled; }
    catch { return false; }
  }, `${kind} preference saved`, { timeout: 10000, interval: 25 });
  const file = JSON.parse(readFileSync(path.join(agent, 'forgeharness.json'), 'utf8'));
  assert.equal(file[keys[kind]], enabled, `${kind} preference value`);
  const refreshed = await proc.waitRecordFrom(refreshCursor, item => item.type === 'extension_ui_request' && item.method === 'select', `${kind} refreshed preference menu`);
  assert(refreshed.options.some(option => new RegExp(`${kind} workflow origin`, 'i').test(option)), JSON.stringify(refreshed.options));
  proc.respond(refreshed, { cancelled: true });
  const response = await unwindSelects(id, proc.records.indexOf(refreshed) + 1);
  assert.equal(response.id, id);
  trace.push({ type: 'preference', kind, value: enabled, saved: file[keys[kind]] });
  void from;
}
async function setProgressive(enabled) {
  const { id, event } = await settingsPage();
  const label = event.options.find(option => /Progressive workflow disclosure/.test(option));
  assert(label, JSON.stringify(event.options));
  const selected = /preference on/.test(label);
  if (selected !== enabled) {
    const refreshCursor = proc.records.indexOf(event) + 1;
    proc.respond(event, { value: label });
    await until(() => {
      try { return JSON.parse(readFileSync(path.join(agent, 'forgeharness.json'), 'utf8')).progressiveToolDisclosure === enabled; }
      catch { return false; }
    }, `progressive disclosure saved ${enabled}`, { timeout: 10000, interval: 25 });
    const refreshed = await proc.waitRecordFrom(refreshCursor, item => item.type === 'extension_ui_request' && item.method === 'select', 'refreshed progressive disclosure menu');
    proc.respond(refreshed, { cancelled: true });
    await unwindSelects(id, proc.records.indexOf(refreshed) + 1);
  } else {
    const cursor = proc.records.indexOf(event) + 1;
    proc.respond(event, { cancelled: true });
    await unwindSelects(id, cursor);
  }
}
function databaseSnapshot() {
  const file = path.join(env.PI_FORGE_DATA_DIR, 'ledger.sqlite');
  if (!existsSync(file)) return { attempts: [], workflows: [], decisions: [], dynamicRoots: [] };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const table = name => db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(name)
      ? db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all() : [];
    return { attempts: table('attempts'), workflows: table('workflows'), decisions: table('decisions'), dynamicRoots: table('dynamic_roots') };
  } finally { db.close(); }
}
function toolEnds(from = 0) { return proc.records.slice(from).filter(event => event.type === 'tool_execution_end'); }
async function confirmExpected(event) {
  const title = String(event.title ?? '');
  const confirmed = !!expectedConfirm?.test(title);
  expectedConfirm = undefined;
  proc.respond(event, { confirmed });
  if (!confirmed) confirmationFailure = `unexpected RPC confirmation ${title}`;
  trace.push({ type: 'confirmation', title, confirmed });
}
async function runSettingsAndEntryMatrix() {
  confirmationFailure = undefined;
  const preferenceFile = path.join(agent, 'forgeharness.json');
  assert.equal(existsSync(preferenceFile), false, 'isolated global preference file must begin absent');
  const before = { settings: readFileSync(path.join(agent, 'settings.json'), 'utf8'), model: readFileSync(path.join(agent, 'models.json'), 'utf8') };
  for (const kind of kinds) await setChatPreference(kind, false);
  const saved = JSON.parse(readFileSync(preferenceFile, 'utf8'));
  assert.deepEqual(Object.fromEntries(kinds.map(kind => [keys[kind], saved[keys[kind]]])),
    Object.fromEntries(kinds.map(kind => [keys[kind], false])));
  assert.equal(readFileSync(path.join(agent, 'settings.json'), 'utf8'), before.settings);
  assert.equal(readFileSync(path.join(agent, 'models.json'), 'utf8'), before.model);

  // Native RPC status surface: empty state, no custom UI and no state writes.
  const beforeStatus = databaseSnapshot();
  const status = await selectCommand('/dynamic', /Close status|关闭状态/, 'empty Dynamic status');
  assert.match(status.event.title, /Dynamic/);
  assert(status.event.options.some(option => /Close status|关闭状态/.test(option)));
  assert(!proc.uiRequests('custom').length, 'standard RPC status must not request custom UI');
  assert.deepEqual(databaseSnapshot(), beforeStatus, 'read-only status changed workflow state');
  trace.push({ type: 'status', empty: true, method: 'standard select', custom: false });

  // Closed preferences must reject an actual script-model tool call on ordinary chat.
  for (const kind of kinds) {
    const object = `blocked-${kind}`;
    const beforeRows = providerRows().length;
    stepDirect(kind, 'ordinary-blocked', { object });
    const from = proc.records.length;
    const pending = sendPrompt(`Please create a ${kind} workflow for ${object}.`);
    const response = await pending.response;
    if (response.success) await proc.waitRecordFrom(from, event => event.type === 'agent_settled', `${kind} blocked turn settled`);
    else assert.match(JSON.stringify(response), /error|failed|tool/i);
    const calls = toolEnds(from).filter(event => event.toolName === toolNames[kind]);
    assert.equal(requestsFrom(beforeRows).length, 1, `${kind} blocked chat must issue one actual scripted model tool request`);
    assert.equal(calls.length, 1, `${kind} blocked chat should make one actual tool attempt; provider=${JSON.stringify(requestsFrom(beforeRows))}; events=${JSON.stringify(proc.records.slice(from).filter(event => ['tool_execution_start','tool_execution_end','agent_end','agent_settled','response'].includes(event.type)))}`);
    assert.equal(calls[0].isError, true, JSON.stringify(calls[0]));
    const refusal = calls[0].result?.content?.map(item => item.text ?? '').join(' ') ?? '';
    assert.match(refusal, new RegExp(`/${kind} <request>|${kind}.*command|命令发起`, 'i'), refusal);
    const state = databaseSnapshot();
    assert.equal(state.attempts.length, 0, `${kind} rejection dispatched work`);
    assert(!state.workflows.some(row => row.object_id === object), `${kind} rejection created workflow state`);
    trace.push({ type: 'origin-denied', kind, tool: calls[0].toolName, error: true, refusal });
  }

  // Explicit slash requests remain valid despite all three ordinary-chat
  // preferences being false. Exercise both shorthand and `new` syntax.
  for (const kind of kinds) {
    for (const syntax of ['shorthand', 'new']) {
      const object = `explicit-${kind}-${syntax}`;
      const marker = `[${kind}]`;
      const beforeRows = providerRows().length;
      stepDirect(kind, `explicit-${syntax}`, { marker, object, explicit: true });
      stepText('The requested draft is ready.');
      if (kind !== 'dynamic') expectedConfirm = new RegExp(`Workflow ${kind} begin: ${object}`);
      const from = proc.records.length;
      const message = `/${kind}${syntax === 'new' ? ' new' : ''} Inspect the fixture for ${object}`;
      const { id } = await prompt(message, { settle: true });
      const calls = toolEnds(from).filter(event => event.toolName === toolNames[kind]);
      assert.equal(calls.length, 1, `${kind} ${syntax}: expected one tool call`);
      assert.equal(calls[0].isError, false, JSON.stringify(calls[0]));
      assert.equal(requestsFrom(beforeRows).length, 2, `${kind} ${syntax}: expected one tool result and one final answer`);
      await proc.waitResponse(id);
      if (kind === 'dynamic') {
        const preview = await proc.waitRecordFrom(from, event => event.type === 'extension_ui_request' && event.method === 'select' && /Dynamic workflow preview/.test(event.title), 'automatic RPC Dynamic preview');
        assert(!proc.uiRequests('custom').length, 'RPC Dynamic preview must not request custom UI');
        if (syntax === 'shorthand') {
          selectBy(preview, /View full details|查看完整详情/);
          const detail = await proc.waitRecordFrom(proc.records.indexOf(preview) + 1, event => event.type === 'extension_ui_request' && event.method === 'select', 'RPC preview details');
          assert.match(detail.title, /Full details|完整详情/);
          let actionCursor;
          if (detail.options.some(option => /Next page|下一页/.test(option))) {
            selectBy(detail, /Next page|下一页/);
            const nextPage = await proc.waitRecordFrom(proc.records.indexOf(detail) + 1, event => event.type === 'extension_ui_request' && event.method === 'select', 'RPC preview next page');
            assert.match(nextPage.title, /Full details|完整详情/);
            selectBy(nextPage, /Return to actions|返回操作/);
            actionCursor = proc.records.indexOf(nextPage) + 1;
          } else {
            selectBy(detail, /Return to actions|返回操作/);
            actionCursor = proc.records.indexOf(detail) + 1;
          }
          const action = await proc.waitRecordFrom(actionCursor, event => event.type === 'extension_ui_request' && event.method === 'select' && /Dynamic workflow preview/.test(event.title), 'RPC preview action list');
          assert(action.options.some(option => /Defer; do not execute|暂缓；不执行/.test(option)));
          proc.respond(action, { cancelled: true });
          const statusAgain = sendPrompt('/dynamic');
          const statusSelect = await proc.waitRecordFrom(statusAgain.from, event => event.type === 'extension_ui_request' && event.method === 'select' && event.options.some(option => /explicit-dynamic-shorthand/.test(option)), 'prepared Dynamic RPC status');
          const rowLabel = statusSelect.options.find(option => /explicit-dynamic-shorthand/.test(option));
          assert(rowLabel, JSON.stringify(statusSelect.options));
          proc.respond(statusSelect, { value: rowLabel });
          const rowActions = await proc.waitRecordFrom(proc.records.indexOf(statusSelect) + 1, event => event.type === 'extension_ui_request' && event.method === 'select' && /Workflow details.*explicit-dynamic-shorthand/.test(event.title), 'prepared row actions');
          assert(rowActions.options.some(option => /Open preview|打开预览/.test(option)));
          proc.respond(rowActions, { value: rowActions.options.find(option => /Open preview|打开预览/.test(option)) });
          const reopened = await proc.waitRecordFrom(proc.records.indexOf(rowActions) + 1, event => event.type === 'extension_ui_request' && event.method === 'select' && /Dynamic workflow preview/.test(event.title), 'reopened prepared preview');
          assert.match(reopened.title, /Dynamic workflow preview/);
          proc.respond(reopened, { cancelled: true });
          const afterPreview = await proc.waitRecordFrom(proc.records.indexOf(reopened) + 1, event => event.type === 'extension_ui_request' && event.method === 'select', 'Dynamic status after preview reopen');
          if (/Close status|关闭状态/.test(afterPreview.options.join(' '))) {
            proc.respond(afterPreview, { value: afterPreview.options.find(option => /Close status|关闭状态/.test(option)) });
          } else {
            assert.match(afterPreview.title, /Workflow details.*explicit-dynamic-shorthand/);
            proc.respond(afterPreview, { cancelled: true });
            const statusAgainMenu = await proc.waitRecordFrom(proc.records.indexOf(afterPreview) + 1, event => event.type === 'extension_ui_request' && event.method === 'select' && /Close status|关闭状态/.test(event.options.join(' ')), 'Dynamic status after details back');
            proc.respond(statusAgainMenu, { value: statusAgainMenu.options.find(option => /Close status|关闭状态/.test(option)) });
          }
          await statusAgain.response;
          trace.push({ type: 'rpc-preview', object, detailPages: true, reopenedFromStatus: true, custom: false });
        } else {
          proc.respond(preview, { cancelled: true });
          trace.push({ type: 'rpc-preview', object, detailPages: false, custom: false });
        }
      }
      trace.push({ type: 'explicit-submit', kind, syntax, marker, tool: calls[0].toolName, isError: false });
    }
  }

  assert.deepEqual(databaseSnapshot().attempts, [], 'entry tests must not dispatch execution attempts');
  assert.equal(confirmationFailure, undefined, confirmationFailure);
}
async function runProgressiveSearch() {
  // This is a fresh isolated Pi process launched with progressive disclosure
  // enabled and the native search tool explicitly exposed at startup.
  const object = 'search-dynamic';
  script.length = 0;
  turnUsage = [];
  const before = databaseSnapshot();
  stepDirect('dynamic', 'ordinary-search', { object, search: true });
  stepDirect('dynamic', 'ordinary-discovered', { object });
  stepText('Preparation refused.');
  await prompt('Please inspect the fixture using the workflow tool.', { settle: true });
  const [searchEnd, denied] = toolEnds();
  assert.deepEqual(toolEnds().map(e => [e.toolName, e.isError]), [['tool_search', false], ['dynamic_prepare', true]]);
  const loaded = searchEnd.result.details.loaded;
  assert(loaded.includes('dynamic_prepare'));
  const refusal = denied.result.content.map(item => item.text).join(' ');
  assert.match(refusal, /\/dynamic <request>|dynamic.*command|命令发起/i);
  const rows = providerRows();
  assert.equal(rows.length, 3);
  assert(rows[0].toolNames.includes('tool_search') && !rows[0].toolNames.includes('dynamic_prepare'));
  assert(rows[1].toolNames.includes('dynamic_prepare'));
  assert(rows.every(row => !row.workflowEntrySections.length));
  assert.deepEqual(databaseSnapshot(), before);
  assert.equal(proc.uiRequests('select').length, 0);
  stepDirect('dynamic', 'explicit-new', { marker: '[dynamic]', object, explicit: true });
  stepText('Draft prepared.');
  const from = proc.records.length;
  await prompt('/dynamic new Inspect the fixture for search-dynamic', { settle: true });
  assert.deepEqual(toolEnds(from).map(e => [e.toolName, e.isError]), [['dynamic_prepare', false]]);
  const prepared = JSON.parse(toolEnds(from)[0].result.content[0].text);
  assert.equal(prepared.status, 'prepared');
  assert.equal(prepared.prepared.objectId, object);
  assert.equal(requestsFrom(rows.length).length, 2);
  assert.equal(databaseSnapshot().attempts.length, 0);
  const preview = await proc.waitRecordFrom(from, event => event.type === 'extension_ui_request' && event.method === 'select' && /Dynamic workflow preview/.test(event.title), 'search-discovered RPC preview');
  assert(!proc.uiRequests('custom').length);
  proc.respond(preview, { cancelled: true });
  const usage = turnUsage;
  assertZeroRealTokens(usage);
  const local = assertLoopbackOnly(networkLog);
  assert.deepEqual(local, [], 'native in-process provider must not use network');
  trace.push({ type: 'progressive-search', object, requests: providerRows().map(row => row.toolNames), loaded, refusal, searchSuccess: true,
    settings: JSON.parse(readFileSync(path.join(agent, 'forgeharness.json'), 'utf8')),
    toolEnds: toolEnds().map(e => ({ tool: e.toolName, error: e.isError })), status: prepared.status,
    ordinaryRequests: rows.length, ordinaryStateUnchanged: true, explicit: '/dynamic new', attempts: 0,
    prepareSuccess: true, preview: true, custom: false, realTokens: 0, usageCaptured: usage.length });
}
let turnUsage = [];
function launch(sessionFile, progressive = false) {
  proc = spawnPiRpc({ pi: defaultPi, cwd: work, env, label: progressive ? 'workflow-entry-search' : 'workflow-entry-rpc', args: [
    '--mode', 'rpc', ...(sessionFile ? ['--session', sessionFile] : ['--session-id', 'workflow-entry-rpc']), '--offline', '--approve',
    '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-workflow-entry', '--model', 'script',
    ...(progressive ? ['--extension', 'builtin:tool-search', '--tools', '+tool_search'] : []),
    '--extension', providerExtension, '--extension', extension,
  ], onEvent(event) {
    if (event.type === 'message_end' && event.message?.role === 'assistant') turnUsage.push(event.message);
    if (event.type === 'agent_start') currentScenario = progressive ? 'progressive-search' : 'direct';
    if (event.type !== 'extension_ui_request') return;
    if (event.method === 'custom') throw new Error('standard RPC must not request custom UI');
    if (event.method === 'confirm') {

        void confirmExpected(event).catch(error => { confirmationFailure = String(error); });
      }

  } });
}
try {
  root = mkdtempSync(path.join(here, '.rpc-workflow-entry-'));
  work = path.join(root, 'work');
  mkdirSync(work, { recursive: true });
  writeFileSync(path.join(work, 'suite.mjs'), 'process.exit(0);\n');
  const isolated = createIsolatedEnv(root);
  env = isolated.env;
  agent = isolated.agent;
  networkLog = isolated.networkLog;
  coverage = path.join(root, 'coverage');
  providerLog = path.join(root, 'provider.jsonl');
  writeFileSync(providerLog, '');
  scriptPath = path.join(root, 'provider-script.json');
  env.OFFLINE_WORKFLOW_ENTRY_LOG = providerLog;
  env.OFFLINE_WORKFLOW_ENTRY_SCRIPT = scriptPath;
  const versions = checkVersions(defaultPi, env, coverage);
  assert.equal(versions.hostVersion, '1.10.0', `real Pi acceptance requires 1.10.0: ${JSON.stringify(versions)}`);
  const coverageDir = coverage;
  env.NODE_V8_COVERAGE = coverage;
  mkdirSync(path.join(agent, 'agents'), { recursive: true });
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ language: 'en', defaultProjectTrust: 'always',
    defaultProvider: 'offline-workflow-entry', defaultModel: 'script' }));
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: {} }));
  writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), [
    '---', 'name: fixture-reader', 'description: Read isolated fixture files', 'tools: read',
    'model: offline-workflow-entry/script', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
    'Read only isolated fixture files and report the requested result.', '',
  ].join('\n'));
  writeFileSync(scriptPath, '[]');
  const directPath = path.join(archive, 'rpc-entry-direct.json');
  let evidence;
  if (process.argv.includes('--search-only')) {
    evidence = JSON.parse(readFileSync(directPath, 'utf8'));
    assert.equal(evidence.versions.hostVersion, versions.hostVersion);
  } else {
    launch();
    const installedCommands = (await rpc('get_commands')).commands.filter(command => command.source === 'extension');
    assert(installedCommands.some(command => command.name === 'dynamic' && path.resolve(command.sourceInfo?.path ?? '').toLowerCase() === path.resolve(extension).toLowerCase()),
      `real Pi did not load the requested product entry ${extension}`);
    const completions = installedCommands.find(command => command.name === 'dynamic');
    assert.equal(completions?.source, 'extension');
    trace.push({ type: 'startup', versions, extension: path.resolve(extension), piVersion: versions.hostVersion,
      customUiAvailable: false, commands: installedCommands.map(command => command.name) });
    await runSettingsAndEntryMatrix();
    const ended = toolEnds();
    assert(!ended.some(event => event.toolName === 'dynamic_prepare' && event.isError === false && event.result?.details?.status === 'started'),
      'entry preparation must not start a Dynamic run');
    assertZeroRealTokens(turnUsage);
    const allRows = providerRows();
    assert(allRows.length > 0);
    assert(allRows.every(row => row.model === 'script'));
    assert.equal(turnUsage.reduce((sum, message) => sum + (message.usage?.totalTokens ?? 0), 0), 0);
    assert.equal(await proc.stop(), 0);
    const coverageFiles = readdirSync(coverageDir).filter(file => file.endsWith('.json'));
    const sdk = [{ hostPackage: versions.localSdkPackage, version: versions.localSdkVersion,
      coverageFiles: coverageFiles.length, source: 'real Pi RPC host launched with NODE_V8_COVERAGE' }];
    evidence = { attempts: databaseSnapshot().attempts.length, schema: 'pi-forge-workflow-entry-rpc/v1', versions, extension: path.resolve(extension),
      sdk, providerRequests: allRows.length, toolEnds: ended.map(event => ({ tool: event.toolName, error: event.isError,
        result: event.result?.content?.map(item => item.text ?? '').join(' ').slice(0, 240) })),
      confirmations: trace.filter(row => row.type === 'confirmation'), customUiRequests: proc.uiRequests('custom').length,
      realTokenUsage: 0, networkEvents: readJsonl(networkLog), trace };
    assert.equal(evidence.customUiRequests, 0);
    assert.equal(evidence.realTokenUsage, 0);
    assert.deepEqual(evidence.networkEvents, []);
    proc = undefined;
    mkdirSync(archive, { recursive: true });
    writeFileSync(directPath, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log('Direct RPC passed:', directPath);
  }
  // Fresh Pi home, session and provider for progressive disclosure.
  const searchRoot = mkdtempSync(path.join(here, '.rpc-workflow-entry-search-'));
  const previousRoot = root;

  try {
    root = searchRoot;
    work = path.join(root, 'work');
    mkdirSync(work, { recursive: true });
    const searchIsolated = createIsolatedEnv(root);
    env = searchIsolated.env;
    agent = searchIsolated.agent;
    networkLog = searchIsolated.networkLog;
    coverage = path.join(root, 'coverage');
    providerLog = path.join(root, 'provider.jsonl');
    writeFileSync(providerLog, '');
    scriptPath = path.join(root, 'provider-script.json');
    env.OFFLINE_WORKFLOW_ENTRY_LOG = providerLog;
    env.OFFLINE_WORKFLOW_ENTRY_SCRIPT = scriptPath;
    env.NODE_V8_COVERAGE = coverage;
    mkdirSync(path.join(agent, 'agents'), { recursive: true });
    writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ language: 'en', defaultProjectTrust: 'always',
      defaultProvider: 'offline-workflow-entry', defaultModel: 'script' }));
    writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ progressiveToolDisclosure: true,
      allowDynamicFromChat: false }));
    writeFileSync(path.join(work, 'suite.mjs'), 'process.exit(0);\n');
    writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: {} }));
    writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), [
      '---', 'name: fixture-reader', 'description: Read isolated fixture files', 'tools: read',
      'model: offline-workflow-entry/script', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
      'Read only isolated fixture files and report the requested result.', '',
    ].join('\n'));
    writeFileSync(scriptPath, '[]');
    launch(undefined, true);
    const progressCommands = (await rpc('get_commands')).commands;
    assert(progressCommands.some(command => command.name === 'dynamic'));
    await runProgressiveSearch();
    evidence.searchProviderRequests = providerRows().length;
    assert.equal(await proc.stop(), 0);
    evidence.searchNetworkEvents = readJsonl(networkLog);
    assert.deepEqual(evidence.searchNetworkEvents, []);
    proc = undefined;
    evidence.searchTrace = trace.filter(row => row.type === 'progressive-search');
    evidence.trace = [...evidence.trace.filter(row => row.type !== 'progressive-search'), ...evidence.searchTrace];
  } finally {
    if (proc && !proc.isClosed()) await proc.stop(3000);
    rmSync(previousRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  mkdirSync(archive, { recursive: true });
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ status: 'passed', evidence: evidencePath, versions, providerRequests: evidence.providerRequests,
    searchProviderRequests: evidence.searchProviderRequests, customUiRequests: evidence.customUiRequests,
    realTokenUsage: evidence.realTokenUsage, networkEvents: evidence.networkEvents.length, trace: evidence.trace }));
} catch (error) {
  const records = proc?.records?.slice(-80) ?? [];
  const relevant = records.filter(event => ['response','agent_start','agent_end','agent_settled','tool_execution_start','tool_execution_end','extension_error'].includes(event.type) || (event.type === 'extension_ui_request' && ['select','confirm','notify'].includes(event.method))).map(event => event.type === 'extension_ui_request'
    ? { type: event.type, method: event.method, title: event.title, options: event.options }
    : event.type === 'tool_execution_end' ? { type: event.type, toolName: event.toolName, isError: event.isError, result: event.result?.content?.map(item => item.text ?? '').join(' ').slice(0, 200) }
      : { type: event.type, id: event.id, command: event.command, success: event.success, data: event.data });
  console.error(JSON.stringify({ status: 'failed', error: String(error), stack: error?.stack,
    records: relevant, stderr: proc?.stderr?.().slice(-5000), trace,
    providerRequests: providerRows().map(row => ({ index: row.index, toolNames: row.toolNames,
      workflowEntrySections: row.workflowEntrySections, user: row.messages?.filter(message => message.role === 'user').map(message => message.content) })) }));
  throw error;
} finally {
  if (proc && !proc.isClosed()) await proc.stop(3000);
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
