import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertZeroRealTokens } from './hardened-env.mjs';
import { spawnPiRpc } from './rpc-harness.mjs';

// Real cua-driver acceptance for the global computer-use settings switch.
// Drives the real `/agents -> 设置与定时任务 -> 设置 -> Computer use` menu over
// RPC (no model calls), verifies the global-only setting file, then runs seven
// real desktop actions on a self-owned blank WinForms window with ZERO
// confirmation dialogs. Toggles the switch off through the same menu and
// verifies refusal before dispatch. Uses a copied canonical driver in the
// isolated LOCALAPPDATA, loopback scripted provider only, zero real tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const sourceDriverDir = path.join(process.env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin');
const root = mkdtempSync(path.join(here, '.desktop-'));

function walkFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}
function imageSize(base64, mime) {
  const buf = Buffer.from(base64, 'base64');
  assert(buf.length > 24, 'image bytes too small');
  if (buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length, mime };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) { offset++; continue; }
      const marker = buf[offset + 1];
      const length = buf.readUInt16BE(offset + 2);
      if ([0xc0, 0xc1, 0xc2, 0xc3].includes(marker)) {
        return { format: 'jpeg', width: buf.readUInt16BE(offset + 7), height: buf.readUInt16BE(offset + 5), bytes: buf.length, mime };
      }
      offset += 2 + Math.max(2, length);
    }
  }
  throw new Error(`unsupported capture image format (${mime})`);
}
function contentOf(event) { return event.result?.content ?? []; }
function textOf(event) { return contentOf(event).filter(part => part.type === 'text').map(part => part.text ?? '').join('\n'); }
function imagesOf(event) { return contentOf(event).filter(part => part.type === 'image'); }

let form;
let targetPid;
let proc;
try {
  const agent = path.join(root, 'agent');
  const work = path.join(root, 'work');
  mkdirSync(agent, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  const network = path.join(root, 'network.jsonl');
  const provider = path.join(root, 'provider.jsonl');
  const scriptFile = path.join(root, 'script.json');
  const turnFile = path.join(root, 'turn.txt');
  const env = createIsolatedEnv(root, {
    extra: {
      OFFLINE_SCRIPT_FILE: scriptFile,
      OFFLINE_TURN_FILE: turnFile,
      OFFLINE_PROVIDER_LOG: provider,
      NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"`,
    },
  }).env;
  const globalSettings = path.join(env.PI_CODING_AGENT_DIR, 'forgeharness.json');
  const projectSettings = path.join(work, '.pi', 'forgeharness.json');
  const lockPath = path.join(root, '.pi', 'forge', 'v1', 'desktop.sqlite');
  assert.equal(existsSync(globalSettings), false, 'computer use must start with no global setting');

  // Copy the real driver into the isolated canonical installer location.
  const driverDir = path.join(env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin');
  cpSync(sourceDriverDir, driverDir, { recursive: true, dereference: true });
  const driver = path.join(driverDir, 'cua-driver.exe');
  assert(existsSync(driver), `copied driver missing: ${driver}`);
  env.PATH = String(env.PATH || '').split(';').filter(entry => !/cua-driver/i.test(entry)).join(';');
  const manifest = JSON.parse(spawnSync(driver, ['manifest'], { encoding: 'utf8', timeout: 20000, windowsHide: true }).stdout.split(/\r?\n/).filter(line => line.trim().startsWith('{')).pop());
  assert.equal(manifest.binary_version, '0.28.2');
  assert.equal(path.resolve(manifest.mcp_invocation.command).toLowerCase(), path.resolve(driver).toLowerCase());

  // Self-owned blank WinForms window with a textbox that saves its text on Ctrl+S.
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
  assert.ok(targetPid > 0, `test window failed to appear (launcher ${form.pid})`);
  assert.equal(targetPid, form.pid, 'window must belong to the fixture-owned PowerShell process');
  const procInfo = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-Process -Id ${targetPid} | Select-Object Name,Path | ConvertTo-Json -Compress`], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  const info = JSON.parse(String(procInfo.stdout || '{}').trim());
  assert.match(String(info.Name), /^powershell$/i);
  assert.match(String(info.Path), /powershell\.exe$/i);
  await new Promise(resolve => setTimeout(resolve, 500));

  const script = [
    { calls: [{ id: 'status-before', name: 'computer_status', args: {} }] },
    { text: 'status before complete' },
    { calls: [{ id: 'disabled-action', name: 'computer', args: { action: 'list_windows' } }] },
    { text: 'disabled action complete' },
    { calls: [{ id: 'desktop-0', name: 'computer', args: { action: 'list_windows' } }] },
    { calls: [{ id: 'desktop-1', name: 'computer', args: { action: 'capture', pid: targetPid, mode: 'ax' } }] },
    { calls: [{ id: 'desktop-2', name: 'computer', args: { action: 'capture', pid: targetPid, mode: 'vision' } }] },
    { calls: [{ id: 'desktop-3', name: 'computer', args: { action: 'zoom', x: 0, y: 0, w: 200, h: 120 } }] },
    { calls: [{ id: 'desktop-4', name: 'computer', args: { action: 'type', text: 'forge desktop smoke', delivery_mode: 'foreground' } }] },
    { calls: [{ id: 'desktop-5', name: 'computer', args: { action: 'key', keys: 'ctrl+s', delivery_mode: 'foreground' } }] },
    { calls: [{ id: 'desktop-6', name: 'computer', args: { action: 'capture', pid: targetPid, mode: 'ax' } }] },
    { text: 'desktop smoke complete' },
    { calls: [{ id: 'status-after-disable', name: 'computer_status', args: {} }] },
    { text: 'status after disable complete' },
    { calls: [{ id: 'after-disable', name: 'computer', args: { action: 'list_windows' } }] },
    { text: 'after disable action complete' },
  ];
  writeFileSync(scriptFile, JSON.stringify(script));

  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = [
    '--mode', 'rpc', '--session-id', 'desktop-real', '--offline', '--approve',
    '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--tools', 'computer,computer_status', '--provider', 'offline-script', '--model', 'script',
    '--extension', path.join(here, 'native-desktop-provider.js'), '--extension', path.resolve(here, '../../dist/index.js'),
  ];
  const notifies = [];
  const confirmDialogs = [];
  const unexpectedDialogs = [];
  proc = spawnPiRpc({
    pi,
    args,
    cwd: work,
    env: { ...env, FORGE_TARGET_PID: String(targetPid) },
    label: 'desktop-real',
    onEvent(event) {
      if (event.type !== 'extension_ui_request') return;
      if (event.method === 'notify') notifies.push({ title: event.title, message: event.message, type: event.notifyType });
      if (event.method === 'confirm') {
        confirmDialogs.push({ id: event.id, title: event.title, message: event.message });
        proc.respond(event, { confirmed: false });
      } else if (['input', 'editor'].includes(event.method)) {
        unexpectedDialogs.push({ method: event.method, title: event.title });
        proc.respond(event, { cancelled: true });
      }
    },
  });

  async function prompt(id, message) {
    const start = proc.records.length;
    proc.send({ id, type: 'prompt', message });
    const response = await proc.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `response ${id}`);
    assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
    await proc.waitRecordFrom(start, event => event.type === 'agent_settled', `settled ${id}`, { timeout: 180000 });
    return proc.records.slice(start);
  }
  async function toggleComputerUse(id, currentLabel) {
    proc.send({ id, type: 'prompt', message: '/agents' });
    let select = await proc.waitUi('select');
    assert(select.options.includes('Settings & schedules'), `missing settings category: ${JSON.stringify(select.options)}`);
    proc.respond(select, { value: 'Settings & schedules' });
    select = await proc.waitUi('select');
    assert.equal(select.title, 'Settings & schedules');
    const settingsOption = select.options.find(option => option.startsWith('Settings'));
    assert(settingsOption, `missing settings entry: ${JSON.stringify(select.options)}`);
    proc.respond(select, { value: settingsOption });
    select = await proc.waitUi('select');
    assert.equal(select.title, 'Settings');
    const label = select.options.find(option => option.startsWith('Computer use (current: '));
    assert(label, `missing Computer use setting: ${JSON.stringify(select.options)}`);
    assert.match(label, new RegExp(`\\(current: ${currentLabel}\\)`));
    proc.respond(select, { value: label });
    select = await proc.waitUi('select');
    assert.equal(select.title, 'Settings & schedules');
    proc.respond(select, { value: 'Back' });
    select = await proc.waitUi('select');
    proc.respond(select, { cancelled: true });
    const response = await proc.waitResponse(id);
    assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  }

  const cmdStart = proc.records.length;
  proc.send({ id: 'commands', type: 'get_commands' });
  const commands = await proc.waitRecordFrom(cmdStart, event => event.type === 'response' && event.id === 'commands', 'get_commands');
  assert.equal(commands.success, true);
  const commandNames = commands.data.commands.map(command => command.name);
  assert(!commandNames.includes('forge-desktop') && !commandNames.includes('swarm-accept'), `removed commands: ${JSON.stringify(commandNames)}`);
  assert(commandNames.includes('skill:computer-use'), `computer-use skill not discovered: ${JSON.stringify(commandNames.filter(n => n.startsWith('skill:')))}`);

  // Default state: status reports disabled; action refused before probing/locking/dialog.
  const statusBefore = await prompt('status-before', 'Check desktop status before enabling.');
  const beforeStatusEvent = statusBefore.find(event => event.type === 'tool_execution_end' && event.toolName === 'computer_status');
  assert(beforeStatusEvent, 'missing initial computer_status');
  const beforeStatus = JSON.parse(textOf(beforeStatusEvent));
  assert.equal(beforeStatus.settingEnabled, false);
  assert.equal(beforeStatus.enabled, false);
  assert.equal(beforeStatus.probed, false);
  assert.match(beforeStatus.problem, /disabled in settings/i);

  const disabledRun = await prompt('disabled-action', 'Try a desktop action while disabled.');
  const disabledEvent = disabledRun.find(event => event.type === 'tool_execution_end' && event.toolName === 'computer');
  assert(disabledEvent, 'missing disabled computer call');
  assert.match(textOf(disabledEvent), /"ok":false/);
  assert.match(textOf(disabledEvent), /disabled in settings/i);
  assert.equal(confirmDialogs.length, 0, 'disabled refusal must not show a dialog');
  assert.equal(existsSync(lockPath), false, 'disabled action must not create lock or probe the driver');
  assert.equal(readJsonl(provider).length, 4, 'only initial scripted turns ran before enable');

  // Enable through the real settings menu; no model turn and global-only persistence.
  await toggleComputerUse('enable', 'disabled');
  assert.equal(readJsonl(provider).length, 4, 'settings menu must not call the model');
  assert(notifies.some(note => /Computer use enabled\. When enabled, desktop tools work/.test(note.message || '')), `missing enable notify: ${JSON.stringify(notifies)}`);
  const globalRaw = JSON.parse(readFileSync(globalSettings, 'utf8'));
  assert.equal(globalRaw.computerUse, true, `global setting missing true: ${JSON.stringify(globalRaw)}`);
  if (existsSync(projectSettings)) {
    const projectRaw = JSON.parse(readFileSync(projectSettings, 'utf8'));
    assert.equal('computerUse' in projectRaw, false, 'project settings must never store computerUse');
  }

  // Seven real actions with the setting enabled and zero dialogs.
  const runRecords = await prompt('smoke', 'Run the desktop smoke fixture.');
  assert.equal(confirmDialogs.length, 0, `expected ZERO confirmation dialogs: ${JSON.stringify(confirmDialogs)}`);
  assert.deepEqual(unexpectedDialogs, [], `unexpected dialogs: ${JSON.stringify(unexpectedDialogs)}`);
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  const calls = runRecords.filter(event => event.type === 'tool_execution_end' && event.toolName === 'computer');
  assert.equal(calls.length, 7, `expected seven computer calls: ${JSON.stringify(runRecords.filter(e => e.type === 'tool_execution_end').map(e => e.toolName))}`);
  assert.match(textOf(calls[0]), /ForgeDesktopSmoke/);
  assert.match(textOf(calls[0]), new RegExp(`pid ${targetPid}\\b`));
  assert.match(textOf(calls[0]), /"ok":true/);
  assert.match(textOf(calls[1]), /capture\(ax\).*ForgeDesktopSmoke.*ok/i);
  assert.match(textOf(calls[1]), /elements|editor|ForgeDesktopSmoke/i);
  assert.match(textOf(calls[2]), /capture\(vision\).*ForgeDesktopSmoke.*ok/i);
  const visionImages = imagesOf(calls[2]);
  assert.equal(visionImages.length, 1, 'vision capture must attach one image');
  assert(['image/png', 'image/jpeg'].includes(visionImages[0].mimeType), `unexpected vision mime: ${visionImages[0].mimeType}`);
  const visionSize = imageSize(visionImages[0].data, visionImages[0].mimeType);
  assert(visionSize.width > 100 && visionSize.height > 50 && visionSize.bytes > 1000, `vision image too small: ${JSON.stringify(visionSize)}`);
  assert.match(textOf(calls[3]), /zoom\(0,0,200,120\)/);
  const zoomImages = imagesOf(calls[3]);
  assert.equal(zoomImages.length, 1, 'zoom must attach one image');
  assert(['image/png', 'image/jpeg'].includes(zoomImages[0].mimeType), `unexpected zoom mime: ${zoomImages[0].mimeType}`);
  const zoomSize = imageSize(zoomImages[0].data, zoomImages[0].mimeType);
  assert(zoomSize.width > 0 && zoomSize.height > 0 && zoomSize.bytes > 100);
  assert(zoomSize.width <= visionSize.width && zoomSize.height <= visionSize.height, `zoom ${JSON.stringify(zoomSize)} must not exceed vision ${JSON.stringify(visionSize)}`);
  assert.match(textOf(calls[4]), /"ok":true/);
  assert.match(textOf(calls[4]), /verify_fresh_state|done/);
  assert.match(textOf(calls[5]), /"ok":true/);
  assert.match(textOf(calls[5]), /verify_fresh_state|done/);
  assert.match(textOf(calls[6]), /capture\(ax\).*ForgeDesktopSmoke.*ok/i);
  assert.match(textOf(calls[6]), /forge desktop smoke/);
  const occurrences = (textOf(calls[6]).match(/forge desktop smoke/g) ?? []).length;
  assert(occurrences >= 1 && occurrences <= 2, `unexpected duplicate/readback count: ${occurrences}`);
  const saved = readFileSync(smokeFile, 'utf8');
  assert.equal(saved, 'forge desktop smoke', `saved text must show exactly one input delivery: ${JSON.stringify(saved)}`);
  assert.equal(imagesOf(calls[0]).length + imagesOf(calls[1]).length + imagesOf(calls[6]).length, 0, 'ax/list calls must not attach images');
  assert.equal(readJsonl(provider).length, 12, 'scripted provider turns must be 7 actions + final text after 4 earlier turns');

  // Disable through the same settings menu and confirm immediate refusal.
  await toggleComputerUse('disable', 'enabled');
  assert.equal(readJsonl(provider).length, 12, 'disable menu must not call the model');
  assert(notifies.some(note => /Computer use disabled\./.test(note.message || '')), `missing disable notify: ${JSON.stringify(notifies)}`);
  assert.equal(JSON.parse(readFileSync(globalSettings, 'utf8')).computerUse, false);
  const statusAfter = await prompt('status-after-disable', 'Check desktop status after disabling.');
  const afterStatusEvent = statusAfter.find(event => event.type === 'tool_execution_end' && event.toolName === 'computer_status');
  assert(afterStatusEvent, 'missing status after disable');
  const afterStatus = JSON.parse(textOf(afterStatusEvent));
  assert.equal(afterStatus.settingEnabled, false);
  assert.equal(afterStatus.enabled, false);
  assert.match(afterStatus.problem, /disabled in settings/i);
  const afterRun = await prompt('after-disable', 'Try a desktop action after disabling.');
  const afterEvent = afterRun.find(event => event.type === 'tool_execution_end' && event.toolName === 'computer');
  assert(afterEvent, 'missing post-disable computer call');
  assert.match(textOf(afterEvent), /"ok":false/);
  assert.match(textOf(afterEvent), /disabled in settings/i);
  assert.equal(confirmDialogs.length, 0, 'post-disable refusal must not show a dialog');
  assert.equal(readJsonl(provider).length, 16, 'provider turns after disable');

  // Messages carry zero real tokens and no outbound network attempts.
  assertZeroRealTokens(proc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message));
  assert.deepEqual(readJsonl(network), [], 'network guard must record zero outbound attempts');

  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `Pi exit ${exitCode}: ${proc.stderr()}`);

  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => setTimeout(resolve, 1200));
  const leftover = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `@(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like '*${root.replaceAll("\\", "/").replaceAll("'", "''")}*' -or $_.CommandLine -like '*${root.replaceAll("\\", "\\\\").replaceAll("'", "''")}*') }).Count`], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  const leftoverCount = Number(String(leftover.stdout || '').trim().split(/\s+/).pop());
  assert.equal(leftoverCount, 0, `leftover fixture processes: ${leftover.stdout}`);

  const tempFiles = walkFiles(path.join(root, 'tmp'));
  for (const file of tempFiles) {
    assert(!/\.(png|jpe?g|bmp|webp)$/i.test(file), `leftover temp image file: ${file}`);
    const raw = readFileSync(file);
    for (const secret of ['forge desktop smoke', 'iVBORw0KGgo', '/9j/', 'data:image/']) assert.equal(raw.includes(Buffer.from(secret)), false, `${path.basename(file)} persisted sensitive data: ${secret}`);
  }
  const ledgerFiles = [path.join(root, 'forge', 'ledger.sqlite'), lockPath];
  for (const file of ledgerFiles) {
    if (!existsSync(file)) continue;
    const raw = readFileSync(file);
    for (const secret of ['forge desktop smoke', 'iVBORw0KGgo', '/9j/', 'data:image/']) assert.equal(raw.includes(Buffer.from(secret)), false, `${path.basename(file)} persisted sensitive desktop data: ${secret}`);
  }
  assert(existsSync(lockPath), 'desktop lock file was not created for qualified requests');
  const { DatabaseSync } = await import('node:sqlite');
  const lockDb = new DatabaseSync(lockPath);
  const lockCount = Number(lockDb.prepare('SELECT COUNT(*) AS c FROM desktop_lock').get().c);
  const epoch = Number(lockDb.prepare('SELECT epoch FROM desktop_epoch WHERE id=1').get().epoch);
  lockDb.close();
  assert.equal(lockCount, 0, 'desktop lock must be released after all actions');
  assert(epoch >= 7, `epoch must advance across managed actions: ${epoch}`);

  console.log(JSON.stringify({
    versions,
    entry: path.resolve(here, '../../dist/index.js'),
    driver: { path: driver, version: manifest.binary_version, canonicalCopy: true },
    target: { pid: targetPid, process: info.Name, image: info.Path, ownedByFixture: true },
    defaultDisabled: { status: { settingEnabled: beforeStatus.settingEnabled, enabled: beforeStatus.enabled, probed: beforeStatus.probed }, refused: true, lockCreated: false },
    settingsToggle: { enableNotify: true, globalValueEnabled: true, disableNotify: true, globalValueDisabled: true, menuModelTurns: 0 },
    calls: calls.map((call, index) => ({ index, isError: call.isError, text: textOf(call).slice(0, 500), images: imagesOf(call).length })),
    confirms: confirmDialogs.map(row => row.title),
    dialogChecks: { expectedCount: 0, matched: 0, failures: 0, unexpectedDialogs: 0 },
    images: { vision: visionSize, zoom: zoomSize },
    saved,
    duplicateInput: false,
    lock: { rows: lockCount, epoch },
    tempFiles,
    ledgerRedacted: true,
    providerCalls: readJsonl(provider).length,
    network: readJsonl(network),
    realInference: 0,
  }, null, 2));
} catch (error) {
  console.error(error.stack || String(error));
  if (proc) console.error(JSON.stringify({ recent: proc.records.slice(-20), stderr: proc.stderr() }, null, 2));
  process.exitCode = 1;
} finally {
  try { await proc?.stop?.(); } catch { /* best effort */ }
  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
