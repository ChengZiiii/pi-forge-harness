import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { appendFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIsolatedEnv } from '../../../tests/offline/hardened-env.mjs';

// Interactive acceptance host for native-computer-use 5.5 row 3.
// Starts an owned fixture window, a loopback scripted model provider, and a
// real Windows Terminal running Pi 1.10.0 TUI in an isolated environment with
// the candidate extension and real cua-driver. The human operator types
// /forge computer-use allow | limit [read|background] | revoke, answers the
// confirmation dialogs personally, and types RUN to ask the scripted model for
// the same seven desktop actions used by the grant matrix. This host never
// injects input into the terminal and never answers a safety dialog.
const here = path.dirname(fileURLToPath(import.meta.url));
const root = mkdtempSync(path.join(here, '.wt-grant-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });

const sourceDriverDir = path.join(process.env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin');
const extension = path.resolve(here, '../../../dist/index.js');
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');

let targetPid = 0;
let form;
let turn = 0;
let failure;
const events = [];
const providerLog = path.join(root, 'provider.jsonl');
let smokeFile = path.join(root, 'smoke.txt');

function sseToolCalls(res, id, call) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `${id}-call`, type: 'function', function: { name: call.tool, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function sseText(res, id, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
  return JSON.stringify(content ?? '');
}
function lastUserText(messages) {
  const users = (messages || []).filter(message => message.role === 'user');
  return messageText(users.at(-1)?.content ?? '');
}
function toolResultsAfterLastUser(messages) {
  let lastUser = -1;
  for (let i = 0; i < (messages || []).length; i++) if (messages[i].role === 'user') lastUser = i;
  return (messages || []).slice(lastUser + 1).filter(message => message.role === 'tool');
}
function report() {
  writeFileSync(path.join(root, 'events.json'), JSON.stringify({ targetPid, smokeFile, providerLog, events }, null, 2));
}
function sevenActions() {
  return [
    { action: 'list_windows' },
    { action: 'capture', pid: targetPid, mode: 'ax' },
    { action: 'capture', pid: targetPid, mode: 'vision' },
    { action: 'zoom', x: 0, y: 0, w: 200, h: 120 },
    { action: 'type', text: 'forge desktop smoke', delivery_mode: 'foreground' },
    { action: 'key', keys: 'ctrl+s', delivery_mode: 'foreground' },
    { action: 'capture', pid: targetPid, mode: 'ax' },
  ];
}

const server = createServer(async (req, res) => {
  try {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const messages = request.messages || [];
    const id = `wt-grant-${++turn}`;
    const user = lastUserText(messages);
    const done = toolResultsAfterLastUser(messages).length;
    const wantsRun = /\bRUN\b/.test(user);
    let reply;
    if (wantsRun) {
      const actions = sevenActions();
      if (done < actions.length) {
        const args = actions[done];
        reply = { tool: 'computer', args };
        appendFileSync(providerLog, JSON.stringify({ turn, user: user.slice(0, 120), actionIndex: done, args }) + '\n');
      } else {
        reply = { text: 'RUN complete' };
        appendFileSync(providerLog, JSON.stringify({ turn, user: user.slice(0, 120), complete: true }) + '\n');
      }
    } else {
      reply = { text: 'offline fixture: type RUN to request the seven desktop actions' };
      appendFileSync(providerLog, JSON.stringify({ turn, user: user.slice(0, 120), textReply: true }) + '\n');
    }
    events.push({ type: 'turn', turn, user: user.slice(0, 120), toolIndex: wantsRun ? done : null, reply: reply.tool || 'text' });
    report();
    if (reply.tool) sseToolCalls(res, id, reply);
    else sseText(res, id, reply.text);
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

if (!existsSync(sourceDriverDir)) throw new Error(`cua-driver source missing: ${sourceDriverDir}`);
const driverDir = path.join(env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin');
cpSync(sourceDriverDir, driverDir, { recursive: true, dereference: true });
const driver = path.join(driverDir, 'cua-driver.exe');
if (!existsSync(driver)) throw new Error(`copied cua-driver missing: ${driver}`);
env.PATH = String(env.PATH || '').split(';').filter(entry => !/cua-driver/i.test(entry)).join(';');
const manifestLine = spawnSync(driver, ['manifest'], { encoding: 'utf8', timeout: 20000, windowsHide: true }).stdout.split(/\r?\n/).filter(line => line.trim().startsWith('{')).pop();
const manifest = JSON.parse(manifestLine || '{}');
if (manifest.binary_version !== '0.28.2') throw new Error(`unexpected cua-driver version: ${manifest.binary_version}`);
if (path.resolve(manifest.mcp_invocation?.command || '').toLowerCase() !== path.resolve(driver).toLowerCase()) {
  throw new Error(`isolated driver does not resolve to copied binary: ${manifest.mcp_invocation?.command}`);
}

writeFileSync(smokeFile, '');
const formScript = path.join(root, 'form.ps1');
writeFileSync(formScript, [
  'Add-Type -AssemblyName System.Windows.Forms',
  'Add-Type -AssemblyName System.Drawing',
  '$form = New-Object System.Windows.Forms.Form',
  "$form.Text = 'ForgeDesktopSmoke'",
  '$form.Width = 480; $form.Height = 220',
  "$form.StartPosition = 'Manual'",
  '$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea',
  '$form.Location = New-Object System.Drawing.Point(($wa.Right - 500), ($wa.Bottom - 260))',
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
if (!targetPid) throw new Error(`fixture window failed to appear (launcher ${form.pid})`);
if (targetPid !== form.pid) throw new Error(`fixture window must belong to owned PowerShell (${targetPid} != ${form.pid})`);
report();

if (process.argv.includes('--smoke')) {
  const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'RUN' }] }),
  });
  const body = await response.text();
  if (!body.includes('"name":"computer"') || !body.includes('list_windows')) {
    throw new Error(`provider smoke failed: ${body.slice(0, 300)}`);
  }
  try { spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true }); } catch { /* ignore */ }
  server.close();
  rmSync(root, { recursive: true, force: true });
  console.log('SMOKE_OK');
  process.exit(0);
}

const quotePs = value => `'${String(value).replaceAll("'", "''")}'`;
const envLines = Object.entries(env)
  .filter(([key]) => key !== 'PA' && key !== 'PSModulePath')
  .map(([key, value]) => `$env:${key} = ${quotePs(value)}`);
const runPs1 = path.join(root, 'run-pi.ps1');
const args = [
  '--session-id', 'wt-grant-accept', '--offline', '--approve',
  '--no-extensions', '--no-mcp', '--no-prompt-templates', '--no-themes', '--no-context-files',
  '--provider', 'offline-script', '--model', 'script', '--extension', extension,
];
writeFileSync(runPs1, [
  ...envLines,
  `Set-Location -LiteralPath ${quotePs(work)}`,
  `& ${quotePs(pi)} ${args.map(quotePs).join(' ')}`,
  'Write-Host "PI_WT_EXIT:$LASTEXITCODE"',
  'Start-Sleep -Seconds 2',
].join('\n'));

const wtArgs = ['-w', 'new', 'new-tab', '--title', 'Pi Forge Grant Acceptance', 'powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runPs1];
const wt = spawn('wt.exe', wtArgs, { detached: true, stdio: 'ignore' });
wt.unref();
const state = { root, port, targetPid, smokeFile, providerLog, runPs1, wtPid: wt.pid, pi, driver, extension };
writeFileSync(path.join(here, 'wt-grant-accept-state.json'), JSON.stringify(state, null, 2));
console.log(JSON.stringify({ ...state, instructions: 'In the Windows Terminal window type /forge computer-use allow, then RUN, then limit/limit background, then RUN, then revoke, then RUN; answer every confirmation dialog personally. This host never types into the terminal.' }, null, 2));

const shutdown = () => {
  try { if (targetPid) spawnSync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true }); } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
setInterval(() => { report(); }, 1000);
