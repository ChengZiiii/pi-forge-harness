import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions } from './version-check.mjs';
import { assertLoopbackOnly, assertZeroRealTokens, createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, spawnPiRpc } from './rpc-harness.mjs';

// Focused real-Pi matrix: one closed ordinary-chat origin at a time, both
// neighboring kinds still available, explicit slash command isolation, and
// missing-key (default-allow) restoration. The local script provider is offline.
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const extension = path.join(repo, 'dist/index.js');
const providerExtension = path.join(here, 'rpc-workflow-entry-provider.mjs');
const archive = path.join(repo, 'archive/2026-12-26-workflow-entry');
const evidencePath = path.join(archive, 'single-origin-gate.json');
const kinds = ['crew', 'swarm', 'dynamic'];
const keys = { crew: 'allowCrewFromChat', swarm: 'allowSwarmFromChat', dynamic: 'allowDynamicFromChat' };
const toolNames = { crew: 'crew_begin', swarm: 'swarm_begin', dynamic: 'dynamic_prepare' };
const script = [];
const trace = [];
let proc;
let sequence = 0;
let expectedConfirm;
let callbackFailure;
let root;
let work;
let env;
let agent;
let networkLog;
let providerLog;
let scriptPath;
let coverage;
let turnUsage = [];

assert(existsSync(extension), `built product entry missing: ${extension}`);
assert(existsSync(providerExtension), `offline provider fixture missing: ${providerExtension}`);
const distributionFiles = ['forge/workflows/commands.js', 'forge/workflows/entry-turn.js'];
const distributionDigests = Object.fromEntries(distributionFiles.map(file => {
  const artifact = path.join(repo, 'dist', file);
  assert(existsSync(artifact), `built workflow artifact missing: ${artifact}`);
  return [file, createHash('sha256').update(readFileSync(artifact)).digest('hex')];
}));
let preparedDynamicDrafts = 0;
function assertPreparedDynamic(call) {
  const text = call.result?.content?.map(item => item.text ?? '').join('') ?? '';
  let result;
  try { result = JSON.parse(text); } catch { assert.fail(`dynamic_prepare did not return JSON: ${text.slice(0, 400)}`); }
  assert.equal(result.status, 'prepared', text.slice(0, 400));
  assert(result.prepared?.ref, `dynamic_prepare response lacks prepared.ref: ${text.slice(0, 400)}`);
  preparedDynamicDrafts++;
  return result.prepared.ref;
}

function dynamicDraft(object) {
  const program = { v: 1, limits: { steps: 2, parallel: 1, attempts: 2, seconds: 60 },
    body: [{ id: 'inspect', op: 'stage', mode: 'solo', group: 'inspect', args: {} }], final: ['suite'] };
  const bindings = { roles: ['fixture-reader'], inputs: {}, modules: {}, questions: {},
    groups: { inspect: { mode: 'solo', inputs: {}, result: 'job', tasks: { job: {
      role: 'fixture-reader', description: `Prepare ${object}. Prepared only.`, dependencies: [], acceptance: ['receipt'],
      resources: [], output: 'bool', attempts: 1,
    } } } }, artifacts: {}, checks: { suite: { entry: 'suite.mjs', args: [], cwd: '.', timeout: 10, artifacts: [] } } };
  return { objectId: object, targetId: 'fixture', objective: `Prepare ${object}`, source: { kind: 'file', path: 'brief.md' },
    program: JSON.stringify(program), bindings: JSON.stringify(bindings) };
}
function crewArgs(object) {
  return { object, objective: `Prepare ${object}`, seats: 1,
    tasks: [{ id: 'inspect', description: `Prepare ${object}`, dependencies: [], wave: 1,
      acceptance: ['Prepared only'], claims: [{ path: `${object}.txt`, mode: 'read' }], agent: 'fixture-reader' }] };
}
function swarmArgs(object) {
  const args = crewArgs(object);
  delete args.tasks[0].wave;
  return args;
}
function inputFor(kind, object) {
  return kind === 'dynamic' ? { draft: JSON.stringify(dynamicDraft(object)) }
    : kind === 'crew' ? crewArgs(object) : swarmArgs(object);
}
function addDirect(kind, object, { command = false, marker = object } = {}) {
  script.push({ kind: 'direct', tool: toolNames[kind], args: inputFor(kind, object), requireTool: true,
    requireSystemEntry: command ? `Use ${toolNames[kind]}` : undefined,
    requireUserMarker: marker, route: command ? 'explicit-command' : 'ordinary-chat' });
  script.push({ kind: 'text', text: 'The isolated workflow-entry fixture has settled.' });
  saveScript();
}
function saveScript() { writeFileSync(scriptPath, JSON.stringify(script)); }
function providerRows() { return readJsonl(providerLog); }
function toolEnds(from) { return proc.records.slice(from).filter(event => event.type === 'tool_execution_end'); }
function dbSnapshot() {
  const file = path.join(env.PI_FORGE_DATA_DIR, 'ledger.sqlite');
  if (!existsSync(file)) return { attempts: [], workflows: [], dynamicRoots: [] };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const table = name => db.prepare('SELECT name FROM sqlite_master WHERE type=\'table\' AND name=?').get(name)
      ? db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all() : [];
    return { attempts: table('attempts'), workflows: table('workflows'), dynamicRoots: table('dynamic_roots') };
  } finally { db.close(); }
}
async function rpc(type, fields = {}) {
  const id = `single-entry-${++sequence}`;
  proc.send({ type, id, ...fields });
  const response = await proc.waitResponse(id, { timeout: 45000 });
  assert.equal(response.success, true, `${type}: ${JSON.stringify(response)}`);
  return response.data;
}
async function prompt(message) {
  const id = `single-entry-prompt-${++sequence}`;
  const from = proc.records.length;
  proc.send({ type: 'prompt', id, message });
  const response = await proc.waitRecordFrom(from, event => event.type === 'response' && event.id === id,
    `response to ${message}`, { timeout: 45000 });
  assert.equal(response.success, true, JSON.stringify(response));
  await proc.waitRecordFrom(from, event => event.type === 'agent_settled', `settled ${message}`, { timeout: 45000 });
  return { from, id };
}
async function ordinary(kind, object, expectedError) {
  const marker = `REQUEST_${object}`;
  const beforeRows = providerRows().length;
  addDirect(kind, object, { marker });
  if (!expectedError && kind !== 'dynamic') expectedConfirm = new RegExp(`Workflow ${kind} begin: ${object}`);
  const { from } = await prompt(`Please prepare a ${kind} workflow for ${marker}.`);
  const calls = toolEnds(from).filter(event => event.toolName === toolNames[kind]);
  const tail = proc.records.slice(from).filter(event => ['tool_execution_start','tool_execution_end','agent_end','agent_settled','response','extension_error','message_end'].includes(event.type)).map(event => ({ type: event.type, id: event.id, success: event.success, error: event.error, content: event.messages?.filter(message => message.role === 'assistant').map(message => message.content), stopReason: event.messages?.at(-1)?.stopReason, toolName: event.toolName, isError: event.isError, result: event.result?.content, message: event.message?.content, messageStop: event.message?.stopReason, messageError: event.message?.errorMessage, messageText: typeof event.message?.content === 'string' ? event.message.content.slice(0, 800) : String(JSON.stringify(event.message?.content)).slice(0, 800) }));
  assert.equal(calls.length, 1, `${kind}/${object}: expected one actual tool attempt; provider=${JSON.stringify(providerRows().slice(beforeRows))}; events=${JSON.stringify(tail)}`);
  assert.equal(providerRows().length - beforeRows, 2, `${kind}/${object}: expected a tool reply and settled text`);
  if (expectedError) {
    assert.equal(calls[0].isError, true, `${kind}/${object}: closed origin unexpectedly succeeded`);
    const refusal = calls[0].result?.content?.map(item => item.text ?? '').join(' ') ?? '';
    assert.match(refusal, new RegExp(`Start this workflow with /${kind}|请用 /${kind}`, 'i'), refusal);
    trace.push({ type: 'ordinary-denied', kind, object, actualToolAttempt: true, refusal });
  } else {
    assert.equal(calls[0].isError, false, `${kind}/${object}: enabled origin should accept its draft`);
    trace.push({ type: 'ordinary-draft', kind, object, accepted: true });
    if (kind === 'dynamic') {
      const ref = assertPreparedDynamic(calls[0]);
      trace.at(-1).preparedRef = ref;
      const preview = await proc.waitRecordFrom(from, event => event.type === 'extension_ui_request' && event.method === 'select' && /Dynamic workflow preview/.test(event.title),
        `prepared Dynamic preview ${object}`);
      proc.respond(preview, { cancelled: true });
    } else {
      assert.equal(expectedConfirm, undefined, `${kind}/${object}: expected trusted confirmation was not consumed`);
    }
  }
  return calls[0];
}
async function explicitCommand(kind, object) {
  const marker = `REQUEST_${object}`;
  const beforeRows = providerRows().length;
  addDirect(kind, object, { command: true, marker });
  if (kind !== 'dynamic') expectedConfirm = new RegExp(`Workflow ${kind} begin: ${object}`);
  const { from } = await prompt(`/${kind} Prepare ${marker}.`);
  const calls = toolEnds(from).filter(event => event.toolName === toolNames[kind]);
  assert.equal(calls.length, 1, `${kind}/${object}: explicit command did not call its tool`);
  assert.equal(calls[0].isError, false, `${kind}/${object}: explicit command was blocked`);
  assert.equal(providerRows().length - beforeRows, 2, `${kind}/${object}: explicit command did not settle`);
  if (kind === 'dynamic') {
    const ref = assertPreparedDynamic(calls[0]);
    trace.push({ type: 'explicit-command-dynamic-prepared', kind, object, preparedRef: ref });
    const preview = await proc.waitRecordFrom(from, event => event.type === 'extension_ui_request' && event.method === 'select' && /Dynamic workflow preview/.test(event.title),
      `explicit Dynamic preview ${object}`);
    proc.respond(preview, { cancelled: true });
  } else {
    assert.equal(expectedConfirm, undefined, `${kind}/${object}: expected command confirmation was not consumed`);
  }
  trace.push({ type: 'explicit-command-accepted', kind, object, tool: toolNames[kind] });
}
function writePreference(overrides = {}) {
  const prefs = Object.fromEntries(kinds.map(kind => [keys[kind], true]));
  Object.assign(prefs, overrides);
  writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify(prefs));
  return prefs;
}
function launch() {
  proc = spawnPiRpc({ cwd: work, env, label: 'workflow-entry-single-gate', args: [
    '--mode', 'rpc', '--session-id', 'workflow-entry-single-gate', '--offline', '--approve',
    '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-workflow-entry', '--model', 'script', '--extension', providerExtension,
    '--extension', extension,
  ], onEvent(event) {
    if (event.type === 'message_end' && event.message?.role === 'assistant') turnUsage.push(event.message);
    if (event.type !== 'extension_ui_request') return;
    if (event.method === 'custom') callbackFailure ??= new Error('unexpected custom UI in real Pi RPC test');
    if (event.method === 'confirm') {
      const title = String(event.title ?? '');
      const confirmed = !!expectedConfirm?.test(title);
      if (!confirmed) callbackFailure ??= new Error(`unexpected workflow confirmation: ${title}`);
      expectedConfirm = undefined;
      proc.respond(event, { confirmed });
    }
  } });
}

try {
  root = mkdtempSync(path.join(here, '.workflow-entry-single-'));
  work = path.join(root, 'work');
  mkdirSync(work, { recursive: true });
  const isolated = createIsolatedEnv(root);
  env = isolated.env;
  agent = isolated.agent;
  networkLog = isolated.networkLog;
  providerLog = path.join(root, 'provider.jsonl');
  scriptPath = path.join(root, 'provider-script.json');
  coverage = path.join(root, 'coverage');
  env.OFFLINE_WORKFLOW_ENTRY_LOG = providerLog;
  env.OFFLINE_WORKFLOW_ENTRY_SCRIPT = scriptPath;
  writeFileSync(providerLog, '');
  mkdirSync(path.join(agent, 'agents'), { recursive: true });
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ language: 'en', defaultProjectTrust: 'always',
    defaultProvider: 'offline-workflow-entry', defaultModel: 'script' }));
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-workflow-entry': {
    baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture-only',
    models: [{ id: 'script', name: 'Workflow entry script', reasoning: false, input: ['text'], contextWindow: 32768,
      maxTokens: 512, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  } } }));
  writeFileSync(path.join(work, 'brief.md'), 'A local fixture used only to prepare an offline Dynamic draft.\n');
  writeFileSync(path.join(work, 'suite.mjs'), 'export {}\n');
  writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'), [
    '---', 'name: fixture-reader', 'description: Read isolated fixture files', 'tools: read',
    'model: offline-workflow-entry/script', 'extensions: false', 'skills: false', 'prompt_mode: replace', '---',
    'Read only isolated fixture files and report the requested result.', '',
  ].join('\n'));
  saveScript();
  const versions = checkVersions(defaultPi, env, coverage);
  assert.equal(versions.hostVersion, '1.10.0');
  env.NODE_V8_COVERAGE = coverage;
  launch();
  const installed = (await rpc('get_commands')).commands.filter(command => command.source === 'extension');
  assert(installed.some(command => command.name === 'dynamic' && path.resolve(command.sourceInfo?.path ?? '').toLowerCase() === path.resolve(extension).toLowerCase()),
    `real Pi did not load the expected distribution ${extension}`);
  trace.push({ type: 'startup', versions, distributionDigests, extension: path.resolve(extension) });

  for (const closed of kinds) {
    const prefs = writePreference({ [keys[closed]]: false });
    assert.deepEqual(Object.fromEntries(kinds.map(kind => [keys[kind], prefs[keys[kind]]])),
      Object.fromEntries(kinds.map(kind => [keys[kind], kind !== closed])));
    trace.push({ type: 'single-false-setting', closed, values: Object.fromEntries(kinds.map(kind => [kind, prefs[keys[kind]]])) });

    // Actual ordinary-chat tool rejection for the one closed origin.
    await ordinary(closed, `blocked-${closed}`, true);
    // Both other workflow types must still be draftable through ordinary chat.
    for (const allowed of kinds.filter(kind => kind !== closed)) await ordinary(allowed, `allowed-${closed}-${allowed}`, false);

    // Explicit slash-command origin succeeds, but its next ordinary turn gets
    // no inherited ticket and is rejected while the same single setting is false.
    await explicitCommand(closed, `command-${closed}`);
    await ordinary(closed, `after-command-${closed}`, true);

    // Restore the default by removing only this key, then verify ordinary chat
    // can again prepare that kind. The other two stay explicitly true.
    const restored = writePreference();
    delete restored[keys[closed]];
    writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify(restored));
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(path.join(agent, 'forgeharness.json'), 'utf8')), keys[closed]), false);
    await ordinary(closed, `default-restored-${closed}`, false);
  }

  assert.equal(callbackFailure, undefined, callbackFailure?.message);
  assert.equal(expectedConfirm, undefined, 'unconsumed trusted workflow confirmation');
  const state = dbSnapshot();
  assert.deepEqual(state.attempts, [], 'origin gate coverage must not execute or dispatch work');
  assert.equal(proc.uiRequests('custom').length, 0, 'RPC test must not invoke custom UI');
  assertZeroRealTokens(turnUsage);
  const network = assertLoopbackOnly(networkLog);
  assert.deepEqual(network, [], 'scripted provider should not use network');
  const evidence = { schema: 'pi-forge-workflow-entry-single-origin/v1', distributionDigests, versions,
    extension: path.resolve(extension), providerRequests: providerRows().length, trace,
    confirmations: proc.uiRequests('confirm').map(event => ({ title: event.title, approved: true })),
    customUiRequests: proc.uiRequests('custom').length, realTokenUsage: 0, networkEvents: network,
    persistedWorkflowDrafts: state.workflows.length, preparedDynamicDrafts, executionAttempts: state.attempts.length };
  assert.equal(evidence.realTokenUsage, 0);
  assert.equal(await proc.stop(), 0);
  proc = undefined;
  mkdirSync(archive, { recursive: true });
  writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
  console.log(JSON.stringify({ status: 'passed', evidence: evidencePath, versions, cases: trace.filter(row => row.type !== 'startup').length,
    providerRequests: evidence.providerRequests, confirmations: evidence.confirmations.length,
    persistedWorkflowDrafts: evidence.persistedWorkflowDrafts, preparedDynamicDrafts: evidence.preparedDynamicDrafts,
    executionAttempts: evidence.executionAttempts, realTokenUsage: evidence.realTokenUsage, networkEvents: evidence.networkEvents.length }));
} catch (error) {
  console.error(JSON.stringify({ status: 'failed', error: String(error), stack: error?.stack,
    records: proc?.records?.slice(-20).map(event => ({ type: event.type, id: event.id, command: event.command, success: event.success, toolName: event.toolName, isError: event.isError, error: event.error, stopReason: event.messages?.at(-1)?.stopReason, text: event.result?.content?.map(item => item.text ?? '').join(' ').slice(0, 500) })), stderr: proc?.stderr?.().slice(-5000), trace, providerRequests: providerRows() }));
  throw error;
} finally {
  if (proc && !proc.isClosed()) await proc.stop(3000);
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
