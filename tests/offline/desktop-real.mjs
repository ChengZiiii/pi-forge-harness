import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertZeroRealTokens } from './hardened-env.mjs';
import { spawnPiRpc } from './rpc-harness.mjs';

// Real cua-driver acceptance for the native desktop tools. No enable command
// and no blind approve-all: every confirmation is matched against the exact
// expected action/permission/target before approving. Uses a copied canonical
// driver in the isolated LOCALAPPDATA so the path is trusted without a path
// dialog and all driver state stays inside the fixture. Seven actions run on a
// self-owned blank WinForms window, then verify PID, AX/vision/zoom images,
// saved content with no duplicate input, ledger/temp redaction and cleanup.

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const sourceDriverDir = path.join(process.env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin');
const root = mkdtempSync(path.join(here, '.desktop-'));
const log = file => { try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; } };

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

let child;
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
  const env = createIsolatedEnv(root, {
    extra: {
      OFFLINE_NETWORK_LOG: network,
      OFFLINE_PROVIDER_LOG: provider,
      NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"`,
    },
  }).env;
  // Copy the real driver into the isolated canonical installer location.
  const driverDir = path.join(env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin');
  cpSync(sourceDriverDir, driverDir, { recursive: true, dereference: true });
  const driver = path.join(driverDir, 'cua-driver.exe');
  assert(existsSync(driver), `copied driver missing: ${driver}`);
  // Prevent PATH from selecting the real user install; resolution must pick the isolated canonical copy.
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

  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = [
    '--mode', 'rpc', '--session-id', 'desktop-real', '--offline', '--approve',
    '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--tools', 'computer,computer_status', '--provider', 'offline-script', '--model', 'script',
    '--extension', path.join(here, 'desktop-real-provider.js'), '--extension', path.resolve(here, '../../dist/index.js'),
  ];
  const expectedConfirms = [
    { title: 'Desktop permission: computer:read', action: 'list_windows', permission: 'computer:read', target: 'current captured target' },
    { title: 'Desktop permission: computer:read', action: 'capture', permission: 'computer:read', target: `app=captured target pid=${targetPid} window=captured` },
    { title: 'Desktop permission: computer:read', action: 'capture', permission: 'computer:read', target: `app=captured target pid=${targetPid} window=captured` },
    { title: 'Desktop permission: computer:read', action: 'zoom', permission: 'computer:read', target: 'current captured target' },
    { title: 'Desktop permission: computer:foreground', action: 'type', permission: 'computer:foreground', preview: 'Text preview: forge desktop smoke', foreground: 'yes' },
    { title: 'Desktop permission: computer', action: 'type', permission: 'computer', preview: 'Text preview: forge desktop smoke', foreground: 'yes' },
    { title: 'Desktop permission: computer:foreground', action: 'key', permission: 'computer:foreground', preview: 'Keys: ctrl+s', foreground: 'yes' },
    { title: 'Desktop permission: computer', action: 'key', permission: 'computer', preview: 'Keys: ctrl+s', foreground: 'yes' },
    { title: 'Desktop permission: computer:read', action: 'capture', permission: 'computer:read', target: `app=captured target pid=${targetPid} window=captured` },
  ];
  const confirms = [];
  const unexpectedDialogs = [];
  const confirmFailures = [];
  proc = spawnPiRpc({
    pi,
    args,
    cwd: work,
    env: { ...env, FORGE_TARGET_PID: String(targetPid) },
    label: 'desktop-real',
    onEvent(event) {
      if (event.type === 'extension_ui_request' && event.method === 'confirm') {
        const title = String(event.title ?? '');
        const message = String(event.message ?? '');
        const expected = expectedConfirms[confirms.length];
        const row = { title, message };
        confirms.push(row);
        let ok = true;
        const fail = reason => { ok = false; confirmFailures.push({ index: confirms.length - 1, title, reason, message: message.slice(0, 800) }); };
        if (!expected) fail('unexpected extra confirmation');
        else {
          if (title !== expected.title) fail(`title ${JSON.stringify(title)} != ${JSON.stringify(expected.title)}`);
          if (!message.includes('Requester: main session')) fail('missing requester');
          if (!message.includes(`Action: ${expected.action}`)) fail('missing action');
          if (!message.includes(`Permission: ${expected.permission}`)) fail('missing permission');
          if (!message.includes('Scope: this single action only')) fail('missing single-action scope');
          if (expected.target && !message.includes(`Target: ${expected.target}`)) fail('missing target');
          if (expected.preview && !message.includes(expected.preview)) fail('missing preview');
          if (expected.foreground && !message.includes(`Foreground: ${expected.foreground}`)) fail('missing foreground flag');
          if (/Enable desktop driver|forge-desktop/i.test(title + message)) fail('old enable flow leaked into dialog');
        }
        proc.respond(event, { confirmed: ok });
      } else if (event.type === 'extension_ui_request' && ['select', 'input', 'editor'].includes(event.method)) {
        unexpectedDialogs.push({ method: event.method, title: event.title });
        proc.respond(event, { cancelled: true });
      }
    },
  });
  const cmdStart = proc.records.length;
  proc.send({ id: 'commands', type: 'get_commands' });
  const commands = await proc.waitRecordFrom(cmdStart, event => event.type === 'response' && event.id === 'commands', 'get_commands');
  assert.equal(commands.success, true);
  const commandNames = commands.data.commands.map(command => command.name);
  assert(!commandNames.includes('forge-desktop') && !commandNames.includes('swarm-accept'), `removed commands: ${JSON.stringify(commandNames)}`);

  const promptStart = proc.records.length;
  proc.send({ id: 'smoke', type: 'prompt', message: 'Run the desktop smoke fixture.' });
  const promptResp = await proc.waitRecordFrom(promptStart, event => event.type === 'response' && event.id === 'smoke', 'smoke response');
  assert.equal(promptResp.success, true, JSON.stringify(promptResp));
  await proc.waitRecordFrom(promptStart, event => event.type === 'agent_settled', 'smoke settled', { timeout: 180000 });
  const promptRecords = proc.records.slice(promptStart);

  assert.equal(confirmFailures.length, 0, `unexpected confirmation content: ${JSON.stringify(confirmFailures)}`);
  assert.deepEqual(unexpectedDialogs, [], `unexpected dialogs: ${JSON.stringify(unexpectedDialogs)}`);
  assert.equal(confirms.length, 9, `expected exactly 9 per-action confirmations: ${JSON.stringify(confirms.map(row => row.title))}`);
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));

  const calls = promptRecords.filter(event => event.type === 'tool_execution_end' && event.toolName === 'computer');
  assert.equal(calls.length, 7, `expected seven computer calls: ${JSON.stringify(promptRecords.filter(e => e.type === 'tool_execution_end').map(e => e.toolName))}`);
  // calls[0] list_windows
  assert.match(textOf(calls[0]), /ForgeDesktopSmoke/);
  assert.match(textOf(calls[0]), new RegExp(`pid ${targetPid}\\b`));
  assert.match(textOf(calls[0]), /"ok":true/);
  // calls[1] capture(ax)
  assert.match(textOf(calls[1]), /capture\(ax\).*ForgeDesktopSmoke.*ok/i);
  assert.match(textOf(calls[1]), /elements|editor|ForgeDesktopSmoke/i);
  // calls[2] capture(vision)
  assert.match(textOf(calls[2]), /capture\(vision\).*ForgeDesktopSmoke.*ok/i);
  const visionImages = imagesOf(calls[2]);
  assert.equal(visionImages.length, 1, 'vision capture must attach one image');
  assert(['image/png', 'image/jpeg'].includes(visionImages[0].mimeType), `unexpected vision mime: ${visionImages[0].mimeType}`);
  const visionSize = imageSize(visionImages[0].data, visionImages[0].mimeType);
  assert(visionSize.width > 100 && visionSize.height > 50 && visionSize.bytes > 1000, `vision image too small: ${JSON.stringify(visionSize)}`);
  // calls[3] zoom
  assert.match(textOf(calls[3]), /zoom\(0,0,200,120\)/);
  const zoomImages = imagesOf(calls[3]);
  assert.equal(zoomImages.length, 1, 'zoom must attach one image');
  assert(['image/png', 'image/jpeg'].includes(zoomImages[0].mimeType), `unexpected zoom mime: ${zoomImages[0].mimeType}`);
  const zoomSize = imageSize(zoomImages[0].data, zoomImages[0].mimeType);
  assert(zoomSize.width > 0 && zoomSize.height > 0 && zoomSize.bytes > 100);
  assert(zoomSize.width <= visionSize.width && zoomSize.height <= visionSize.height, `zoom ${JSON.stringify(zoomSize)} must not exceed vision ${JSON.stringify(visionSize)}`);
  // calls[4] foreground type, calls[5] foreground key
  assert.match(textOf(calls[4]), /"ok":true/);
  assert.match(textOf(calls[4]), /verify_fresh_state|done/);
  assert.match(textOf(calls[5]), /"ok":true/);
  assert.match(textOf(calls[5]), /verify_fresh_state|done/);
  // calls[6] final capture(ax) readback
  assert.match(textOf(calls[6]), /capture\(ax\).*ForgeDesktopSmoke.*ok/i);
  assert.match(textOf(calls[6]), /forge desktop smoke/);
  const occurrences = (textOf(calls[6]).match(/forge desktop smoke/g) ?? []).length;
  assert(occurrences >= 1 && occurrences <= 2, `unexpected duplicate/readback count: ${occurrences}`);
  const saved = readFileSync(smokeFile, 'utf8');
  assert.equal(saved, 'forge desktop smoke', `saved text must show exactly one input delivery: ${JSON.stringify(saved)}`);
  assert.equal(imagesOf(calls[0]).length + imagesOf(calls[1]).length + imagesOf(calls[6]).length, 0, 'ax/list calls must not attach images');

  // Messages carry zero real tokens and no outbound network attempts.
  assertZeroRealTokens(promptRecords.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message));
  assert.equal(readJsonl(provider).length, 8, 'scripted provider turns must be 7 actions + final text');
  assert.deepEqual(readJsonl(network), [], 'network guard must record zero outbound attempts');

  // Stop Pi and wait for shutdown cleanup.
  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `Pi exit ${exitCode}: ${proc.stderr()}`);

  // Close our own target window first, then verify no driver or runtime process
  // from the isolated root remains alive.
  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => setTimeout(resolve, 1200));
  const leftover = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `@(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and ($_.CommandLine -like '*${root.replaceAll("\\", "/").replaceAll("'", "''")}*' -or $_.CommandLine -like '*${root.replaceAll("\\", "\\\\").replaceAll("'", "''")}*') }).Count`], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  const leftoverCount = Number(String(leftover.stdout || '').trim().split(/\s+/).pop());
  assert.equal(leftoverCount, 0, `leftover fixture processes: ${leftover.stdout}`);

  // Temp files and ledger/lock files must not retain content or image data.
  const tempFiles = walkFiles(path.join(root, 'tmp'));
  for (const file of tempFiles) {
    assert(!/\.(png|jpe?g|bmp|webp)$/i.test(file), `leftover temp image file: ${file}`);
    const raw = readFileSync(file);
    for (const secret of ['forge desktop smoke', 'iVBORw0KGgo', '/9j/', 'data:image/']) assert.equal(raw.includes(Buffer.from(secret)), false, `${path.basename(file)} persisted sensitive data: ${secret}`);
  }
  const ledgerFiles = [path.join(root, 'forge', 'ledger.sqlite'), path.join(root, '.pi', 'forge', 'v1', 'desktop.sqlite')];
  for (const file of ledgerFiles) {
    if (!existsSync(file)) continue;
    const raw = readFileSync(file);
    for (const secret of ['forge desktop smoke', 'iVBORw0KGgo', '/9j/', 'data:image/']) assert.equal(raw.includes(Buffer.from(secret)), false, `${path.basename(file)} persisted sensitive desktop data: ${secret}`);
  }
  const lockFile = path.join(root, '.pi', 'forge', 'v1', 'desktop.sqlite');
  assert(existsSync(lockFile), 'desktop lock file was not created for qualified requests');
  const { DatabaseSync } = await import('node:sqlite');
  const lockDb = new DatabaseSync(lockFile);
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
    calls: calls.map((call, index) => ({ index, isError: call.isError, text: textOf(call).slice(0, 500), images: imagesOf(call).length })),
    confirms: confirms.map(row => row.title),
    confirmChecks: { expectedCount: expectedConfirms.length, matched: confirms.length, failures: confirmFailures.length, unexpectedDialogs: unexpectedDialogs.length },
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
  if (child?.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
