import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertZeroRealTokens, countProviderRequests } from './hardened-env.mjs';
import {
  defaultPi,
  offlineDir,
  spawnPiRpc,
  until,
  assertOverviewPayload,
} from './rpc-harness.mjs';

// Real Pi 1.10.0 RPC acceptance for /agents against the built dist entry:
// - exact command set and source paths
// - strict cross-host overview select envelopes (plain text, <=3 lines, <=60 cols)
// - original-value / cancel / unknown / duplicate / timeout / one-pending guards
// - all six entries including Role Pool, runs fallback, real workflow state,
//   settings/schedules, diagnostics/Forge status, and top-widget RPC wording
// - zero provider traffic, tokens, network attempts and Forge state writes
//   during the menu phase (workflow state is seeded in a separate prep phase)
// - print/json host behavior for /agents

const pi = defaultPi;
const extension = path.resolve(offlineDir, '../../dist/index.js');
const providerExtension = path.join(offlineDir, 'todo-provider.js');
const root = mkdtempSync(path.join(offlineDir, '.agents-overview-rpc-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
const scriptFile = path.join(root, 'prep-script.json');
const providerLog = path.join(root, 'provider.jsonl');
const networkLog = path.join(root, 'network.jsonl');

function planInput(goal) {
  return {
    goal,
    context: 'Read-only overview fixture',
    approach: 'Draft only, no execution',
    tasks: [`Inspect ${goal}`],
    risks: 'None',
    acceptance: ['State visible in overview'],
  };
}

writeFileSync(scriptFile, JSON.stringify([
  { calls: [{ name: 'plan_write', args: { object: 'alpha', plan: planInput('Alpha draft') } }] },
  { calls: [{ name: 'plan_write', args: { object: 'beta', plan: planInput('Beta draft') } }] },
  { text: 'overview fixture ready' },
]));

function snapshotTree(dir, skip = new Set()) {
  const map = new Map();
  const walk = current => {
    for (const name of readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = path.relative(dir, full).replaceAll('\\', '/');
      if (skip.has(rel)) continue;
      const st = statSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) {
        map.set(`${rel}/`, 'dir');
        walk(full);
      } else if (st.isSymbolicLink()) {
        map.set(rel, `link:${readlinkSync(full)}`);
      } else {
        map.set(rel, `${st.size}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
      }
    }
  };
  walk(dir);
  return map;
}

function diffSnapshots(before, after) {
  const changes = [];
  for (const [key, value] of before) {
    if (!after.has(key)) changes.push({ path: key, change: 'removed' });
    else if (after.get(key) !== value) changes.push({ path: key, change: 'modified' });
  }
  for (const key of after.keys()) {
    if (!before.has(key)) changes.push({ path: key, change: 'added' });
  }
  return changes;
}

const fsState = createIsolatedEnv(root, {
  extra: {
    OFFLINE_SCRIPT_FILE: scriptFile,
    OFFLINE_PROVIDER_LOG: providerLog,
    OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe'),
  },
});
const env = fsState.env;
const versions = checkVersions(pi, env, path.join(root, 'coverage'));
const rpcArgs = [
  '--mode', 'rpc', '--session-id', 'overview-rpc-fixture', '--offline', '--approve',
  '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
  '--no-context-files', '--provider', 'offline-script', '--model', 'script',
  '--extension', providerExtension, '--extension', extension,
];
const proc = spawnPiRpc({ pi, args: rpcArgs, cwd: work, env, label: 'overview-rpc', onEvent: () => trackSelects() });
const selectLog = [];
const editorLog = [];
const notifyLog = [];
const answeredSelectIds = new Set();

function trackSelects() {
  for (const event of proc.uiRequests('select')) {
    if (selectLog.some(item => item.id === event.id)) continue;
    selectLog.push({ id: event.id, title: event.title, options: [...(event.options ?? [])] });
    assert(!answeredSelectIds.has(event.id), `duplicate request id ${event.id}`);
  }
  for (const event of proc.uiRequests('editor')) {
    if (editorLog.some(item => item.id === event.id)) continue;
    editorLog.push({ id: event.id, title: event.title, text: event.prefill ?? event.text ?? '' });
  }
  for (const event of proc.uiRequests('notify')) {
    if (notifyLog.some(item => item.id === event.id)) continue;
    notifyLog.push({ id: event.id, message: event.message, notifyType: event.notifyType });
  }
  const pending = selectLog.filter(item => !answeredSelectIds.has(item.id));
  assert(pending.length <= 1, `more than one pending select: ${JSON.stringify(pending)}`);
}

function answerSelect(event, value) {
  assert(!answeredSelectIds.has(event.id), `select ${event.id} already answered`);
  answeredSelectIds.add(event.id);
  return proc.respond(event, { value });
}

function cancelUi(event) {
  if (event.method === 'select') {
    assert(!answeredSelectIds.has(event.id), `select ${event.id} already answered`);
    answeredSelectIds.add(event.id);
  }
  return proc.respond(event, { cancelled: true });
}

async function sendCommand(id, message) {
  proc.send({ id, type: 'prompt', message });
  const response = await proc.waitResponse(id);
  assert.equal(response.success, true, `${id} command failed: ${JSON.stringify(response)}`);
  if (response.data && typeof response.data === 'object' && 'disposition' in response.data) {
    assert.equal(response.data.disposition, 'handled', `${id} was not handled as an extension command`);
  }
  return response;
}

async function expectOverview(id, message) {
  proc.send({ id, type: 'prompt', message });
  const select = await proc.waitUi('select');
  trackSelects();
  const payload = assertOverviewPayload(select);
  return { select, payload };
}

const summary = { phase: 'start' };
let exitCode;
try {
  // ---- 1. Exact extension command set and source path ----
  proc.send({ id: 'commands', type: 'get_commands' });
  const commandsResp = await proc.waitResponse('commands');
  assert.equal(commandsResp.success, true, JSON.stringify(commandsResp));
  const extensionCommands = commandsResp.data.commands.filter(command => command.source === 'extension');
  const expectedCommands = ['plan', 'goal', 'crew', 'swarm', 'dynamic', 'workflow', 'agents', 'agent', 'hooks', 'forge', 'todos'];
  const names = extensionCommands.map(command => command.name).sort();
  assert.deepEqual(names, [...expectedCommands].sort(), `extension commands mismatch: ${JSON.stringify(names)}`);
  assert.equal(new Set(names).size, expectedCommands.length);
  assert(!names.some(name => ['forge-pool','forge-desktop','swarm-accept'].includes(name) || name.startsWith('forge-pool:') || name.startsWith('todos:')));
  for (const command of extensionCommands) {
    assert.equal(path.resolve(command.sourceInfo?.path ?? '').toLowerCase(), extension.toLowerCase(), `command ${command.name} source ${command.sourceInfo?.path}`);
  }
  summary.commands = { count: names.length, names, source: extension };

  // ---- 2. Preparation phase: seed real workflow state with scripted model ----
  proc.send({ id: 'prep', type: 'prompt', message: 'Prepare the overview state fixture.' });
  const prepResp = await proc.waitResponse('prep');
  assert.equal(prepResp.success, true, JSON.stringify(prepResp));
  await proc.waitSettled();
  const prepCalls = proc.records.filter(event => event.type === 'tool_execution_end');
  assert.deepEqual(prepCalls.map(event => event.toolName), ['plan_write', 'plan_write']);
  for (const call of prepCalls) assert.equal(call.isError, false, JSON.stringify(call));
  const prepProviderTurns = countProviderRequests(providerLog);
  assert.equal(prepProviderTurns, 3);
  const prepAssistants = proc.records
    .filter(event => event.type === 'message_end' && event.message?.role === 'assistant')
    .map(event => event.message);
  assertZeroRealTokens(prepAssistants);
  summary.prep = {
    providerTurns: prepProviderTurns,
    toolCalls: prepCalls.map(call => ({ name: call.toolName, isError: call.isError })),
    tokens: prepAssistants.reduce((sum, message) => sum + (message.usage?.totalTokens ?? 0), 0),
  };

  // Snapshot all isolated files after prep; the menu phase must not change them.
  const stateBeforeMenu = snapshotTree(root);
  const recordsBeforeMenu = proc.records.length;

  // ---- 3. First overview: strict payload, timeout, cancel ----
  {
    proc.send({ id: 'ov-cancel', type: 'prompt', message: '/agents' });
    const select = await proc.waitUi('select');
    trackSelects();
    const { lines } = assertOverviewPayload(select);
    assert.equal(lines.length, 3);
    assert.match(select.title, /Subagents running0 queued0/);
    assert.match(select.title, /Workflows running0 pending2/);
    assert.match(select.title, /Schedule enabled0/);
    assert.match(select.title, /Health attention\d+/);
    const countBeforeWait = proc.records.length;
    await new Promise(resolve => setTimeout(resolve, 350));
    assert.equal(proc.records.length, countBeforeWait, 'pending select must wait without auto-advancing or notifications');
    assert.equal(selectLog.filter(item => !answeredSelectIds.has(item.id)).length, 1);
    cancelUi(select);
    const resp = await proc.waitResponse('ov-cancel');
    assert.equal(resp.success, true);
    assert.equal(proc.uiRequests('select').length, 1, 'cancel must end the command without another select');
    summary.overviewTitle = select.title;
  }

  // ---- 4. Unknown value: no action, command ends cleanly ----
  {
    const { select } = await expectOverview('ov-unknown', '/agents');
    const selectCount = proc.uiRequests('select').length;
    const editorCount = proc.uiRequests('editor').length;
    const notifyCount = proc.uiRequests('notify').length;
    answerSelect(select, '不是当前选项');
    const resp = await proc.waitResponse('ov-unknown');
    assert.equal(resp.success, true);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(proc.uiRequests('select').length, selectCount);
    assert.equal(proc.uiRequests('editor').length, editorCount);
    assert.equal(proc.uiRequests('notify').length, notifyCount);
  }

  // ---- 5. Runs category: all entries, standard lists/tree, custom fallback, duplicate response ----
  {
    proc.send({ id: 'ov-runs', type: 'prompt', message: '/agents' });
    const overview = await proc.waitUi('select');
    trackSelects();
    assertOverviewPayload(overview);
    answerSelect(overview, 'Runs');

    // Duplicate response for the already-answered overview id must be ignored.
    proc.respond(overview, { value: '不存在的重复值' });

    let runs = await proc.waitUi('select');
    trackSelects();
    assert.equal(runs.title, 'Runs\nView agents, execution tree, permissions, and steer or stop');
    assert.deepEqual(runs.options, ['Running & queued list', 'Dashboard', 'Execution tree', 'Permissions & scope', 'Swarm actions', 'Steer running agents', 'Stop agents', 'Background commands', 'Workflow inspector', 'Back']);

    // list -> empty-state notify, menu returns
    answerSelect(runs, 'Running & queued list');
    await until(() => notifyLog.some(note => note.message === 'No agents.'), 'runs empty list notify');
    runs = await proc.waitUi('select');
    trackSelects();
    assert.equal(runs.title, 'Runs\nView agents, execution tree, permissions, and steer or stop');

    // dashboard -> explicit native-TUI-only limitation, no custom component, menu continues
    answerSelect(runs, 'Dashboard');
    await until(() => notifyLog.some(note => /native TUI|RPC\/non-terminal/.test(note.message) && /dashboard/i.test(note.message)), 'dashboard fallback notify');
    runs = await proc.waitUi('select');
    trackSelects();

    // tree -> standard format select then empty state
    answerSelect(runs, 'Execution tree');
    const treeFormat = await proc.waitUi('select');
    trackSelects();
    assert.equal(treeFormat.title, 'Execution Tree Format');
    assert.deepEqual(treeFormat.options, ['Formatted Text Tree', 'Mermaid Diagram Graph', 'Raw JSON Tree']);
    answerSelect(treeFormat, 'Formatted Text Tree');
    await until(() => notifyLog.filter(note => note.message === 'No agents.').length >= 2, 'tree empty notify');
    runs = await proc.waitUi('select');
    trackSelects();

    // permissions -> native-only limitation
    answerSelect(runs, 'Permissions & scope');
    await until(() => notifyLog.some(note => /native TUI|RPC\/non-terminal/.test(note.message) && /permissions/i.test(note.message)), 'permissions fallback notify');
    runs = await proc.waitUi('select');
    trackSelects();

    // steer / abort / swarm empty feedback
    answerSelect(runs, 'Steer running agents');
    await until(() => notifyLog.some(note => note.message === 'No running agents to steer.'), 'steer empty notify');
    runs = await proc.waitUi('select');
    trackSelects();
    answerSelect(runs, 'Stop agents');
    await until(() => notifyLog.some(note => note.message === 'No running or queued agents to stop.'), 'abort empty notify');
    runs = await proc.waitUi('select');
    trackSelects();
    answerSelect(runs, 'Swarm actions');
    const swarmInput = await proc.waitUi('input');
    assert.equal(swarmInput.title, 'Agent IDs (comma-separated)');
    cancelUi(swarmInput);
    runs = await proc.waitUi('select');
    trackSelects();
    answerSelect(runs, 'Back');

    const overviewAgain = await proc.waitUi('select');
    trackSelects();
    assertOverviewPayload(overviewAgain);
    cancelUi(overviewAgain);
    const resp = await proc.waitResponse('ov-runs');
    assert.equal(resp.success, true);
    summary.runs = { selects: selectLog.length, fallbackNotifies: notifyLog.filter(note => /native TUI|RPC\/non-terminal/.test(note.message)).length };
  }

  // ---- 6. Roles category: Role Pool standard list, builtin role, create wizard cancel, templates cancel ----
  {
    proc.send({ id: 'ov-roles', type: 'prompt', message: '/agents' });
    let current = await proc.waitUi('select');
    trackSelects();
    answerSelect(current, 'Roles');

    let roles = await proc.waitUi('select');
    trackSelects();
    assert.equal(roles.title, 'Roles\nRole Pool and generated agent systems');
    assert.deepEqual(roles.options, ['Role Pool (view, edit, create)', 'Generate agent system…', 'Back']);

    // Role Pool standard list
    answerSelect(roles, 'Role Pool (view, edit, create)');
    let pool = await proc.waitUi('select');
    trackSelects();
    assert.match(pool.title, /^Role Pool \(\d+\)$/);
    assert(pool.options.some(option => option.startsWith('general-purpose ')), `missing general-purpose: ${JSON.stringify(pool.options)}`);
    assert(!pool.options.some(option => /legend/i.test(option)));
    const generalPurpose = pool.options.find(option => option.startsWith('general-purpose '));
    answerSelect(pool, generalPurpose);

    // Builtin role standard select; Back returns to the pool
    let builtin = await proc.waitUi('select');
    trackSelects();
    assert.match(builtin.title, /^Built-in role: general-purpose/);
    assert.deepEqual(builtin.options, [
      'Eject into an editable override (create without tools: all)',
      'Disable (create a pure enabled:false stub)',
      'Back',
    ]);
    answerSelect(builtin, 'Back');
    pool = await proc.waitUi('select');
    trackSelects();
    assert.match(pool.title, /^Role Pool \(\d+\)$/);
    cancelUi(pool);

    // Generate wizard in RPC stays on standard selects and returns with zero writes/model calls
    roles = await proc.waitUi('select');
    trackSelects();
    answerSelect(roles, 'Generate agent system…');
    let wizard = await proc.waitUi('select');
    trackSelects();
    assert.equal(wizard.title, 'Choose location');
    const personal = wizard.options.find(option => option.startsWith('Personal ('));
    assert(personal, `missing personal location: ${JSON.stringify(wizard.options)}`);
    answerSelect(wizard, personal);
    const descriptionInput = await proc.waitUi('editor');
    assert.match(descriptionInput.title, /^Describe the outcome/);
    cancelUi(descriptionInput);

    roles = await proc.waitUi('select');
    trackSelects();
    answerSelect(roles, 'Back');
    current = await proc.waitUi('select');
    trackSelects();
    assertOverviewPayload(current);
    cancelUi(current);
    const resp = await proc.waitResponse('ov-roles');
    assert.equal(resp.success, true);
    summary.roles = { rolePoolRows: pool.options.length, builtinMenu: true, createWizardStandard: true };
  }

  // ---- 7. Workflows: real seeded state, object selection, fresh re-read, guidance ----
  {
    proc.send({ id: 'ov-workflows', type: 'prompt', message: '/agents' });
    let current = await proc.waitUi('select');
    trackSelects();
    answerSelect(current, 'Workflows');
    let workflows = await proc.waitUi('select');
    trackSelects();
    assert.equal(workflows.title, 'Workflows\nView session status; select an existing item for available actions');
    assert.deepEqual(workflows.options, ['Plan status', 'Crew status', 'Goal status', 'Swarm status', 'Dynamic status', 'Original command usage', 'Back']);
    answerSelect(workflows, 'Plan status');

    const objectSelect = await proc.waitUi('select');
    trackSelects();
    assert.match(objectSelect.title, /^Plan · running 0 · waiting 2 · session history 2$/);
    assert.deepEqual(objectSelect.options.slice(2), ['Project information','Close status']);
    assert.equal(objectSelect.options.length,4);
    const alphaLabel = objectSelect.options.find(option => option.includes('alpha · Plan draft'));
    assert(alphaLabel, JSON.stringify(objectSelect.options));
    assert(objectSelect.options.some(option => option.includes('beta · Plan draft')));
    answerSelect(objectSelect, alphaLabel);
    const planEditor = await proc.waitUi('select');
    assert.match(planEditor.title, /^Workflow details · .*alpha/);
    assert.match(planEditor.title, /Object: alpha/);
    assert.match(planEditor.title, /Alpha draft/);
    assert.match(planEditor.title, /Inspect Alpha draft/);
    answerSelect(planEditor, 'Back');
    answerSelect(await proc.waitUi('select'), 'Close status');
    workflows = await proc.waitUi('select');
    trackSelects();
    answerSelect(workflows, 'Crew status');
    const crew = await proc.waitUi('select');
    assert.match(crew.title, /Crew · running 0 · waiting 0 · session history 0 · No active runs · Example: \/crew/);
    assert.deepEqual(crew.options,['Project information','Close status']);
    answerSelect(crew,'Close status');
    workflows = await proc.waitUi('select');
    trackSelects();
    answerSelect(workflows, 'Original command usage');
    const guidance = await proc.waitUi('editor');
    assert.equal(guidance.title, 'Workflow command usage');
    const guidanceText = guidance.prefill ?? guidance.text ?? '';
    assert.match(guidanceText, /\/plan list/);
    assert.match(guidanceText, /\/crew +status; \/crew <request> prepare; \/crew begin\|pause\|resume\|stop/);
    assert.match(guidanceText, /\/goal dashboard/);
    assert.match(guidanceText, /\/swarm +status; \/swarm <request> prepare; \/swarm begin\|pause\|resume\|stop/);
    assert.match(guidanceText, /\/dynamic +status; \/dynamic <request> prepare/);
    cancelUi(guidance);
    workflows = await proc.waitUi('select');
    trackSelects();
    answerSelect(workflows, 'Back');
    current = await proc.waitUi('select');
    trackSelects();
    assertOverviewPayload(current);
    cancelUi(current);
    const resp = await proc.waitResponse('ov-workflows');
    assert.equal(resp.success, true);
    summary.workflows = { objectOptions: objectSelect.options, renderedPlanTitle: planEditor.title };
  }

  // ---- 8. Settings & schedules: read-only navigation and disabled schedule message ----
  {
    proc.send({ id: 'ov-settings', type: 'prompt', message: '/agents' });
    let current = await proc.waitUi('select');
    trackSelects();
    answerSelect(current, 'Settings & schedules');
    let settings = await proc.waitUi('select');
    trackSelects();
    assert.equal(settings.title, 'Settings & schedules');
    assert.equal(settings.options[0], 'Settings');
    assert.equal(settings.options[1], 'Schedules');
    assert.equal(settings.options[2], 'Back');

    answerSelect(settings, 'Settings');
    const settingsMenu = await proc.waitUi('select');
    trackSelects();
    assert.equal(settingsMenu.title, 'Settings');
    assert(settingsMenu.options.length >= 1);
    cancelUi(settingsMenu);

    settings = await proc.waitUi('select');
    trackSelects();
    answerSelect(settings, 'Schedules');
    await until(() => notifyLog.some(note => /No scheduled jobs\.|Scheduling is currently disabled|scheduler is not active/.test(note.message)), 'schedules read-only notify');
    settings = await proc.waitUi('select');
    trackSelects();
    answerSelect(settings, 'Back');
    current = await proc.waitUi('select');
    trackSelects();
    assertOverviewPayload(current);
    cancelUi(current);
    const resp = await proc.waitResponse('ov-settings');
    assert.equal(resp.success, true);
    summary.settings = { menuOptions: settingsMenu.options };
  }

  // ---- 9. Diagnostics: criteria, Forge read-only status, health report ----
  {
    proc.send({ id: 'ov-diagnostics', type: 'prompt', message: '/agents' });
    let current = await proc.waitUi('select');
    trackSelects();
    answerSelect(current, 'Health & diagnostics');
    let diagnostics = await proc.waitUi('select');
    trackSelects();
    assert.equal(diagnostics.title, 'Health & diagnostics');
    assert.deepEqual(diagnostics.options, ['Health check report', 'Lightweight health criteria', 'Forge status (read-only)', 'Back']);

    answerSelect(diagnostics, 'Lightweight health criteria');
    let editor = await proc.waitUi('editor');
    assert.equal(editor.title, 'Lightweight health criteria');
    assert.match(editor.prefill ?? editor.text ?? '', /not the full health check/i);
    cancelUi(editor);

    diagnostics = await proc.waitUi('select');
    trackSelects();
    answerSelect(diagnostics, 'Forge status (read-only)');
    editor = await proc.waitUi('editor');
    assert.equal(editor.title, 'Forge status (read-only)');
    const statusText = editor.prefill ?? editor.text ?? '';
    const status = JSON.parse(statusText);
    assert.equal(status.readOnly, true);
    assert.equal(status.sessionId, 'overview-rpc-fixture');
    cancelUi(editor);

    diagnostics = await proc.waitUi('select');
    trackSelects();
    answerSelect(diagnostics, 'Health check report');
    editor = await proc.waitUi('editor');
    assert.equal(editor.title, 'Health check');
    assert.match(editor.prefill ?? editor.text ?? '', /Health/i);
    cancelUi(editor);

    diagnostics = await proc.waitUi('select');
    trackSelects();
    answerSelect(diagnostics, 'Back');
    current = await proc.waitUi('select');
    trackSelects();
    assertOverviewPayload(current);
    cancelUi(current);
    const resp = await proc.waitResponse('ov-diagnostics');
    assert.equal(resp.success, true);
    summary.diagnostics = { forgeReadOnly: status.readOnly, sessionId: status.sessionId };
  }

  // ---- 10. Top widget: RPC wording, cancel no change, explicit toggle once each direction ----
  {
    const beforeTop = snapshotTree(root);
    proc.send({ id: 'ov-top', type: 'prompt', message: '/agents' });
    let current = await proc.waitUi('select');
    trackSelects();
    answerSelect(current, 'Top widget');
    let top = await proc.waitUi('select');
    trackSelects();
    assert.match(top.title, /^Top widget: on\n/);
    assert.match(top.title, /does not render terminal widgets/);
    assert.deepEqual(top.options, ['Disable top widget', 'Back']);
    answerSelect(top, 'Back');
    current = await proc.waitUi('select');
    trackSelects();
    assert.deepEqual(
      diffSnapshots(beforeTop, snapshotTree(root)).filter(change => !change.path.startsWith('sessions/') && !change.path.endsWith('/')),
      [],
      'cancelling top-widget menu must not write settings',
    );

    // Re-enter and explicitly disable once
    answerSelect(current, 'Top widget');
    top = await proc.waitUi('select');
    trackSelects();
    const notifyBeforeDisable = notifyLog.length;
    answerSelect(top, 'Disable top widget');
    await until(() => notifyLog.slice(notifyBeforeDisable).some(note => /Agent top widget setting disabled/.test(note.message) && /does not render terminal widgets/.test(note.message)), 'top widget disabled notify');
    assert.equal(notifyLog.slice(notifyBeforeDisable).filter(note => /Agent top widget setting/.test(note.message)).length, 1);
    current = await proc.waitUi('select');
    trackSelects();
    const disableChanges = diffSnapshots(beforeTop, snapshotTree(root))
      .filter(change => !change.path.startsWith('sessions/') && !change.path.endsWith('/'));
    assert.deepEqual(disableChanges, [{ path: 'work/.pi/forgeharness.json', change: 'added' }], `unexpected toggle writes: ${JSON.stringify(disableChanges)}`);
    assert.equal(JSON.parse(readFileSync(path.join(work, '.pi', 'forgeharness.json'), 'utf8')).showAgentTopWidget, false);

    // Re-enter and explicitly enable once (restores default)
    answerSelect(current, 'Top widget');
    top = await proc.waitUi('select');
    trackSelects();
    assert.match(top.title, /^Top widget: off\n/);
    assert.deepEqual(top.options, ['Enable top widget', 'Back']);
    const notifyBeforeEnable = notifyLog.length;
    answerSelect(top, 'Enable top widget');
    await until(() => notifyLog.slice(notifyBeforeEnable).some(note => /Agent top widget setting enabled/.test(note.message) && /does not render terminal widgets/.test(note.message)), 'top widget enabled notify');
    assert.equal(notifyLog.slice(notifyBeforeEnable).filter(note => /Agent top widget setting/.test(note.message)).length, 1);
    current = await proc.waitUi('select');
    trackSelects();
    assert.equal(JSON.parse(readFileSync(path.join(work, '.pi', 'forgeharness.json'), 'utf8')).showAgentTopWidget, true);
    cancelUi(current);
    const resp = await proc.waitResponse('ov-top');
    assert.equal(resp.success, true);
    summary.topWidget = { rpcWording: true, toggles: 2, cancelWrites: 0, toggleSettingsFile: 'work/.pi/forgeharness.json' };
  }

  // ---- 11. Menu-phase invariants ----
  trackSelects();
  assert.equal(countProviderRequests(providerLog), prepProviderTurns, 'menu phase must not call the provider');
  const allAssistants = proc.records
    .filter(event => event.type === 'message_end' && event.message?.role === 'assistant')
    .map(event => event.message);
  assertZeroRealTokens(allAssistants);
  assert.deepEqual(readJsonl(networkLog), [], 'menu phase must not attempt outbound network');
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  assert(!/failed to load extension|extension.*error|extensions? failed/i.test(proc.stderr()), proc.stderr());
  const stateAfterMenu = snapshotTree(root);
  const stateChanges = diffSnapshots(stateBeforeMenu, stateAfterMenu);
  // Pi may append extension command turns to its session log and may flush
  // its jiti TS-loader compilation cache (tmp/jiti/*.mjs, module-path-keyed);
  // the only Forge work-file write permitted during the menu phase is the
  // explicit top-widget toggle.
  const unexpectedChanges = stateChanges.filter(change =>
    !change.path.startsWith('sessions/') &&
    !change.path.startsWith('tmp/jiti/') &&
    !change.path.endsWith('/') &&
    change.path !== 'work/.pi/forgeharness.json');
  summary.menuPhase = {
    providerTurns: countProviderRequests(providerLog),
    providerDelta: countProviderRequests(providerLog) - prepProviderTurns,
    tokens: allAssistants.reduce((sum, message) => sum + (message.usage?.totalTokens ?? 0), 0),
    blockedOutboundAttempts: 0,
    extensionErrors: 0,
    selects: selectLog.length,
    editors: editorLog.length,
    notifies: notifyLog.length,
    sessionLogChanges: stateChanges.filter(change => change.path.startsWith('sessions/')).map(change => change.path),
    unexpectedStateChanges: unexpectedChanges,
  };
  assert.deepEqual(unexpectedChanges, [], `unexpected state writes during menu phase: ${JSON.stringify(unexpectedChanges)}`);
  assert(proc.records.length > recordsBeforeMenu);

  exitCode = await proc.stop();
  assert.equal(exitCode, 0, `rpc exit ${exitCode}: ${proc.stderr()}`);

  // ---- 12. Print and JSON hosts: /agents completes without interaction, analysis or protocol noise ----
  summary.hosts = {};
  for (const mode of ['print', 'json']) {
    const hostRoot = mkdtempSync(path.join(offlineDir, `.agents-overview-${mode}-`));
    const hostWork = path.join(hostRoot, 'work');
    mkdirSync(hostWork, { recursive: true });
    const hostLog = path.join(hostRoot, 'provider.jsonl');
    const hostFs = createIsolatedEnv(hostRoot, {
      extra: {
        OFFLINE_SCRIPT_FILE: scriptFile,
        OFFLINE_PROVIDER_LOG: hostLog,
        OPENCODE_CUA_DRIVER_CMD: path.join(hostRoot, 'missing-driver.exe'),
      },
    });
    const hostArgs = [
      '-p', ...(mode === 'json' ? ['--mode', 'json'] : []),
      '--no-session', '--offline', '--approve',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
      '--no-context-files', '--provider', 'offline-script', '--model', 'script',
      '--extension', providerExtension, '--extension', extension,
      '--', '/agents',
    ];
    const quoted = [pi, ...hostArgs].map(v => `"${String(v).replaceAll('"', '""')}"`).join(' ');
    const started = Date.now();
    const run = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
      cwd: hostWork,
      env: hostFs.env,
      encoding: 'utf8',
      timeout: 45000,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
    const stdout = run.stdout ?? '';
    const stderr = run.stderr ?? '';
    try {
      assert.equal(run.error, undefined, `${mode} spawn error: ${String(run.error)}`);
      assert.equal(run.status, 0, `${mode} exit ${run.status}: ${stderr}`);
      assert.equal(countProviderRequests(hostLog), 0, `${mode} /agents must not call the provider`);
      assert.deepEqual(readJsonl(hostFs.networkLog), [], `${mode} /agents must not attempt network`);
      assert(!/extension_ui_request|"type":"select"/.test(stdout), `${mode} stdout must not contain protocol select traffic: ${stdout}`);
      if (mode === 'json') {
        // Every non-empty stdout line must remain valid JSON (no stray interactive protocol).
        for (const line of stdout.split('\n').map(value => value.trim()).filter(Boolean)) {
          assert.doesNotThrow(() => JSON.parse(line), `json mode emitted non-JSON line: ${line}`);
        }
      }
      assert(!/failed to load extension|extension.*error/i.test(stderr), `${mode} stderr: ${stderr}`);
      summary.hosts[mode] = { status: run.status, stdoutBytes: stdout.length, providerTurns: 0, elapsedMs: Date.now() - started };
    } finally {
      rmSync(hostRoot, { recursive: true, force: true });
    }
  }

  summary.exists = existsSync(providerLog);
  console.log(JSON.stringify({ versions, entry: extension, ...summary }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    stderr: proc.stderr(),
    network: readJsonl(networkLog),
    provider: readJsonl(providerLog),
    recent: proc.records.slice(-25),
    selects: selectLog.slice(-12),
    editors: editorLog.slice(-8),
    notifies: notifyLog.slice(-20),
  }, null, 2));
  await proc.kill();
  rmSync(root, { recursive: true, force: true });
  throw error;
} finally {
  await proc.stop().catch(() => {});
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
