import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const driver = path.join(process.env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin', 'cua-driver.exe');
const root = mkdtempSync(path.join(here, '.desktop-'));
const log = p => { try { return readFileSync(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
let child, targetPid, form;
try {
  const agent = path.join(root, 'agent'), work = path.join(root, 'work');
  mkdirSync(agent); mkdirSync(work);
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
  const smokeFile = path.join(root, 'smoke.txt');
  writeFileSync(smokeFile, '');
  const formScript = path.join(root, 'form.ps1');
  writeFileSync(formScript, [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$form = New-Object System.Windows.Forms.Form",
    "$form.Text = 'ForgeDesktopSmoke'",
    "$form.Width = 600; $form.Height = 300",
    "$box = New-Object System.Windows.Forms.TextBox",
    "$box.Multiline = $true; $box.Dock = 'Fill'; $box.Name = 'editor'",
    "$form.Controls.Add($box)",
    "$form.Add_Shown({ $box.Focus() })",
    "$box.Add_KeyDown({ if ($_.Control -and $_.KeyCode -eq 'S') { [IO.File]::WriteAllText($env:FORGE_SMOKE_FILE, $box.Text); $_.SuppressKeyPress = $true } })",
    "[void]$form.ShowDialog()",
  ].join(String.fromCharCode(10)));
  form = spawn('powershell.exe', ['-NoProfile', '-STA', '-File', formScript], { stdio: 'ignore', env: { ...process.env, FORGE_SMOKE_FILE: smokeFile } });
  for (let attempt = 0; attempt < 20 && !targetPid; attempt++) {
    await new Promise(r => setTimeout(r, 500));
    const found = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq 'ForgeDesktopSmoke' } | Select-Object -First 1 -ExpandProperty Id`], { encoding: 'utf8', timeout: 15000 });
    const id = Number(String(found.stdout || '').trim().split(/\s+/).pop());
    if (id > 0) targetPid = id;
  }
  assert.ok(targetPid > 0, `test window failed to appear (launcher ${form.pid})`);
  await new Promise(r => setTimeout(r, 500));
  const network = path.join(root, 'network.jsonl'), provider = path.join(root, 'provider.jsonl');
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: process.env.LOCALAPPDATA,
    TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
    OPENCODE_CUA_DRIVER_CMD: driver, FORGE_TARGET_PID: String(targetPid),
    OFFLINE_NETWORK_LOG: network, OFFLINE_PROVIDER_LOG: provider,
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'computer,computer_status', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(here, 'desktop-real-provider.js'), '--extension', path.resolve(here, '../../src/index.ts')];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const records = []; let buffer = '', stderr = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`timeout: ${stderr}\nlast: ${JSON.stringify(records.slice(-3))}`)); }, 90000);
    child.on('error', reject); child.stderr.on('data', x => { stderr += x.toString(); });
    let stage = 0;
    child.stdout.on('data', x => { buffer += x.toString(); let n; while ((n = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
      try { const e = JSON.parse(line); records.push(e);
        if (e.type === 'extension_ui_request' && e.method === 'confirm') child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: e.id, confirmed: true }) + '\n');
        if (e.type === 'extension_ui_request' && e.method === 'select') child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: e.id, value: 'No' }) + '\n');
        if (e.type === 'agent_settled' && stage === 0) { stage = 1; child.stdin.write(JSON.stringify({ id: 'enable', type: 'prompt', message: '/forge-desktop enable' }) + '\n'); }
        else if (e.type === 'response' && e.id === 'enable') { if (!e.success) throw new Error(JSON.stringify(e)); stage = 2; child.stdin.write(JSON.stringify({ id: 'status', type: 'prompt', message: 'Run the desktop smoke fixture.' }) + '\n'); }
        else if (e.type === 'agent_settled' && stage === 2) child.stdin.end();
      } catch { reject(new Error(`invalid RPC: ${line}`)); }
    }});
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}\nlast: ${JSON.stringify(records.slice(-3))}`)); });
    child.stdin.write(JSON.stringify({ id: 'prime', type: 'prompt', message: 'Prime the session.' }) + '\n');
  });
  const calls = records.filter(e => e.type === 'tool_execution_end');
  const text = e => JSON.stringify(e.result);
  console.log(JSON.stringify({ versions, targetPid, calls: calls.map(e => ({ tool: e.toolName, isError: e.isError, text: text(e).slice(0, 700) })), confirmations: records.filter(e => e.type === 'extension_ui_request' && e.method === 'confirm').length, stderr: stderr.slice(-500) }));
  assert.equal(records.filter(e => e.type === 'extension_error').length, 0);
  assert.deepEqual(calls.map(e => e.toolName), Array(7).fill('computer'));
  for (const call of calls) assert.equal(call.isError, false, text(call));
  assert.match(text(calls[0]), /ForgeDesktopSmoke/);
  assert.match(text(calls[1]), /snapshot|elements|som|ax/i);
  const contentOf = e => e.result?.content ?? [];
  const vision = contentOf(calls[2]);
  assert.match(JSON.stringify(vision), /capture\(vision\)/);
  assert(vision.some(c => c.type === 'image' && c.mimeType === 'image/png' && typeof c.data === 'string' && c.data.length > 1000), 'vision capture did not attach a model image');
  const zoom = contentOf(calls[3]);
  assert.match(JSON.stringify(zoom), /zoom\(0,0,100,80\)/);
  assert(zoom.some(c => c.type === 'image' && typeof c.mimeType === 'string' && c.mimeType.startsWith('image/') && typeof c.data === 'string' && c.data.length > 100), 'zoom did not attach an image: ' + JSON.stringify(zoom.map(c => ({ type: c.type, mimeType: c.mimeType, length: typeof c.data === 'string' ? c.data.length : 0 }))));
  assert.match(text(calls[4]), /ok.{0,3}:true/);
  assert.match(text(calls[4]), /verify_fresh_state/);
  assert.match(text(calls[5]), /ok.{0,3}:true/);
  assert.match(text(calls[5]), /verify_fresh_state/);
  assert.match(text(calls[6]), /forge desktop smoke/);
  // 1 enable confirm + per-action authorization prompts (P1-F: reads are a
  // separate computer:read permission class and also confirm).
  const confirms = records.filter(e => e.type === 'extension_ui_request' && e.method === 'confirm');
  // The scripted sequence performs five read actions (list_windows, ax capture,
  // vision capture, zoom, final ax capture) and two input actions (type, key);
  // reads must use the computer:read class, inputs computer + computer:foreground.
  const readTitles = confirms.filter(c => String(c.title).startsWith('Desktop permission: computer:read'));
  const inputTitles = confirms.filter(c => c.title === 'Desktop permission: computer' || c.title === 'Desktop permission: computer:foreground');
  assert.equal(confirms.filter(c => c.title === 'Enable desktop driver from a non-standard location?').length, 1);
  assert.equal(readTitles.length, 5, 'five read actions must confirm via computer:read');
  assert.equal(inputTitles.length, 4, 'type/key must confirm via computer and computer:foreground');
  assert.equal(confirms.length, 1 + readTitles.length + inputTitles.length, 'every confirm must map to the enable prompt or a per-action authorization');
  const saved = readFileSync(smokeFile, 'utf8');
  const pass = saved.includes('forge desktop smoke');
  assert.equal(pass, true);
  const ledgerFiles = [path.join(root, 'forge', 'ledger.sqlite'), path.join(root, '.pi', 'forge', 'v1', 'desktop.sqlite')];
  for (const file of ledgerFiles) {
    if (!existsSync(file)) continue;
    const raw = readFileSync(file);
    for (const secret of ['forge desktop smoke', 'iVBORw0KGgo', 'data:image/png']) assert.equal(raw.includes(Buffer.from(secret)), false, `${path.basename(file)} persisted sensitive desktop data: ${secret}`);
  }
  console.log(JSON.stringify({ saved, inputVisible: pass, visionImageBytes: vision.find(c => c.type === 'image').data.length, zoomImageBytes: zoom.find(c => c.type === 'image').data.length, ledgerRedacted: true, providerCalls: log(provider).trim().split('\n').filter(Boolean).length, network: log(network).trim().split('\n').filter(Boolean) }));
} catch (error) {
  console.error(error.stack || String(error));
  process.exitCode = 1;
} finally {
  if (child?.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  rmSync(root, { recursive: true, force: true });
}
