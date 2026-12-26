import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
import { checkVersions } from './version-check.mjs';

const { Terminal } = xterm;
const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(here, '.tui-'));
const readLog = p => { try { return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
const delay = ms => new Promise(r => setTimeout(r, ms));
let child, raw = '', stderr = '';
const term = new Terminal({ cols: 120, rows: 160, allowProposedApi: true });
const stages = [];

function screenLines() {
  return new Promise(resolve => {
    term.write('', () => {
      const buf = term.buffer.active;
      const lines = [];
      for (let i = 0; i < term.rows; i++) lines.push((buf.getLine(buf.viewportY + i)?.translateToString(true) ?? '').replace(/\s+$/, ''));
      resolve(lines);
    });
  });
}
async function screenText() {
  await delay(60);
  return (await screenLines()).join('\n');
}
function send(data) {
  if (data.startsWith('/') && data.endsWith('\r')) {
    child.stdin.write(`\x1b[200~${data.slice(0, -1)}\x1b[201~`);
    data = '\r';
  }
  child.stdin.write(data);
  return delay(140);
}
async function waitFor(predicate, label, timeout = 15000) {
  const until = Date.now() + timeout;
  let last = '';
  while (Date.now() < until) {
    last = await screenText();
    if (typeof predicate === 'function' ? predicate(last) : typeof predicate === 'string' ? last.includes(predicate) : predicate.test(last)) return last;
    if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode} while waiting for ${label}: ${stderr}`);
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}\n--- screen ---\n${last}\n--- provider ---\n${JSON.stringify(readLog(provider))}`);
}
async function waitLog(fn, label, timeout = 15000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const entries = readLog(provider);
    if (entries.some(fn)) return entries;
    if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode} while waiting for ${label}`);
    await delay(100);
  }
  throw new Error(`Timed out waiting for log: ${label}; log=${JSON.stringify(readLog(provider))}
--- screen ---
${await screenText()}`);
}
const detailText = input => {
  const lines = Array.isArray(input) ? input : String(input).split('\n');
  const idx = lines.findIndex(l => l.includes('Details'));
  return idx < 0 ? '' : lines.slice(idx, idx + 14).join('\n');
};
const selectedDescription = lines => {
  const text = detailText(lines);
  return ['Alpha task', 'Beta task', 'Gamma task'].find(d => text.includes(d)) ?? null;
};
async function selectDescription(target) {
  await send('g');
  for (let i = 0; i < 8; i++) {
    const lines = await screenLines();
    if (selectedDescription(lines) === target) return lines;
    await send('j');
  }
  throw new Error(`Could not select ${target}\n${(await screenLines()).join('\n')}`);
}
async function pickOption(substring, label, max = 20) {
  for (let i = 0; i <= max; i++) {
    const lines = await screenLines();
    if (lines.some(line => /^\s*→\s/.test(line) && line.includes(substring))) { await send('\r'); return; }
    await send('\u001b[B');
  }
  throw new Error(`could not select option containing "${substring}" (${label})\n${(await screenLines()).join('\n')}`);
}
const flat = text => text.replace(/\s+/g, ' ');
async function ensureDashboard() {
  let text = await screenText();
  if (text.includes('PI ORCHESTRATOR')) return text;
  if (!text.includes('Runs') || !text.includes('Top widget')) {
    await send('/agents\r');
    await waitFor(t => t.includes('Runs') && t.includes('Top widget'), 'overview menu');
    text = await screenText();
  }
  if (!text.includes('Runs') || text.includes('Running & queued list')) {
    await send('\u001b');
    await waitFor(t => t.includes('Runs') && t.includes('Top widget'), 'overview after runs category');
  }
  await pickOption('Runs', 'open runs category');
  await waitFor(t => t.includes('Running & queued list') && t.includes('Dashboard'), 'runs category');
  await pickOption('Dashboard', 'open dashboard');
  return waitFor(/PI ORCHESTRATOR/, 'dashboard reopen');
}

let network, provider, controlDir, server, port;
try {
  const agent = path.join(root, 'agent'), work = path.join(root, 'work');
  mkdirSync(agent); mkdirSync(work);
  mkdirSync(path.join(agent, 'agents'));
  mkdirSync(path.join(work, '.pi'));
  // Exercise trust with a resource Pi actually treats as project configuration.
  writeFileSync(path.join(work, '.pi', 'settings.json'), '{}');
  writeFileSync(path.join(agent, 'agents', 'fixture-reader.md'),
    '---\nname: fixture-reader\ndescription: Restricted fixture reader\ntools: read\nextensions: false\nskills: false\nprompt_mode: replace\n---\nROLE-TUI-FIXTURE Read the assigned fixture task.\n');
  writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ maxConcurrent: 1 }));
  controlDir = path.join(root, 'control'); mkdirSync(controlDir);
  network = path.join(root, 'network.jsonl');
  provider = path.join(root, 'provider.jsonl');

  const tasks = [
    { key: 'alpha', description: 'Alpha task', prompt: 'child-task-alpha' },
    { key: 'beta', description: 'Beta task', prompt: 'child-task-beta' },
    { key: 'gamma', description: 'Gamma task', prompt: 'child-task-gamma' },
  ];
  const plog = value => appendFileSync(provider, JSON.stringify({ ...value, at: Date.now() }) + '\n');
  const exists = file => { try { readFileSync(file); return true; } catch { return false; } };
  let parentRequests = 0;
  let seq = 0;
  const sse = (res, id, model, delta, finish, usage) => res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`);

  server = createServer(async (req, res) => {
    let aborted = false;
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = ''; for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      const toolNames = (request.tools || []).map(t => t.function?.name ?? t.name);
      const messages = request.messages ?? [];
      const userText = JSON.stringify(messages.filter(m => m.role === 'user').map(m => m.content));
      const results = messages.filter(m => m.role === 'tool' && /^tui-agent-[012]$/.test(m.tool_call_id));
      const isParent = userText.includes('launch fixture agents') || results.length > 0;
      if (results.length) plog({ event: 'parent-tool-results', results });
      const id = `fixture-${++seq}`;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      if (isParent) {
        parentRequests++;
        plog({ event: 'parent-stream-start', request: parentRequests, toolNames });
        if (parentRequests === 1) {
          const calls = tasks.map((t, i) => ({ index: i, id: `tui-agent-${i}`, type: 'function', function: { name: 'Agent', arguments: JSON.stringify({ prompt: t.prompt, description: t.description, subagent_type: 'fixture-reader', isolated: true, model: 'offline-script/script', run_in_background: true }) } }));
          plog({ event: 'parent-dispatch', count: tasks.length });
          sse(res, id, request.model, { role: 'assistant', tool_calls: calls }, null);
          sse(res, id, request.model, {}, 'tool_calls', { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
        } else {
          sse(res, id, request.model, { role: 'assistant', content: 'fixture parent complete' }, null);
          sse(res, id, request.model, {}, 'stop', { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
        }
        res.end('data: [DONE]\n\n');
        return;
      }

      const task = tasks.find(t => userText.includes(t.prompt))?.key ?? 'unknown';
      const hasSteer = userText.includes('steer-marker');
      plog({ event: 'child-stream-start', task, hasSteer });
      plog({ event: 'child-turn', task, hasSteer, request: parentRequests });
      sse(res, id, request.model, { role: 'assistant', content: `working on ${task}` }, null);
      let finished = false;
      const finish = (reason) => {
        if (finished) return;
        finished = true;
        clearInterval(releaseTimer);
        sse(res, id, request.model, {}, reason, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
        res.end('data: [DONE]\n\n');
      };
      let releaseTimer = null;
      if (task === 'alpha' && !hasSteer) {
        releaseTimer = setInterval(() => {
          if (exists(path.join(controlDir, 'release-alpha'))) {
            plog({ event: 'child-turn-release', task });
            finish('stop');
          }
        }, 50);
      }
      const onClose = () => {
        if (finished) return;
        finished = true;
        clearInterval(releaseTimer);
        if (!res.writableEnded) {
          aborted = true;
          plog({ event: 'child-stream-abort', task, hasSteer, clientAborted: aborted });
        }
      };
      res.on('close', onClose);
      req.on('aborted', onClose);
    } catch (e) {
      try { if (!res.headersSent) res.writeHead(500); res.end(String(e)); } catch {}
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));

  const env = {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
    OFFLINE_NETWORK_LOG: network, OFFLINE_LOCAL_PORT: String(port), OFFLINE_PROVIDER_LOG: provider, OFFLINE_PROVIDER_CONTROL: controlDir,
    NODE_OPTIONS: ['network-guard.cjs', 'tui-pipe.cjs'].map(f => `--require="${path.join(here, f).replaceAll('\\', '/')}"`).join(' '),
  };
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = ['--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-script', '--model', 'script',
    '--extension', path.resolve(here, '../../dist/index.js')];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  child.stdout.setEncoding('utf8').on('data', text => { raw += text; term.write(text); });
  child.stderr.on('data', x => { stderr += x.toString(); });

  const trust = /Trust project folder\?|Trust \(this session only\)/;
  const ready = /offline-script|\bscript\b/i;
  const startup = await waitFor(t => trust.test(t) || ready.test(t), 'isolated project trust or Pi TUI ready', 30000);
  if (trust.test(startup)) {
    await pickOption('Trust (this session only)', 'isolated project trust');
    await waitFor(t => !trust.test(t) && ready.test(t), 'Pi TUI ready', 30000);
    stages.push('session-only-trust');
  } else stages.push('ready-without-trust-prompt');
  await delay(2500);
  stages.push('startup');


  // Dispatch three background subagents: alpha starts, beta/gamma queue on maxConcurrent=1.
  await send('launch fixture agents\r');
  await waitLog(e => e.event === 'parent-stream-start', 'parent first turn');
  for (const task of tasks) {
    const prompt = await waitFor(t => t.includes('Start this background Agent?') && t.includes(task.description), `approval for ${task.description}`);
    assert(prompt.includes(task.prompt), `approval task mismatch:\n${prompt}`);
    await pickOption('Yes', `approve ${task.description}`);
  }
  await waitLog(e => e.event === 'child-stream-start' && e.task === 'alpha', 'alpha child start');
  await delay(600); // batch settle (smart join mode)
  stages.push('dispatch-alpha-running-beta-gamma-queued');

  // /agents overview
  await send('/agents\r');
  const menu = await waitFor(t => t.includes('Runs') && t.includes('Roles') && t.includes('Workflows') && t.includes('Settings & schedules') && t.includes('Health & diagnostics') && t.includes('Top widget'), '/agents overview');
  assert.match(flat(menu), /Pi Forge/, `overview title missing Pi Forge:\n${menu}`);
  assert.match(flat(menu), /Subagents running1 queued2/, `overview running/queued counts missing:\n${menu}`);
  stages.push('overview-shows-running-counts-and-categories');

  // Open dashboard through Runs -> Dashboard.
  await pickOption('Runs', 'open runs category');
  await waitFor(t => t.includes('Running & queued list') && t.includes('Dashboard') && t.includes('Execution tree'), 'runs category');
  await pickOption('Dashboard', 'open dashboard');
  let screen = await waitFor(/PI ORCHESTRATOR/, 'dashboard');
  assert.match(screen, /1 running/);
  assert.match(screen, /2 queued/);
  assert.match(screen, /▶ RUNNING/);
  assert.match(screen, /◔ QUEUED/);
  assert.match(screen, /Alpha task/);
  assert.match(screen, /Beta task/);
  assert.match(screen, /Gamma task/);
  assert.equal((screen.match(/fixture-reader/g) ?? []).length >= 3, true, `subagent list missing rows:\n${screen}`);
  assert.match(detailText((await screenLines()).join('\n')), /queued|running/);
  stages.push('dashboard-solo-list-running-queued');

  // Dashboard swarm action: select all three (space), press w, reopen dashboard.
  await send('g');
  await send(' ');
  await send('j');
  await send(' ');
  await send('j');
  await send(' ');
  await delay(300);
  screen = await screenText();
  assert.match(screen, /3 selected/, `multi-select not reflected:\n${screen}`);
  await send('w');
  await delay(700);
  screen = await screenText();
  if (!screen.includes('PI ORCHESTRATOR')) {
    screen = await ensureDashboard();
  }
  assert.match(screen, /SWARMS/, `swarm section missing from dashboard:\n${screen}`);
  assert.match(screen, /1 swarms/, `swarm count missing:\n${screen}`);
  assert.match(screen, /swarm-[a-z0-9-]+/, `swarm id missing:\n${screen}`);
  const swarmDetail = detailText((await screenLines()).join('\n'));
  assert.match(swarmDetail, /swarm: swarm-[a-z0-9-]+ \(3 members\)/, `swarm detail missing:\n${screen}`);
  stages.push('dashboard-swarm-section');

  // Enter on selected agent opens the conversation viewer.
  await selectDescription('Alpha task');
  await send('\r');
  screen = await waitFor(/↑↓ scroll/, 'conversation viewer');
  assert.match(screen, /working on alpha/, `conversation content missing:\n${screen}`);
  await send('q');
  await ensureDashboard();
  stages.push('dashboard-view-conversation');

  // Steer running Alpha via s editor; then release its held turn so the next
  // provider call contains the injected steer message.
  await selectDescription('Alpha task');
  await send('s');
  await waitFor(/Steering message \(injected into agent conversation\)/, 'steer editor');
  await send('\u0005 steer-marker\r');
  await delay(500);
  await ensureDashboard();
  writeFileSync(path.join(controlDir, 'release-alpha'), '1');
  await waitLog(e => e.event === 'child-turn' && e.task === 'alpha' && e.hasSteer === true, 'steered alpha turn', 15000);
  stages.push('dashboard-steer-running');

  // Cancel queued Beta with Shift+K.
  await ensureDashboard();
  await selectDescription('Beta task');
  let lines = await screenLines();
  assert.match(detailText(lines.join('\n')), /queued/, `Beta detail not queued:\n${lines.join('\n')}`);
  await send('K');
  await waitFor(/stopped/, 'beta stopped', 8000);
  screen = await waitFor(/1 running/, 'after queued cancel');
  assert.match(screen, /1 queued/, `expected one queued after cancelling Beta:\n${screen}`);
  stages.push('dashboard-cancel-queued');

  // Cancel running Alpha with Shift+K; queued Gamma should start.
  await selectDescription('Alpha task');
  lines = await screenLines();
  assert.match(detailText(lines.join('\n')), /running/, `Alpha detail not running:\n${lines.join('\n')}`);
  await send('K');
  await waitLog(e => e.event === 'child-stream-start' && e.task === 'gamma', 'gamma start after alpha abort', 10000);
  await waitLog(e => e.event === 'child-stream-abort' && e.task === 'alpha', 'alpha stream abort', 10000);
  screen = await waitFor(/working on gamma/, 'gamma activity displayed in dashboard', 10000);
  await waitFor(/1 running/, 'gamma running header', 10000);
  screen = await waitFor(/0 queued/, 'gamma queue drained', 10000);
  assert.equal(readLog(provider).some(e => e.event === 'child-stream-start' && e.task === 'beta'), false, 'queued Beta started despite cancel');
  stages.push('dashboard-cancel-running-starts-next');

  // Reload: close dashboard/menu back to prompt, /reload should stop Gamma and
  // clear the agent list (no stale Running agents/dashboard menu entries).
  await send('q');
  await delay(300);
  screen = await screenText();
  if (screen.includes('Runs') && screen.includes('Top widget')) await send('\u001b');
  await waitFor(t => !t.includes('Runs') && !t.includes('Top widget') && !t.includes('PI ORCHESTRATOR'), 'prompt after closing menus', 8000);
  await send('/reload\r');
  await waitLog(e => e.event === 'child-stream-abort' && e.task === 'gamma', 'gamma abort on reload', 20000);
  await waitFor(/Reloaded keybindings/, 'reload complete', 20000);
  await delay(2500);
  await send('/agents\r');
  screen = await waitFor(t => t.includes('Runs') && t.includes('Roles') && t.includes('Top widget'), '/agents overview after reload', 20000);
  assert.match(flat(screen), /Subagents running0 queued0/, `overview should show zero agents after reload:\n${screen}`);
  assert.doesNotMatch(screen, /Running agents/, `stale Running agents after reload:\n${screen}`);
  assert.doesNotMatch(screen, /Interactive dashboard/, `stale dashboard entry after reload:\n${screen}`);
  stages.push('reload-clears-agents');

  const networkEntries = readLog(network);
  assert.equal(networkEntries.every(e => e.kind === 'allowed-loopback' && e.port === port), true, `unexpected network attempts: ${JSON.stringify(networkEntries)}`);
  stages.push('no-external-network');
  console.log(JSON.stringify({
    ok: true, versions, stages,
    observedKeys: ['/agents', 'down+enter', 'g/j/space', 'w', 'enter', 'q', 's', 'ctrl+e', 'K', '/reload', 'esc'],
    providerEvents: readLog(provider).length,
    localLoopbackRequests: networkEntries.length,
    blockedOutboundAttempts: 0,
  }));
} catch (e) {
  console.error(JSON.stringify({
    stages,
    screen: (await screenLines().catch(() => [])).join('\n'),
    stderr,
    provider: readLog(provider ?? ''),
    network: readLog(network ?? ''),
  }));
  throw e;
} finally {
  if (child?.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  try { server?.closeAllConnections?.(); server?.close(); } catch {}
  try { rmSync(root, { recursive: true, force: true }); } catch {}
  try { term.dispose(); } catch {}
}
