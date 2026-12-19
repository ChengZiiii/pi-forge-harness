import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc, until } from './rpc-harness.mjs';

// Real Pi 1.10.0 RPC + real cua-driver Worker acceptance:
// - default worker role receives computer + computer_status and performs the same
//   seven actions as the main desktop fixture; all nine missing-permission prompts
//   are relayed to the owning main RPC confirm UI with worker requester identity.
// - denying one worker read prevents dispatch and the next read still recovers.
// - computer_use: false role has neither desktop tool, emits no confirm or driver
//   activity and never creates the desktop lock.
// The copied canonical driver lives inside the isolated LOCALAPPDATA; the target
// window is fixture-owned; loopback scripted provider only; zero real tokens.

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
    const parent = /WORKER_DESKTOP_(RUN|DENY|OFF)/.test(user);
    let reply;
    if (parent) {
      parentRequests.push({ id, user: user.slice(0, 80), tools, toolCount: toolResults.length });
      if (toolResults.length >= 1) {
        reply = textReply('parent completed worker task');
      } else if (user.includes('WORKER_DESKTOP_RUN')) {
        reply = toolCall('Agent', { prompt: 'worker-desktop-run-target', description: 'desktop worker', subagent_type: 'desktop-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`);
      } else if (user.includes('WORKER_DESKTOP_DENY')) {
        reply = toolCall('Agent', { prompt: 'worker-desktop-deny-target', description: 'desktop worker deny', subagent_type: 'desktop-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`);
      } else {
        reply = toolCall('Agent', { prompt: 'worker-desktop-off-target', description: 'desktop worker off', subagent_type: 'desktop-off', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`);
      }
    } else {
      const marker = user.includes('worker-desktop-deny-target') ? 'deny' : user.includes('worker-desktop-off-target') ? 'off' : 'run';
      childRequests.push({ id, marker, tools, toolCount: toolResults.length, toolTexts });
      if (marker === 'off') {
        reply = textReply('desktop-off worker done');
      } else if (marker === 'deny') {
        if (toolResults.length === 0) reply = toolCall('computer', { action: 'capture', pid: targetPid, mode: 'ax' }, `${id}-capture`);
        else if (toolResults.length === 1) reply = toolCall('computer', { action: 'list_windows' }, `${id}-list`);
        else reply = textReply('deny worker done');
      } else {
        const script = [
          { action: 'list_windows' },
          { action: 'capture', pid: targetPid, mode: 'ax' },
          { action: 'capture', pid: targetPid, mode: 'vision' },
          { action: 'zoom', x: 0, y: 0, w: 200, h: 120 },
          { action: 'type', text: currentGrantPhase === 'baseline' ? 'forge desktop smoke' : `forge grant worker ${currentGrantPhase}`, delivery_mode: 'foreground' },
          { action: 'key', keys: 'ctrl+s', delivery_mode: 'foreground' },
          { action: 'capture', pid: targetPid, mode: 'ax' },
        ];
        if (toolResults.length < script.length) reply = toolCall('computer', script[toolResults.length], `${id}-action-${toolResults.length}`);
        else reply = textReply('desktop worker seven actions complete');
      }
    }
    if (reply.tool_calls) sse(res, id, reply);
    else sse(res, id, reply);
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
let expectedConfirms = [];
let confirms = [];
let confirmFailures = [];
let unexpectedDialogs = [];
let currentWorkerLabel;
let currentGrantPhase = 'baseline';
let commandConfirmDecision = true;
const commandConfirms = [];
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
      if (event.type === 'extension_ui_request' && event.method === 'confirm') {
        const title = String(event.title ?? '');
        const message = String(event.message ?? '');
        if (/desktop session authorization/i.test(title)) {
          commandConfirms.push({ id: event.id, title, message });
          proc.respond(event, { confirmed: commandConfirmDecision });
          return;
        }
        const expected = expectedConfirms[confirms.length];
        confirms.push({ id: event.id, title, message, allowed: expected ? expected.allow : false });
        let ok = expected ? expected.allow : false;
        const fail = reason => confirmFailures.push({ index: confirms.length - 1, title, reason, message: message.slice(0, 500) });
        if (!expected) fail('unexpected extra confirmation');
        else {
          const match = title.match(/^Desktop permission \(worker (desktop-worker #\w{8})\): (.+)$/);
          if (!match) fail(`worker title shape: ${JSON.stringify(title)}`);
          else {
            if (!currentWorkerLabel) currentWorkerLabel = match[1];
            if (match[1] !== currentWorkerLabel) fail(`worker label changed: ${match[1]} != ${currentWorkerLabel}`);
            if (match[2] !== expected.permission) fail(`permission ${match[2]} != ${expected.permission}`);
          }
          if (!message.includes(`Requester: worker ${currentWorkerLabel ?? ''}`)) fail('missing worker requester identity');
          if (!message.includes(`Action: ${expected.action}`)) fail('missing action');
          if (!message.includes(`Permission: ${expected.permission}`)) fail('missing permission');
          if (!message.includes('Scope: this single action only')) fail('missing single-action scope');
          if (expected.target && !message.includes(`Target: ${expected.target}`)) fail('missing target');
          if (expected.preview && !message.includes(expected.preview)) fail('missing preview');
          if (expected.foreground && !message.includes(`Foreground: ${expected.foreground}`)) fail('missing foreground flag');
          if (/Enable desktop driver|forge-desktop/i.test(title + message)) fail('old enable flow leaked');
        }
        proc.respond(event, { confirmed: ok });
      } else if (event.type === 'extension_ui_request' && ['select', 'input', 'editor'].includes(event.method)) {
        unexpectedDialogs.push({ method: event.method, title: event.title });
        proc.respond(event, { cancelled: true });
      }
    },
  });
  const commandsStart = proc.records.length;
  proc.send({ id: 'commands', type: 'get_commands' });
  const commands = await proc.waitRecordFrom(commandsStart, e => e.type === 'response' && e.id === 'commands', 'get_commands');
  assert.equal(commands.success, true);
  const names = commands.data.commands.map(command => command.name);
  assert(names.includes('agents') && names.includes('agent'));
  assert(!names.includes('forge-desktop') && !names.includes('swarm-accept'));
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));

  // Run 1: default worker role performs the seven actions with nine relayed prompts.
  expectedConfirms = [
    { allow: true, permission: 'computer:read', action: 'list_windows', target: 'current captured target' },
    { allow: true, permission: 'computer:read', action: 'capture', target: `app=captured target pid=${targetPid} window=captured` },
    { allow: true, permission: 'computer:read', action: 'capture', target: `app=captured target pid=${targetPid} window=captured` },
    { allow: true, permission: 'computer:read', action: 'zoom', target: 'current captured target' },
    { allow: true, permission: 'computer:foreground', action: 'type', preview: 'Text preview: forge desktop smoke', foreground: 'yes' },
    { allow: true, permission: 'computer', action: 'type', preview: 'Text preview: forge desktop smoke', foreground: 'yes' },
    { allow: true, permission: 'computer:foreground', action: 'key', preview: 'Keys: ctrl+s', foreground: 'yes' },
    { allow: true, permission: 'computer', action: 'key', preview: 'Keys: ctrl+s', foreground: 'yes' },
    { allow: true, permission: 'computer:read', action: 'capture', target: `app=captured target pid=${targetPid} window=captured` },
  ];
  const runStart = proc.records.length;
  proc.send({ id: 'run', type: 'prompt', message: 'WORKER_DESKTOP_RUN perform the seven actions' });
  const runResp = await proc.waitRecordFrom(runStart, e => e.type === 'response' && e.id === 'run', 'run response');
  assert.equal(runResp.success, true, JSON.stringify(runResp));
  await proc.waitRecordFrom(runStart, e => e.type === 'agent_settled', 'run settled', { timeout: 90000 });
  assert.equal(confirmFailures.length, 0, JSON.stringify(confirmFailures));
  assert.equal(confirms.length, 9, `default worker confirm count ${confirms.length}`);
  assert.equal(unexpectedDialogs.length, 0, JSON.stringify(unexpectedDialogs));
  assert.equal(new Set(confirms.map(c => c.id)).size, 9, 'confirm ids must be unique per request');
  const runChild = childRequests.filter(row => row.marker === 'run');
  assert.equal(runChild.length, 8, `child turns ${runChild.length}`);
  assert(runChild.every(row => row.tools.includes('computer') && row.tools.includes('computer_status')), `default worker tools: ${JSON.stringify(runChild[0]?.tools)}`);
  const actionResults = runChild.at(-1).toolTexts;
  assert.equal(actionResults.length, 7, `worker action results ${actionResults.length}`);
  assert.match(actionResults[0], /forge/i);
  assert.match(actionResults[1], /capture\(ax\).*ForgeDesktopWorkerSmoke.*ok/i);
  assert.match(actionResults[2], /capture\(vision\).*ForgeDesktopWorkerSmoke.*ok/i);
  assert.match(actionResults[3], /zoom\(0,0,200,120\)/);
  assert.match(actionResults[4], /"ok":true/);
  assert.match(actionResults[5], /"ok":true/);
  assert.match(actionResults[6], /forge desktop smoke/);
  assert.equal((actionResults[6].match(/forge desktop smoke/g) ?? []).length >= 1, true);
  const saved = readFileSync(smokeFile, 'utf8');
  assert.equal(saved, 'forge desktop smoke', `worker saved text exactly once: ${JSON.stringify(saved)}`);
  const afterRun = confirms.length;

  // Run 2: deny the first worker read; no input or capture-side effect, next read recovers.
  expectedConfirms = [
    ...expectedConfirms,
    { allow: false, permission: 'computer:read', action: 'capture', target: `app=captured target pid=${targetPid} window=captured` },
    { allow: true, permission: 'computer:read', action: 'list_windows', target: 'current captured target' },
  ];
  currentWorkerLabel = undefined;
  const denyStart = proc.records.length;
  proc.send({ id: 'deny', type: 'prompt', message: 'WORKER_DESKTOP_DENY deny one worker read' });
  const denyResp = await proc.waitRecordFrom(denyStart, e => e.type === 'response' && e.id === 'deny', 'deny response');
  assert.equal(denyResp.success, true, JSON.stringify(denyResp));
  await proc.waitRecordFrom(denyStart, e => e.type === 'agent_settled', 'deny settled', { timeout: 60000 });
  assert.equal(confirmFailures.length, 0, JSON.stringify(confirmFailures));
  assert.equal(confirms.length - afterRun, 2, 'deny run must ask two worker reads');
  const denyChild = childRequests.filter(row => row.marker === 'deny');
  assert.equal(denyChild.length, 3, `deny child turns ${denyChild.length}`);
  const denyResults = denyChild.at(-1).toolTexts;
  assert.equal(denyResults.length, 2, `deny tool results ${denyResults.length}`);
  assert.match(denyResults[0], /denied|failed|cancelled/i, `denied read result: ${denyResults[0].slice(0, 300)}`);
  assert.match(denyResults[1], /"ok":true|list_windows/i, `recovered read result: ${denyResults[1].slice(0, 300)}`);
  assert.equal(readFileSync(smokeFile, 'utf8'), 'forge desktop smoke', 'denied read must not alter saved text');
  const afterDeny = confirms.length;

  // Run 3: computer_use: false role gets neither desktop tool, no confirm, no lock.
  expectedConfirms = [...expectedConfirms];
  const offStart = proc.records.length;
  proc.send({ id: 'off', type: 'prompt', message: 'WORKER_DESKTOP_OFF run disabled role' });
  const offResp = await proc.waitRecordFrom(offStart, e => e.type === 'response' && e.id === 'off', 'off response');
  assert.equal(offResp.success, true, JSON.stringify(offResp));
  await proc.waitRecordFrom(offStart, e => e.type === 'agent_settled', 'off settled', { timeout: 60000 });
  const offChild = childRequests.filter(row => row.marker === 'off');
  assert.equal(offChild.length >= 1, true, 'disabled role child provider was called');
  assert(offChild.every(row => !row.tools.includes('computer') && !row.tools.includes('computer_status')), `disabled role exposed desktop tools: ${JSON.stringify(offChild[0]?.tools)}`);
  assert.equal(confirms.length, afterDeny, 'disabled role must not trigger confirmations');

  // Grant matrix: default worker repeats seven actions under read-only,
  // background-input-only, full grant, and revoked scopes (4/7/0/9 prompts).
  const workerDialogsFor = (phase) => {
    const text = `forge grant worker ${phase}`;
    const read = (action, target) => ({ allow: true, permission: 'computer:read', action, target });
    const input = (permission, action) => ({ allow: true, permission, action, preview: action === 'type' ? `Text preview: ${text}` : 'Keys: ctrl+s', foreground: 'yes' });
    const all = [
      read('list_windows', 'current captured target'),
      read('capture', `app=captured target pid=${targetPid} window=captured`),
      read('capture', `app=captured target pid=${targetPid} window=captured`),
      read('zoom', 'current captured target'),
      input('computer:foreground', 'type'), input('computer', 'type'),
      input('computer:foreground', 'key'), input('computer', 'key'),
      read('capture', `app=captured target pid=${targetPid} window=captured`),
    ];
    if (phase === 'read') return [all[4], all[5], all[6], all[7]];
    if (phase === 'background') return [all[0], all[1], all[2], all[3], all[4], all[6], all[8]];
    if (phase === 'revoked') return all;
    if (phase === 'all') return [];
    throw new Error(`unknown worker grant phase ${phase}`);
  };
  const grantPhases = [
    { name: 'read', command: '/forge computer-use limit', scope: 'read' },
    { name: 'background', command: '/forge computer-use limit background', scope: 'background-input' },
    { name: 'all', command: '/forge computer-use allow', scope: 'all' },
    { name: 'revoked', command: '/forge computer-use revoke', scope: 'none' },
  ];
  const grantResults = [];
  for (const phase of grantPhases) {
    commandConfirmDecision = true;
    const cmdStart = proc.records.length;
    const cmdConfirmsBefore = commandConfirms.length;
    proc.send({ id: `grant-cmd-${phase.name}`, type: 'prompt', message: phase.command });
    const cmdResp = await proc.waitRecordFrom(cmdStart, e => e.type === 'response' && e.id === `grant-cmd-${phase.name}`, `grant command ${phase.name}`);
    assert.equal(cmdResp.success, true, JSON.stringify(cmdResp));
    assert.equal(commandConfirms.length - cmdConfirmsBefore, 1, `${phase.command} must show one user confirmation`);
    assert.match(commandConfirms.at(-1).message, /Current scope:/);
    assert.match(commandConfirms.at(-1).message, new RegExp(`New scope: ${phase.scope}`));
    const cmdNotify = proc.records.slice(cmdStart).filter(e => e.type === 'extension_ui_request' && e.method === 'notify').at(-1);
    const cmdReply = JSON.parse(cmdNotify.message);
    assert.equal(cmdReply.updated, true, JSON.stringify(cmdReply));
    assert.equal(cmdReply.authorization.scope, phase.scope);

    const statusStart = proc.records.length;
    proc.send({ id: `grant-status-${phase.name}`, type: 'prompt', message: '/forge status' });
    await proc.waitRecordFrom(statusStart, e => e.type === 'response' && e.id === `grant-status-${phase.name}`, `grant status ${phase.name}`);
    const statusNotify = proc.records.slice(statusStart).filter(e => e.type === 'extension_ui_request' && e.method === 'notify').at(-1);
    assert.equal(JSON.parse(statusNotify.message).desktop.authorization.scope, phase.scope);

    expectedConfirms.push(...workerDialogsFor(phase.name));
    currentGrantPhase = phase.name;
    currentWorkerLabel = undefined;
    const beforeConfirm = confirms.length;
    const childBefore = childRequests.length;
    const phaseStart = proc.records.length;
    proc.send({ id: `grant-run-${phase.name}`, type: 'prompt', message: `WORKER_DESKTOP_RUN grant ${phase.name}` });
    const phaseResp = await proc.waitRecordFrom(phaseStart, e => e.type === 'response' && e.id === `grant-run-${phase.name}`, `grant run ${phase.name} response`);
    assert.equal(phaseResp.success, true, JSON.stringify(phaseResp));
    await proc.waitRecordFrom(phaseStart, e => e.type === 'agent_settled', `grant run ${phase.name} settled`, { timeout: 120000 });
    assert.equal(confirmFailures.length, 0, JSON.stringify(confirmFailures));
    const phaseConfirms = confirms.slice(beforeConfirm);
    const planned = workerDialogsFor(phase.name);
    assert.equal(phaseConfirms.length, planned.length, `${phase.name}: worker confirms ${JSON.stringify(phaseConfirms.map(row => row.title))}`);
    const childRows = childRequests.slice(childBefore).filter(row => row.marker === 'run');
    assert.equal(childRows.length, 8, `${phase.name}: child turns ${childRows.length}`);
    const phaseTexts = childRows.at(-1).toolTexts;
    assert.equal(phaseTexts.length, 7, `${phase.name}: child tool results ${phaseTexts.length}`);
    const suffix = 'Desktop authorization: session grant';
    if (phase.scope === 'read') {
      for (const i of [0, 1, 2, 3, 6]) assert.match(phaseTexts[i], /session grant \(read\) waived computer:read/);
      for (const i of [4, 5]) assert(!phaseTexts[i].includes(suffix), `${phase.name} action ${i} unexpected waiver`);
    } else if (phase.scope === 'background-input') {
      for (const i of [0, 1, 2, 3, 6]) assert(!phaseTexts[i].includes(suffix), `${phase.name} action ${i} unexpected waiver`);
      for (const i of [4, 5]) assert.match(phaseTexts[i], /session grant \(background-input\) waived computer(?!:)/);
    } else if (phase.scope === 'all') {
      assert(phaseTexts.every(text => /session grant \(all\) waived/.test(text)));
    } else {
      assert(phaseTexts.every(text => !text.includes(suffix)), `${phase.name}: revoked actions must not claim waiver`);
    }
    grantResults.push({
      name: phase.name, scope: phase.scope, command: phase.command,
      confirms: phaseConfirms.map(row => row.title),
      suffixLines: phaseTexts.map(text => (text.match(/Desktop authorization: .*/) ?? [''])[0]).filter(Boolean),
    });
  }
  const grantSaved = readFileSync(smokeFile, 'utf8');
  assert.equal(grantSaved, 'forge desktop smoke' + grantPhases.map(phase => `forge grant worker ${phase.name}`).join(''), `worker grant saved text: ${JSON.stringify(grantSaved)}`);

  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `Pi exit ${exitCode}: ${proc.stderr()}`);
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  assert.equal(failure, undefined, String(failure || ''));

  const outbound = assertLoopbackOnly(path.join(root, 'network.jsonl'), port);
  const mainMessages = proc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
  assertZeroRealTokens(mainMessages);
  for (const row of readJsonl(path.join(root, 'network.jsonl'))) assert.equal(row.kind, 'allowed-loopback');
  assert(outbound.length > 0, 'loopback provider traffic must be recorded');

  // Close our fixture window before process cleanup audit.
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
      label: currentWorkerLabel,
      defaultRoleTools: runChild[0].tools,
      actionResults: actionResults.map((text, index) => ({ index, preview: text.slice(0, 260) })),
      saved,
      confirms: confirms.slice(0, afterRun).map(row => row.title),
      deniedReadThenRecovered: true,
      offRoleTools: offChild[0].tools,
      offRoleConfirmations: confirms.length - afterDeny,
    },
    lock: { rows: lockCount, epoch },
    loopbackRequests: outbound.length,
    outboundAttempts: 0,
    realInference: 0,
    grantMatrix: {
      phases: grantResults,
      commandConfirms: commandConfirms.map(row => ({ title: row.title, lines: row.message.split('\n').slice(0, 4) })),
      saved: grantSaved,
    },
    confirmChecks: { total: confirms.length, uniqueIds: new Set(confirms.map(c => c.id)).size, failures: confirmFailures.length },
  }, null, 2));
} catch (error) {
  console.error(error.stack || String(error));
  console.error(JSON.stringify({ confirmFailures, confirms, childRequests: childRequests.map(r => ({ marker: r.marker, tools: r.tools, toolCount: r.toolCount })), recent: proc?.records?.slice(-15), stderr: proc?.stderr?.() }, null, 2));
  process.exitCode = 1;
} finally {
  try { await proc?.stop?.(); } catch { /* best effort */ }
  if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true });
  if (form?.pid) spawnSync('taskkill', ['/pid', String(form.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
