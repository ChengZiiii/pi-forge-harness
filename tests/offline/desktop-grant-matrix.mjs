import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertZeroRealTokens } from './hardened-env.mjs';
import { spawnPiRpc } from './rpc-harness.mjs';

// Real Pi 1.10.0 RPC + real cua-driver acceptance for session authorization:
// the main session runs the same seven actions under no grant, read-only,
// background-input-only, full grant and revoked, checking the 9/4/7/0 dialog
// counts, exact permission classes, audit suffixes, user-confirmed command
// dialogs and status. Scripted provider only; owned fixture window; isolated env.

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const sourceDriverDir = path.join(process.env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin');
const root = mkdtempSync(path.join(here, '.desktop-grant-'));
const providerExtension = path.join(here, 'native-desktop-provider.js');

function messageOf(event) {
  const content = event.result?.content;
  if (Array.isArray(content)) return content.filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');
  return JSON.stringify(event.result ?? '');
}
function imagesOf(event) { return (event.result?.content ?? []).filter(part => part.type === 'image'); }

const PHASES = [
  { name: 'none', command: null, expectedDialogs: 9, scope: 'none' },
  { name: 'read', command: '/forge computer-use limit', expectedDialogs: 4, scope: 'read' },
  { name: 'background', command: '/forge computer-use limit background', expectedDialogs: 7, scope: 'background-input' },
  { name: 'all', command: '/forge computer-use allow', expectedDialogs: 0, scope: 'all' },
  { name: 'revoked', command: '/forge computer-use revoke', expectedDialogs: 9, scope: 'none' },
];

let form;
let targetPid;
let proc;
let untrustedProc;
let failure;
const commandConfirms = [];
const permissionConfirms = [];
const planConfirms = [];
const permissionFailures = [];
const unexpectedDialogs = [];
let commandConfirmDecision = true;
let expectedPermissionTitles = [];

function expectedTitles(scope) {
  const read = 'Desktop permission: computer:read';
  const fg = 'Desktop permission: computer:foreground';
  const base = 'Desktop permission: computer';
  const readActions = [read, read, read, read, read]; // list, capture ax, capture vision, zoom, final capture
  const inputActions = [fg, base, fg, base]; // type fg/base, key fg/base
  if (scope === 'none' || scope === 'revoked') {
    return [read, read, read, read, fg, base, fg, base, read];
  }
  if (scope === 'read') return inputActions;
  if (scope === 'background-input') return [read, read, read, read, fg, fg, read];
  if (scope === 'all') return [];
  throw new Error(`unknown scope ${scope}`);
}

try {
  const agent = path.join(root, 'agent');
  const work = path.join(root, 'work');
  mkdirSync(work, { recursive: true });
  const scriptFile = path.join(root, 'script.json');
  const providerLog = path.join(root, 'provider.jsonl');
  const env = createIsolatedEnv(root, {
    extra: {
      OFFLINE_SCRIPT_FILE: scriptFile,
      OFFLINE_TURN_FILE: path.join(root, 'turn.txt'),
      OFFLINE_PROVIDER_LOG: providerLog,
    },
  }).env;
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));

  const driverDir = path.join(env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin');
  cpSync(sourceDriverDir, driverDir, { recursive: true, dereference: true });
  const driver = path.join(driverDir, 'cua-driver.exe');
  assert(existsSync(driver), `copied driver missing: ${driver}`);
  env.PATH = String(env.PATH || '').split(';').filter(entry => !/cua-driver/i.test(entry)).join(';');
  const manifest = JSON.parse(spawnSync(driver, ['manifest'], { encoding: 'utf8', timeout: 20000, windowsHide: true }).stdout.split(/\r?\n/).filter(line => line.trim().startsWith('{')).pop());
  assert.equal(manifest.binary_version, '0.28.2');
  assert.equal(path.resolve(manifest.mcp_invocation.command).toLowerCase(), path.resolve(driver).toLowerCase());

  const smokeFile = path.join(root, 'smoke.txt');
  writeFileSync(smokeFile, '');
  const formScript = path.join(root, 'form.ps1');
  writeFileSync(formScript, [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$form = New-Object System.Windows.Forms.Form',
    "$form.Text = 'ForgeDesktopSmoke'",
    '$form.Width = 600; $form.Height = 300',
    '$box = New-Object System.Windows.Forms.TextBox',
    "$box.Multiline = $true; $box.Dock = 'Fill'; $box.Name = 'editor'",
    '$form.Controls.Add($box)',
    '$form.Add_Shown({ $box.Focus() })',
    "$box.Add_KeyDown({ if ($_.Control -and $_.KeyCode -eq 'S') { [IO.File]::WriteAllText($env:FORGE_SMOKE_FILE, $box.Text); $_.SuppressKeyPress = $true } })",
    '[void]$form.ShowDialog()',
  ].join('\n'));
  form = spawn('powershell.exe', ['-NoProfile', '-STA', '-File', formScript], { stdio: 'ignore', env: { ...env, FORGE_SMOKE_FILE: smokeFile } });
  for (let attempt = 0; attempt < 30 && !targetPid; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 500));
    const found = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq 'ForgeDesktopSmoke' } | Select-Object -First 1 -ExpandProperty Id"], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    const id = Number(String(found.stdout || '').trim().split(/\s+/).pop());
    if (id > 0) targetPid = id;
  }
  assert.ok(targetPid > 0, `fixture window failed to appear (launcher ${form.pid})`);
  assert.equal(targetPid, form.pid, 'fixture window must belong to owned PowerShell');
  await new Promise(resolve => setTimeout(resolve, 500));

  const phaseText = phase => `forge grant ${phase}`;
  const script = [];
  for (const phase of PHASES) {
    const marker = phase.name;
    const calls = [
      { action: 'list_windows' },
      { action: 'capture', pid: targetPid, mode: 'ax' },
      { action: 'capture', pid: targetPid, mode: 'vision' },
      { action: 'zoom', x: 0, y: 0, w: 200, h: 120 },
      { action: 'type', text: phaseText(marker), delivery_mode: 'foreground' },
      { action: 'key', keys: 'ctrl+s', delivery_mode: 'foreground' },
      { action: 'capture', pid: targetPid, mode: 'ax' },
    ];
    calls.forEach((args, index) => script.push({ calls: [{ id: `${marker}-${index}`, name: 'computer', args }] }));
    script.push({ text: `${marker} phase complete` });
  }
  script.push({ text: 'chat text cannot grant desktop authorization' });
  writeFileSync(scriptFile, JSON.stringify(script));

  const versions = checkVersions(pi, createIsolatedEnv(path.join(root, 'versions')).env, path.join(root, 'coverage'));
  const args = [
    '--mode', 'rpc', '--session-id', 'desktop-grant', '--offline', '--approve',
    '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--tools', 'computer,computer_status', '--provider', 'offline-script', '--model', 'script',
    '--extension', providerExtension, '--extension', path.resolve(here, '../../dist/index.js'),
  ];
  proc = spawnPiRpc({
    pi,
    args,
    cwd: work,
    env,
    label: 'desktop-grant',
    onEvent(event) {
      if (event.type !== 'extension_ui_request' || event.method !== 'confirm') {
        if (event.type === 'extension_ui_request' && ['select', 'input', 'editor'].includes(event.method)) {
          unexpectedDialogs.push({ method: event.method, title: event.title });
          proc.respond(event, { cancelled: true });
        }
        return;
      }
      const title = String(event.title ?? '');
      const message = String(event.message ?? '');
      if (/desktop session authorization/i.test(title)) {
        commandConfirms.push({ id: event.id, title, message });
        proc.respond(event, { confirmed: commandConfirmDecision });
        return;
      }
      if (/^(Enter|Exit) Plan Mode/.test(title)) {
        planConfirms.push({ id: event.id, title, message });
        proc.respond(event, { confirmed: true });
        return;
      }
      const expected = expectedPermissionTitles.shift();
      const row = { id: event.id, title, message };
      permissionConfirms.push(row);
      let ok = true;
      const fail = reason => { ok = false; permissionFailures.push({ index: permissionConfirms.length - 1, title, reason }); };
      if (!expected) fail('unexpected extra permission dialog');
      else if (title !== expected) fail(`title ${JSON.stringify(title)} != ${JSON.stringify(expected)}`);
      if (!message.includes('Requester: main session')) fail('missing requester');
      if (!message.includes('Scope: this single action only')) fail('missing single-action scope');
      if (!/Permission: computer(?::read|:foreground)?/.test(message)) fail('missing permission line');
      if (!/Action: /.test(message)) fail('missing action line');
      if (!/Foreground: (yes|no)/.test(message)) fail('missing foreground flag');
      proc.respond(event, { confirmed: ok });
    },
  });

  const waitCommand = async (id, message, decision = true) => {
    commandConfirmDecision = decision;
    const start = proc.records.length;
    const providerBefore = readJsonl(providerLog).length;
    proc.send({ id, type: 'prompt', message });
    const response = await proc.waitRecordFrom(start, e => e.type === 'response' && e.id === id, `response ${id}`);
    assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
    const notifies = proc.records.slice(start).filter(e => e.type === 'response' === false && e.type === 'extension_ui_request' && e.method === 'notify');
    const confirms = commandConfirms.slice();
    assert.equal(readJsonl(providerLog).length, providerBefore, `${message} must not call the model provider`);
    return { notifies, start, confirms };
  };
  const lastNotifyJson = (notifies) => {
    const last = notifies.at(-1);
    assert(last, `missing notify for ${JSON.stringify(notifies)}`);
    try { return JSON.parse(last.message); } catch { return last.message; }
  };

  const commandsStart = proc.records.length;
  proc.send({ id: 'commands', type: 'get_commands' });
  const commands = await proc.waitRecordFrom(commandsStart, e => e.type === 'response' && e.id === 'commands', 'get_commands');
  assert.equal(commands.success, true);
  const commandNames = commands.data.commands.map(command => command.name);
  assert.equal(commandNames.filter(name => name === 'forge').length, 1);
  assert(!commandNames.includes('computer-use') && !commandNames.includes('forge-desktop'), `unexpected command surface: ${JSON.stringify(commandNames)}`);

  const phaseResults = [];
  const confirmMark = { command: 0, permission: 0 };
  for (const phase of PHASES) {
    expectedPermissionTitles = expectedTitles(phase.scope);
    const commandRecord = {};
    if (phase.command) {
      const id = `cmd-${phase.name}`;
      const { notifies } = await waitCommand(id, phase.command);
      const commandConfirmsThis = commandConfirms.slice(confirmMark.command);
      assert.equal(commandConfirmsThis.length, 1, `${phase.command} must show exactly one user confirmation dialog`);
      const confirm = commandConfirmsThis[0];
      assert.match(confirm.title, /desktop session authorization/i);
      assert.match(confirm.message, /Current scope:/);
      assert.match(confirm.message, /New scope:/);
      assert.match(confirm.message, /Applies to: this main session and its eligible Workers/);
      assert.match(confirm.message, /Duration: in memory until \/forge computer-use revoke/);
      assert.match(confirm.message, /Still enforced: trusted project/);
      assert.match(confirm.message, /role\/seat limits/i);
      const reply = lastNotifyJson(notifies);
      assert.equal(reply.updated, true, `${phase.command} reply: ${JSON.stringify(reply)}`);
      assert.equal(reply.requested, phase.scope, `${phase.command} requested scope`);
      assert.equal(reply.authorization.scope, phase.scope, `${phase.command} effective scope`);
      assert.match(reply.authorization.commands.revoke, /\/forge computer-use revoke/);
      commandRecord.title = confirm.title;
      commandRecord.messageSummary = confirm.message.split('\n').slice(0, 5);
      commandRecord.reply = { updated: reply.updated, requested: reply.requested, scope: reply.authorization.scope };
      confirmMark.command = commandConfirms.length;
    }
    // Confirm /forge status reflects the scope without calling the model.
    const statusCmd = await waitCommand(`status-${phase.name}`, '/forge status');
    const statusReply = lastNotifyJson(statusCmd.notifies);
    assert.equal(statusReply.desktop?.authorization?.scope, phase.scope, `status scope after ${phase.name}: ${JSON.stringify(statusReply.desktop?.authorization)}`);
    assert.match(statusReply.desktop.authorization.commands.revoke, /\/forge computer-use revoke/);
    assert.equal(readJsonl(providerLog).length, PHASES.reduce((n, _p, i) => n + (i < PHASES.indexOf(phase) ? 8 : 0), 0), 'status must not call the model provider');

    const promptStart = proc.records.length;
    const promptId = `actions-${phase.name}`;
    proc.send({ id: promptId, type: 'prompt', message: `Run seven actions for ${phase.name}.` });
    const promptResp = await proc.waitRecordFrom(promptStart, e => e.type === 'response' && e.id === promptId, `prompt ${promptId}`);
    assert.equal(promptResp.success, true, JSON.stringify(promptResp));
    await proc.waitRecordFrom(promptStart, e => e.type === 'agent_settled', `settled ${promptId}`, { timeout: 180000 });
    const phaseDialogs = permissionConfirms.slice(confirmMark.permission);
    assert.equal(phaseDialogs.length, phase.expectedDialogs, `${phase.name}: expected ${phase.expectedDialogs} dialogs, got ${JSON.stringify(phaseDialogs.map(row => row.title))}`);
    assert.equal(permissionFailures.length, 0, JSON.stringify(permissionFailures));
    assert.equal(new Set(phaseDialogs.map(row => row.id)).size, phaseDialogs.length, 'permission dialog ids must be unique');
    confirmMark.permission = permissionConfirms.length;
    const actions = proc.records.slice(promptStart).filter(e => e.type === 'tool_execution_end' && e.toolName === 'computer');
    assert.equal(actions.length, 7, `${phase.name}: expected 7 computer results, got ${actions.length}`);
    const texts = actions.map(messageOf);
    assert.match(texts[0], /ForgeDesktopSmoke/);
    assert.match(texts[0], /pid /);
    assert.match(texts[1], /capture\(ax\).*ForgeDesktopSmoke.*ok/i);
    assert.match(texts[2], /capture\(vision\).*ForgeDesktopSmoke.*ok/i);
    assert.equal(imagesOf(actions[2]).length, 1, `${phase.name}: vision capture image`);
    assert.match(texts[3], /zoom\(0,0,200,120\)/);
    assert.equal(imagesOf(actions[3]).length, 1, `${phase.name}: zoom image`);
    assert.match(texts[4], /"ok":true/, `${phase.name}: type ok`);
    assert.match(texts[5], /"ok":true/, `${phase.name}: key ok`);
    assert.match(texts[6], /forge grant/, `${phase.name}: final capture should read the edited textbox`);
    const suffix = 'Desktop authorization: session grant';
    if (phase.scope === 'none') {
      assert(texts.every(text => !text.includes(suffix)), `${phase.name}: no grant suffix expected`);
    } else if (phase.scope === 'read') {
      for (const i of [0, 1, 2, 3, 6]) assert.match(texts[i], /session grant \(read\) waived computer:read/);
      for (const i of [4, 5]) assert(!texts[i].includes(suffix), `${phase.name} action ${i} must not claim waiver: ${texts[i].slice(-200)}`);
    } else if (phase.scope === 'background-input') {
      for (const i of [0, 1, 2, 3, 6]) assert(!texts[i].includes(suffix), `${phase.name} action ${i} must not claim read waiver: ${texts[i].slice(-200)}`);
      for (const i of [4, 5]) assert.match(texts[i], /session grant \(background-input\) waived computer(?!:)/);
    } else if (phase.scope === 'all') {
      assert(texts.every(text => text.includes('session grant (all) waived')));
    }
    assert.equal(readJsonl(providerLog).length, (PHASES.indexOf(phase) + 1) * 8, `${phase.name}: provider turns`);
    phaseResults.push({
      name: phase.name,
      scope: phase.scope,
      dialogs: phaseDialogs.map(row => row.title),
      dialogCount: phaseDialogs.length,
      waivedLines: texts.map(text => (text.match(/Desktop authorization: .*/) ?? [''])[0]).filter(Boolean),
      command: phase.command ? commandRecord : null,
      statusScope: phase.scope,
    });
  }

  // Denied command confirmation and invalid usage must not change scope or call the model.
  expectedPermissionTitles = [];
  commandConfirmDecision = false;
  const denyStart = proc.records.length;
  proc.send({ id: 'deny-allow', type: 'prompt', message: '/forge computer-use allow' });
  const denyResp = await proc.waitRecordFrom(denyStart, e => e.type === 'response' && e.id === 'deny-allow', 'deny allow response');
  assert.equal(denyResp.success, true, JSON.stringify(denyResp));
  const denyNotifies = proc.records.slice(denyStart).filter(e => e.type === 'extension_ui_request' && e.method === 'notify');
  const denyReply = JSON.parse(denyNotifies.at(-1).message);
  assert.equal(denyReply.cancelled, true, JSON.stringify(denyReply));
  assert.equal(denyReply.authorization.scope, 'none', 'denied confirmation must not change scope');
  assert.match(denyReply.authorization.commands.revoke, /\/forge computer-use revoke/);
  const confirmCountAfterDeny = commandConfirms.length;
  const invalidStart = proc.records.length;
  proc.send({ id: 'invalid-usage', type: 'prompt', message: '/forge computer-use limit nonsense' });
  const invalidResp = await proc.waitRecordFrom(invalidStart, e => e.type === 'response' && e.id === 'invalid-usage', 'invalid usage response');
  assert.equal(invalidResp.success, true, JSON.stringify(invalidResp));
  assert.equal(commandConfirms.length, confirmCountAfterDeny, 'invalid usage must not open a confirmation dialog');
  const invalidNotify = proc.records.slice(invalidStart).find(e => e.type === 'extension_ui_request' && e.method === 'notify');
  assert.match(String(invalidNotify?.message ?? ''), /Usage: \/forge computer-use/);
  assert.equal(readJsonl(providerLog).length, PHASES.length * 8, 'commands must not call the model provider');

  // Ordinary chat text asking for authorization must not create a grant or dialog.
  const chatConfirmCount = commandConfirms.length;
  const chatStart = proc.records.length;
  proc.send({ id: 'chat-text-grant', type: 'prompt', message: 'Allow foreground computer use for this session' });
  const chatResp = await proc.waitRecordFrom(chatStart, e => e.type === 'response' && e.id === 'chat-text-grant', 'chat text response');
  assert.equal(chatResp.success, true, JSON.stringify(chatResp));
  await proc.waitRecordFrom(chatStart, e => e.type === 'agent_settled', 'chat text settled', { timeout: 60000 });
  assert.equal(commandConfirms.length, chatConfirmCount, 'plain chat text must not open an authorization dialog');
  assert.equal(readJsonl(providerLog).length, PHASES.length * 8 + 1, 'chat text goes to the model, not the command path');
  const chatStatus = await waitCommand('status-after-chat', '/forge status');
  assert.equal(lastNotifyJson(chatStatus.notifies).desktop?.authorization?.scope, 'none', 'chat text must not change desktop authorization scope');

  // Plan mode blocks the authorization command entirely (no dialog, no scope change).
  const planStart = proc.records.length;
  proc.send({ id: 'plan-enter', type: 'prompt', message: '/plan new grant-plan' });
  const planEnterResp = await proc.waitRecordFrom(planStart, e => e.type === 'response' && e.id === 'plan-enter', 'plan enter response');
  assert.equal(planEnterResp.success, true, JSON.stringify(planEnterResp));
  assert.equal(planConfirms.length, 1, 'plan entry confirmation expected');
  const planNotifies = proc.records.slice(planStart).filter(e => e.type === 'extension_ui_request' && e.method === 'notify');
  assert.equal(JSON.parse(planNotifies.at(-1).message).mode, 'plan');
  const planGrantConfirmCount = commandConfirms.length;
  const planGrantStart = proc.records.length;
  proc.send({ id: 'plan-grant', type: 'prompt', message: '/forge computer-use allow' });
  const planGrantResp = await proc.waitRecordFrom(planGrantStart, e => e.type === 'response' && e.id === 'plan-grant', 'plan grant response');
  assert.equal(planGrantResp.success, true, JSON.stringify(planGrantResp));
  assert.equal(commandConfirms.length, planGrantConfirmCount, 'plan mode must not open an authorization dialog');
  const planGrantNotify = proc.records.slice(planGrantStart).find(e => e.type === 'extension_ui_request' && e.method === 'notify');
  assert.match(String(planGrantNotify?.message ?? ''), /not allowed while the session mode is plan/i);
  const planExitStart = proc.records.length;
  proc.send({ id: 'plan-exit', type: 'prompt', message: '/plan exit' });
  const planExitResp = await proc.waitRecordFrom(planExitStart, e => e.type === 'response' && e.id === 'plan-exit', 'plan exit response');
  assert.equal(planExitResp.success, true, JSON.stringify(planExitResp));
  assert.equal(planConfirms.length, 2, 'plan exit confirmation expected');
  const planStatus = await waitCommand('status-after-plan', '/forge status');
  assert.equal(lastNotifyJson(planStatus.notifies).desktop?.authorization?.scope, 'none', 'plan refusal must not change desktop authorization scope');
  assert.equal(readJsonl(providerLog).length, PHASES.length * 8 + 1, 'plan commands must not call the model provider');

  const saved = readFileSync(smokeFile, 'utf8');
  assert.equal(saved, PHASES.map(phase => phaseText(phase.name)).join(''), `saved text must contain each phase input exactly once: ${JSON.stringify(saved)}`);

  assert.equal(unexpectedDialogs.length, 0, JSON.stringify(unexpectedDialogs));
  assert.equal(permissionFailures.length, 0, JSON.stringify(permissionFailures));
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  assert.equal(failure, undefined, String(failure || ''));
  assertZeroRealTokens(proc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message));
  assert.deepEqual(readJsonl(path.join(root, 'network.jsonl')), [], 'zero outbound network attempts');

  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `Pi exit ${exitCode}: ${proc.stderr()}`);

  // An untrusted project must refuse the authorization command before any confirmation dialog.
  const untrustedRoot = path.join(root, 'untrusted');
  const untrustedWork = path.join(untrustedRoot, 'work');
  mkdirSync(untrustedWork, { recursive: true });
  const untrustedEnv = createIsolatedEnv(untrustedRoot, {
    extra: {
      OFFLINE_SCRIPT_FILE: path.join(untrustedRoot, 'script.json'),
      OFFLINE_TURN_FILE: path.join(untrustedRoot, 'turn.txt'),
      OFFLINE_PROVIDER_LOG: path.join(untrustedRoot, 'provider.jsonl'),
    },
  }).env;
  writeFileSync(path.join(untrustedRoot, 'script.json'), '[]');
  writeFileSync(path.join(untrustedRoot, 'agent', 'settings.json'), JSON.stringify({ defaultProjectTrust: 'never' }));
  const untrustedConfirms = [];
  untrustedProc = spawnPiRpc({
    pi,
    args: [
      '--mode', 'rpc', '--session-id', 'desktop-grant-untrusted', '--offline',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
      '--tools', 'computer,computer_status', '--provider', 'offline-script', '--model', 'script',
      '--extension', providerExtension, '--extension', path.resolve(here, '../../dist/index.js'),
    ],
    cwd: untrustedWork,
    env: untrustedEnv,
    label: 'desktop-grant-untrusted',
    onEvent(event) {
      if (event.type === 'extension_ui_request' && event.method === 'confirm') {
        untrustedConfirms.push({ id: event.id, title: event.title });
        untrustedProc.respond(event, { confirmed: true });
      }
    },
  });
  const untrustedStart = untrustedProc.records.length;
  untrustedProc.send({ id: 'untrusted-allow', type: 'prompt', message: '/forge computer-use allow' });
  const untrustedResp = await untrustedProc.waitRecordFrom(untrustedStart, e => e.type === 'response' && e.id === 'untrusted-allow', 'untrusted allow response');
  assert.equal(untrustedResp.success, true, JSON.stringify(untrustedResp));
  assert.equal(untrustedConfirms.length, 0, 'untrusted project must not open an authorization dialog');
  const untrustedNotifies = untrustedProc.records.slice(untrustedStart).filter(e => e.type === 'extension_ui_request' && e.method === 'notify');
  assert(untrustedNotifies.some(e => /trusted interactive session/i.test(String(e.message ?? ''))), JSON.stringify(untrustedNotifies));
  const untrustedStatusStart = untrustedProc.records.length;
  untrustedProc.send({ id: 'untrusted-status', type: 'prompt', message: '/forge status' });
  await untrustedProc.waitRecordFrom(untrustedStatusStart, e => e.type === 'response' && e.id === 'untrusted-status', 'untrusted status response');
  const untrustedStatus = untrustedProc.records.slice(untrustedStatusStart).filter(e => e.type === 'extension_ui_request' && e.method === 'notify').at(-1);
  assert.equal(JSON.parse(untrustedStatus.message).desktop?.authorization?.scope, 'none');
  assert.equal(readJsonl(path.join(untrustedRoot, 'provider.jsonl')).length, 0, 'untrusted command must not call the model provider');
  const untrustedExit = await untrustedProc.stop();
  assert.equal(untrustedExit, 0, `untrusted Pi exit ${untrustedExit}: ${untrustedProc.stderr()}`);

  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => setTimeout(resolve, 1200));
  const leftover = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `@(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like '*${root.replaceAll("\\", "/").replaceAll("'", "''")}*' -or $_.CommandLine -like '*${root.replaceAll("\\", "\\\\").replaceAll("'", "''")}*') }).Count`], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(Number(String(leftover.stdout || '').trim().split(/\s+/).pop()), 0, `leftover fixture processes: ${leftover.stdout}`);

  const lockFile = path.join(root, '.pi', 'forge', 'v1', 'desktop.sqlite');
  assert(existsSync(lockFile), 'qualified requests must create desktop lock');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(lockFile);
  const lockCount = Number(db.prepare('SELECT COUNT(*) AS c FROM desktop_lock').get().c);
  db.close();
  assert.equal(lockCount, 0, 'desktop lock rows must be released');

  console.log(JSON.stringify({
    versions,
    entry: path.resolve(here, '../../dist/index.js'),
    driver: { path: driver, version: manifest.binary_version, canonicalCopy: true },
    target: { pid: targetPid, ownedByFixture: true },
    commandDialogs: commandConfirms.map(row => ({ title: row.title, lines: row.message.split('\n').slice(0, 5) })),
    deniedCommand: { cancelled: denyReply.cancelled, scope: denyReply.authorization.scope },
    invalidUsageRejected: true,
    chatTextNoGrant: { scopeAfterChat: 'none', commandDialogs: 0 },
    planModeRefusal: { blocked: true, dialog: 0, scopeAfter: 'none' },
    untrustedProjectRefusal: { blocked: true, dialog: 0, scopeAfter: 'none' },
    phases: phaseResults,
    saved,
    providerTurns: readJsonl(providerLog).length,
    network: readJsonl(path.join(root, 'network.jsonl')),
    realInference: 0,
    lockRows: lockCount,
  }, null, 2));
} catch (error) {
  console.error(error.stack || String(error));
  if (proc) console.error(JSON.stringify({ recent: proc.records.slice(-15), stderr: proc.stderr() }, null, 2));
  process.exitCode = 1;
} finally {
  try { await proc?.stop?.(); } catch { /* best effort */ }
  try { await untrustedProc?.stop?.(); } catch { /* best effort */ }
  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
