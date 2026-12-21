import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs';

// Real Pi 1.10.0 RPC + real cua-driver Worker acceptance for the global
// computer-use setting:
// - with the global setting enabled, a default worker role receives both
//   desktop tools and performs seven real actions with ZERO dialogs.
// - a computer_use:false role receives neither tool.
// - after toggling the global setting off through the real `/agents` settings
//   menu, a default worker receives only computer_status (no computer action).
// Copied canonical driver in isolated LOCALAPPDATA; fixture-owned window;
// loopback scripted provider; zero real tokens.

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = defaultPi;
const extension = path.resolve(offlineDir, '../../dist/index.js');
const sourceDriverDir = path.join(process.env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin');
const root = mkdtempSync(path.join(offlineDir, '.desktop-worker-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
  return '';
}
function activeToolResults(messages) {
  let lastUser = -1;
  for (let i = 0; i < (messages || []).length; i++) if (messages[i].role === 'user') lastUser = i;
  return (messages || []).slice(lastUser + 1).filter(message => message.role === 'tool');
}
function lastUserText(messages) {
  const users = (messages || []).filter(message => message.role === 'user');
  return messageText(users.at(-1));
}
function sse(res, id, payload) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...payload }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: payload.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function toolCall(name, args, id) {
  return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}
function textReply(text) {
  return { content: text };
}

let targetPid = 0;
let requestCounter = 0;
let failure;
const childRequests = [];
const parentRequests = [];
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(tool => tool.function?.name).filter(Boolean).sort();
    const messages = request.messages || [];
    const user = lastUserText(messages);
    const toolResults = activeToolResults(messages);
    const toolTexts = toolResults.map(messageText);
    const id = `req-${++requestCounter}`;
    const parent = /WORKER_DESKTOP_(RUN|OFF_ROLE|SETTING_OFF)/.test(user);
    let reply;
    if (parent) {
      parentRequests.push({ id, user: user.slice(0, 100), tools, toolCount: toolResults.length });
      if (toolResults.length >= 1) {
        reply = textReply('parent completed worker task');
      } else if (user.includes('WORKER_DESKTOP_RUN')) {
        reply = toolCall('Agent', { prompt: 'worker-desktop-run-target', description: 'desktop worker', subagent_type: 'desktop-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`);
      } else if (user.includes('WORKER_DESKTOP_OFF_ROLE')) {
        reply = toolCall('Agent', { prompt: 'worker-desktop-off-role-target', description: 'desktop off role', subagent_type: 'desktop-off', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`);
      } else {
        reply = toolCall('Agent', { prompt: 'worker-desktop-setting-off-target', description: 'desktop setting off', subagent_type: 'desktop-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`);
      }
    } else {
      const marker = user.includes('worker-desktop-off-role-target') ? 'off-role'
        : user.includes('worker-desktop-setting-off-target') ? 'setting-off'
          : 'run';
      childRequests.push({ id, marker, tools, toolCount: toolResults.length, toolTexts });
      if (marker === 'run') {
        const script = [
          { action: 'list_windows' },
          { action: 'capture', pid: targetPid, mode: 'ax' },
          { action: 'capture', pid: targetPid, mode: 'vision' },
          { action: 'zoom', x: 0, y: 0, w: 200, h: 120 },
          { action: 'type', text: 'forge desktop smoke', delivery_mode: 'foreground' },
          { action: 'key', keys: 'ctrl+s', delivery_mode: 'foreground' },
          { action: 'capture', pid: targetPid, mode: 'ax' },
        ];
        if (toolResults.length < script.length) reply = toolCall('computer', script[toolResults.length], `${id}-action-${toolResults.length}`);
        else reply = textReply('desktop worker seven actions complete');
      } else {
        reply = textReply(marker === 'off-role' ? 'desktop role off done' : 'desktop setting off worker done');
      }
    }
    sse(res, id, reply);
  } catch (error) {
    failure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const fsState = createIsolatedEnv(root, { port });
const env = fsState.env;
const agent = fsState.agent;
writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ computerUse: true }));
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
mkdirSync(path.join(agent, 'agents'), { recursive: true });
writeFileSync(path.join(agent, 'agents', 'desktop-worker.md'), '---\nname: desktop-worker\ndescription: Desktop worker fixture\nextensions: false\nskills: false\n---\nComplete the desktop task.\n');
writeFileSync(path.join(agent, 'agents', 'desktop-off.md'), '---\nname: desktop-off\ndescription: Desktop disabled role fixture\ncomputer_use: false\nextensions: false\nskills: false\n---\nComplete the task without desktop tools.\n');

// Copy real driver into the isolated canonical installer location and keep PATH away from the user install.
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
let form;
const formScript = path.join(root, 'form.ps1');
writeFileSync(formScript, [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$form = New-Object System.Windows.Forms.Form',
  "$form.Text = 'ForgeDesktopWorkerSmoke'",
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
  const found = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq 'ForgeDesktopWorkerSmoke' } | Select-Object -First 1 -ExpandProperty Id"], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  const id = Number(String(found.stdout || '').trim().split(/\s+/).pop());
  if (id > 0) targetPid = id;
}
assert.ok(targetPid > 0, `worker smoke window failed to appear (launcher ${form.pid})`);
assert.equal(targetPid, form.pid, 'window must belong to fixture-owned PowerShell');
await new Promise(resolve => setTimeout(resolve, 500));

const versions = checkVersions(pi, env, path.join(root, 'coverage'));
let proc;
const confirms = [];
const unexpectedDialogs = [];
const notifies = [];
try {
  proc = spawnPiRpc({
    pi,
    args: [
      '--mode', 'rpc', '--session-id', 'desktop-worker-main', '--offline', '--approve',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
      '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension,
    ],
    cwd: work,
    env,
    label: 'desktop-worker',
    onEvent(event) {
      if (event.type !== 'extension_ui_request') return;
      if (event.method === 'notify') notifies.push({ message: event.message, notifyType: event.notifyType });
      if (event.method === 'confirm') {
        confirms.push({ id: event.id, title: event.title, message: event.message });
        proc.respond(event, { confirmed: false });
      } else if (['input', 'editor'].includes(event.method)) {
        unexpectedDialogs.push({ method: event.method, title: event.title });
        proc.respond(event, { cancelled: true });
      }
    },
  });

  async function prompt(id, message, timeout = 120000) {
    const start = proc.records.length;
    proc.send({ id, type: 'prompt', message });
    const response = await proc.waitRecordFrom(start, e => e.type === 'response' && e.id === id, `${id} response`);
    assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
    await proc.waitRecordFrom(start, e => e.type === 'agent_settled', `${id} settled`, { timeout });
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
    assert(label && label.includes(`(current: ${currentLabel})`), `unexpected Computer use label: ${JSON.stringify(select.options)}`);
    proc.respond(select, { value: label });
    select = await proc.waitUi('select');
    assert.equal(select.title, 'Settings & schedules');
    proc.respond(select, { value: 'Back' });
    select = await proc.waitUi('select');
    proc.respond(select, { cancelled: true });
    const response = await proc.waitResponse(id);
    assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  }

  // Run 1: global setting enabled + default worker role = seven actions, zero dialogs.
  await prompt('run', 'WORKER_DESKTOP_RUN perform the seven actions');
  assert.equal(confirms.length, 0, `expected ZERO worker confirm dialogs: ${JSON.stringify(confirms)}`);
  assert.deepEqual(unexpectedDialogs, [], JSON.stringify(unexpectedDialogs));
  const runChild = childRequests.filter(row => row.marker === 'run');
  assert.equal(runChild.length, 8, `child turns ${runChild.length}`);
  assert(runChild.every(row => row.tools.includes('computer') && row.tools.includes('computer_status')), `default worker tools: ${JSON.stringify(runChild[0]?.tools)}`);
  const actionResults = runChild.at(-1).toolTexts;
  assert.equal(actionResults.length, 7, `worker action results ${actionResults.length}`);
  assert.match(actionResults[0], /ForgeDesktopWorkerSmoke/);
  assert.match(actionResults[1], /capture\(ax\).*ForgeDesktopWorkerSmoke.*ok/i);
  assert.match(actionResults[2], /capture\(vision\).*ForgeDesktopWorkerSmoke.*ok/i);
  assert.match(actionResults[3], /zoom\(0,0,200,120\)/);
  assert.match(actionResults[4], /"ok":true/);
  assert.match(actionResults[5], /"ok":true/);
  assert.match(actionResults[6], /forge desktop smoke/);
  const saved = readFileSync(smokeFile, 'utf8');
  assert.equal(saved, 'forge desktop smoke', `worker saved text exactly once: ${JSON.stringify(saved)}`);

  // Run 2: computer_use:false role gets neither desktop tool and no dialogs.
  await prompt('off-role', 'WORKER_DESKTOP_OFF_ROLE run disabled role');
  const offChild = childRequests.filter(row => row.marker === 'off-role');
  assert(offChild.length >= 1, 'disabled role child provider was called');
  assert(offChild.every(row => !row.tools.includes('computer') && !row.tools.includes('computer_status')), `disabled role exposed desktop tools: ${JSON.stringify(offChild[0]?.tools)}`);
  assert.equal(confirms.length, 0, 'disabled role must not trigger confirmations');

  // Toggle the global switch off via the real settings menu.
  await toggleComputerUse('disable', 'enabled');
  assert(notifies.some(note => /Computer use disabled\./.test(note.message || '')), `missing disable notify: ${JSON.stringify(notifies)}`);
  assert.equal(JSON.parse(readFileSync(path.join(agent, 'forgeharness.json'), 'utf8')).computerUse, false);

  // Run 3: default worker with global setting off gets status only, no computer tool.
  await prompt('setting-off', 'WORKER_DESKTOP_SETTING_OFF run with global setting off');
  const settingOffChild = childRequests.filter(row => row.marker === 'setting-off');
  assert(settingOffChild.length >= 1, 'setting-off worker provider was called');
  assert(settingOffChild.every(row => !row.tools.includes('computer')), `setting-off worker exposed computer: ${JSON.stringify(settingOffChild[0]?.tools)}`);
  assert(settingOffChild.every(row => row.tools.includes('computer_status')), `setting-off worker should retain status: ${JSON.stringify(settingOffChild[0]?.tools)}`);
  assert.equal(confirms.length, 0, 'setting-off worker must not trigger confirmations');

  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `Pi exit ${exitCode}: ${proc.stderr()}`);
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  assert.equal(failure, undefined, String(failure || ''));

  const outbound = assertLoopbackOnly(path.join(root, 'network.jsonl'), port);
  assertZeroRealTokens(proc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message));
  assert(outbound.length > 0, 'loopback provider traffic must be recorded');

  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => setTimeout(resolve, 1200));
  const leftover = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `@(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*${root.replaceAll('\\', '/').replaceAll("'", "''")}*' }).Count`], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(Number(String(leftover.stdout || '').trim().split(/\s+/).pop()), 0, `leftover worker fixture processes: ${leftover.stdout}`);

  const lockFile = path.join(root, '.pi', 'forge', 'v1', 'desktop.sqlite');
  assert(existsSync(lockFile), 'qualified worker requests must create desktop lock');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(lockFile);
  const lockCount = Number(db.prepare('SELECT COUNT(*) AS c FROM desktop_lock').get().c);
  const epoch = Number(db.prepare('SELECT epoch FROM desktop_epoch WHERE id=1').get().epoch);
  db.close();
  assert.equal(lockCount, 0, 'worker desktop lock rows must be released');
  assert(epoch >= 7, `worker desktop epoch must advance across actions: ${epoch}`);

  console.log(JSON.stringify({
    versions,
    entry: extension,
    driver: { path: driver, version: manifest.binary_version, canonicalCopy: true },
    target: { pid: targetPid, window: 'ForgeDesktopWorkerSmoke' },
    worker: {
      defaultRoleTools: runChild[0].tools,
      actionResults: actionResults.map((text, index) => ({ index, preview: text.slice(0, 260) })),
      saved,
      confirms: confirms.map(row => row.title),
      offRoleTools: offChild[0].tools,
      settingOffTools: settingOffChild[0].tools,
      globalSettingsAfterDisable: false,
      menuModelTurns: 0,
    },
    lock: { rows: lockCount, epoch },
    loopbackRequests: outbound.length,
    outboundAttempts: 0,
    realInference: 0,
    networkKinds: [...new Set(readJsonl(path.join(root, 'network.jsonl')).map(row => row.kind))],
  }, null, 2));
} catch (error) {
  console.error(error.stack || String(error));
  console.error(JSON.stringify({ confirms, childRequests: childRequests.map(r => ({ marker: r.marker, tools: r.tools, toolCount: r.toolCount })), recent: proc?.records?.slice(-15), stderr: proc?.stderr?.() }, null, 2));
  process.exitCode = 1;
} finally {
  try { await proc?.stop?.(); } catch { /* best effort */ }
  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
