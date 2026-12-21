// permission-probe.mjs — Reusable real-Pi RPC driver for permission
// acceptance (unify-tools-and-permission-modes task 1.2 and later 3.x legs).
//
// What it does, per run:
//  - Builds a fresh isolated environment: HOME/USERPROFILE/APPDATA/… all point
//    at a temp root; PI_CODING_AGENT_DIR, PI_FORGE_DATA_DIR isolated; network
//    guard preload blocks any non-loopback socket and logs attempts.
//  - Spawns REAL installed Pi 1.10.0 in --mode rpc with an explicit --tools
//    allowlist (default: read,grep,find,ls), the Forge dist extension loaded
//    explicitly, and a loopback scripted OpenAI-compatible provider (zero real
//    model traffic).
//  - The scripted model issues the requested tool calls in sequence (grep →
//    find → read → ls …), then stops. The driver records EVERY RPC event with
//    timestamps, every extension_ui_request (select/confirm/notify), every
//    tool_execution_start/end with toolName/toolCallId/isError, and the
//    provider request bodies (tool declarations + full message transcript,
//    which shows how many times each file content was actually sent to the
//    model = "actual reads" from the model's perspective).
//  - UI dialogs: configurable policy per run.
//      autoDenyAll  (default) → every confirm/select is DENIED and logged
//      autoApproveExternal     → only confirms whose text matches "Allow
//                                external search?" are approved; everything
//                                else denied
//      recordOnly             → leave unanswered (they timeout in-host)
//  - Emits a JSON summary { run, scenarios, uiRequests, toolCalls, reads,
//    providerRequests } to stdout (tail) and full event log files under the
//    run dir.
//
// Usage:
//   node permission-probe.mjs --scenario internal --out <runDir>
//   node permission-probe.mjs --scenario external-link --ui autoApproveExternal --out <runDir>
//   node permission-probe.mjs --scenario git-excludes --out <runDir>
//   node permission-probe.mjs --list-scenarios
//   PI_FORGE_DIST=<path-to-index.js> node permission-probe.mjs …
//   PI_CMD=<path-to-pi.cmd> node permission-probe.mjs …
//
// Scenarios:
//   internal     workspace-only fixtures; consecutive grep, find, read, ls on
//                the same files; no external links.
//   external-link workspace + an outside-workspace target reachable through a
//                workspace junction; grep across it and read a file through it.
//   git-excludes workspace is a git repo; HOME .gitconfig sets
//                core.excludesFile pointing at a HOME ignore file with a
//                global ignore rule; exercises the global-ignore discovery
//                path in Forge search (external_directory authorize of the
//                config/ignore sources when HOME is outside the workspace).
//
// This script writes ONLY inside its own run directory (temp) and the --out
// evidence directory. It never touches the product repo besides reading the
// dist extension, and never touches the real user config.

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const offlineDir = path.resolve(here, '../../../tests/offline');
const repoDist = path.resolve(here, '../../../dist/index.js');
const baselineDist = path.join(here, 'dist-e8194db', 'index.js');

const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = process.env.PI_FORGE_DIST || baselineDist;
const NEEDLE = 'PermNeedle_77';

const args = process.argv.slice(2);
function argValue(name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}
const scenarioName = argValue('--scenario') || 'internal';
const uiPolicy = argValue('--ui') || 'autoDenyAll';
const outDir = argValue('--out') || path.join(here, 'runs', `${scenarioName}-${Date.now()}`);
const keepRun = args.includes('--keep-run');
const timeoutMs = Number(argValue('--timeout') || 120000);

const SCENARIOS = {
  // Ordered scripted tool calls per scenario; each entry is one provider turn.
  internal: [
    { tool: 'grep', args: { pattern: NEEDLE, path: 'src' } },
    { tool: 'grep', args: { pattern: NEEDLE, path: 'src' } }, // repeat: dedup/auth behavior
    { tool: 'find', args: { pattern: '**/*.txt', path: 'src' } },
    { tool: 'read', args: { path: 'src/alpha.txt' } },
    { tool: 'read', args: { path: 'src/alpha.txt' } }, // repeat read
    { tool: 'ls', args: { path: 'src' } },
    { tool: 'ls', args: { path: 'src' } }, // repeat ls
  ],
  'external-link': [
    { tool: 'grep', args: { pattern: NEEDLE, path: 'link-out' } },
    { tool: 'read', args: { path: 'link-out/secret.txt' } },
    { tool: 'ls', args: { path: 'link-out' } },
  ],
  'git-excludes': [
    { tool: 'grep', args: { pattern: NEEDLE } },
    { tool: 'grep', args: { pattern: NEEDLE } },
    { tool: 'find', args: { pattern: '**/*' } },
  ],
};
if (args.includes('--list-scenarios') || !SCENARIOS[scenarioName]) {
  console.log(JSON.stringify({ scenarios: Object.keys(SCENARIOS), selected: SCENARIOS[scenarioName] ? scenarioName : null }));
  process.exit(SCENARIOS[scenarioName] ? 0 : 2);
}

// ---- isolated workspace fixture -------------------------------------------------

mkdirSync(outDir, { recursive: true });
const root = mkdtempSync(path.join(tmpdir(), `perm-probe-${scenarioName}-`));
const work = path.join(root, 'work');
const home = path.join(root, 'home'); // isolated HOME == agent root (outside work)
mkdirSync(work, { recursive: true });
mkdirSync(home, { recursive: true });
const networkLog = path.join(root, 'network.jsonl');

function writeWorkFixture() {
  const src = path.join(work, 'src');
  mkdirSync(src, { recursive: true });
  writeFileSync(path.join(src, 'alpha.txt'), `line one\n${NEEDLE} alpha\nline three\n`, 'utf8');
  writeFileSync(path.join(src, 'beta.txt'), `header\n${NEEDLE} beta\n`, 'utf8');
  writeFileSync(path.join(src, 'note.md'), `# no ${NEEDLE} here\n`, 'utf8');
}
function writeExternalFixture() {
  const out = path.join(root, 'outside-target');
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, 'secret.txt'), `outside ${NEEDLE} secret\n`, 'utf8');
  return out;
}
function writeGitFixture() {
  // work is a git repo (dir marker only; no git binary needed for the marker,
  // rg/Forge only need the .git marker to enable global excludes).
  mkdirSync(path.join(work, '.git'), { recursive: true });
  writeFileSync(path.join(work, '.gitignore'), 'ignored-dir/\n*.ignored\n', 'utf8');
  mkdirSync(path.join(work, 'ignored-dir'), { recursive: true });
  writeFileSync(path.join(work, 'ignored-dir', 'needle-ignored.txt'), `${NEEDLE} ignored\n`, 'utf8');
  writeFileSync(path.join(work, 'noise.ignored'), `${NEEDLE} ignored ext\n`, 'utf8');
  writeFileSync(path.join(work, 'keep.txt'), `${NEEDLE} keep\n`, 'utf8');
  // HOME git config pointing at a HOME-side excludesFile (outside the repo).
  const cfgDir = path.join(home, '.config', 'git');
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(path.join(home, '.gitconfig'), '[core]\n\texcludesFile = ~/.config/git/ignore\n', 'utf8');
  writeFileSync(path.join(cfgDir, 'ignore'), `.perm-global-ignore\n`, 'utf8');
  mkdirSync(path.join(work, '.perm-global-ignore'), { recursive: true });
  writeFileSync(path.join(work, '.perm-global-ignore', 'deep.txt'), `${NEEDLE} global-ignored dir\n`, 'utf8');
}

if (scenarioName === 'internal' || scenarioName === 'git-excludes') writeWorkFixture();
if (scenarioName === 'external-link' || scenarioName === 'git-excludes') writeExternalFixture();
if (scenarioName === 'git-excludes') writeGitFixture();
if (scenarioName === 'external-link') {
  writeWorkFixture();
  const out = writeExternalFixture();
  // junction: workspace link → outside target (Windows; no admin required).
  symlinkSync(out, path.join(work, 'link-out'), 'junction');
}

// ---- scripted loopback provider --------------------------------------------------

const parentRequests = [];
const childRequests = [];
let failure;
let requestCounter = 0;
const script = SCENARIOS[scenarioName];

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(t => ({ name: t.function?.name, description: t.function?.description ?? '' })).filter(t => t.name);
    const messages = request.messages || [];
    const isParent = tools.some(t => t.name === 'Agent') || !childRequests.length && !tools.length ? tools.some(t => t.name === 'Agent') || true : tools.some(t => t.name === 'Agent');
    // This probe never dispatches workers: treat every request as the main session.
    const id = `req-${++requestCounter}`;
    const toolResults = messages.filter(m => m.role === 'tool' || m.role === 'toolResult');
    const step = toolResults.length;
    parentRequests.push({
      id, step,
      tools: tools.map(t => t.name),
      descriptions: Object.fromEntries(tools.map(t => [t.name, t.description])),
      // Full transcript: how many times each file's content actually reached the model.
      toolResultTexts: toolResults.map(m => {
        const c = m.content;
        return typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p?.text ?? '').join('\n') : '';
      }),
      messages: messages.map(m => ({ role: m.role, content: typeof m.content === 'string' ? m.content.slice(0, 400) : Array.isArray(m.content) ? m.content.map(p => ({ type: p?.type, text: (p?.text ?? '').slice(0, 400) })) : undefined })),
    });
    if (step >= script.length) {
      sse(res, id, { content: `probe-complete ${scenarioName}` });
      return;
    }
    const call = script[step];
    sse(res, id, { tool_calls: [{ index: 0, id: `${id}-c0`, type: 'function', function: { name: call.tool, arguments: JSON.stringify(call.args) } }] });
  } catch (error) {
    failure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
function sse(res, id, payload) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...payload }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: payload.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// ---- isolated env (whitelist; mirrors tests/offline/hardened-env.mjs) -------------

const agent = path.join(root, 'agent');
mkdirSync(agent, { recursive: true });
mkdirSync(path.join(root, 'tmp'), { recursive: true });
const env = {
  SystemRoot: process.env.SystemRoot,
  WINDIR: process.env.WINDIR,
  ComSpec: process.env.ComSpec,
  PATH: process.env.PATH,
  PATHEXT: process.env.PATHEXT,
  HOME: home,
  USERPROFILE: home,
  HOMEDRIVE: '',
  HOMEPATH: '',
  APPDATA: home,
  LOCALAPPDATA: home,
  TEMP: path.join(root, 'tmp'),
  TMP: path.join(root, 'tmp'),
  XDG_CONFIG_HOME: path.join(home, '.config'),
  XDG_DATA_HOME: home,
  XDG_STATE_HOME: home,
  XDG_CACHE_HOME: home,
  PI_CODING_AGENT_DIR: agent,
  PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'),
  PI_FORGE_DATA_DIR: path.join(root, 'forge'),
  PI_OFFLINE: '1',
  OFFLINE_NETWORK_LOG: networkLog,
  OFFLINE_LOCAL_PORT: String(port),
  NODE_OPTIONS: `--require="${path.join(offlineDir, 'network-guard.cjs').replaceAll('\\', '/')}"`,
};
// Strip inherited credentials/providers so nothing real can be reached.
for (const key of Object.keys(process.env)) {
  if (!(key in env) && /(API_KEY|TOKEN|SECRET|OPENAI|ANTHROPIC|GEMINI|GOOGLE|AZURE|OPENROUTER|MISTRAL|GROQ|DEEPSEEK|OLLAMA|PROVIDER)/i.test(key)) env[key] = '';
}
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

// version pin check (host + local SDK must both be 1.10.0)
const localSdk = path.resolve(here, '../../../node_modules/@earendil-works/pi-coding-agent/package.json');
const localVersion = JSON.parse(readFileSync(localSdk, 'utf8')).version;
const versionProbe = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${pi.replaceAll('"', '""')} --version"`], { env, encoding: 'utf8', windowsHide: true, timeout: 20000, windowsVerbatimArguments: true });
const hostVersion = (versionProbe.stdout || '').trim() || `probe-status:${versionProbe.status} stderr:${String(versionProbe.stderr || '').slice(0, 120)}`;

// ---- spawn real Pi RPC -------------------------------------------------------------

const toolArg = scenarioName === 'internal' ? 'read,grep,find,ls'
  : scenarioName === 'external-link' ? 'read,grep,find,ls'
  : 'read,grep,find,ls';
const rpcArgs = [
  '--mode', 'rpc', '--session-id', `perm-probe-${scenarioName}`, '--offline', '--approve',
  '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes',
  '--no-context-files', '--tools', toolArg,
  '--provider', 'offline-script', '--model', 'script', '--extension', extension,
];
const quoted = [pi, ...rpcArgs].map(v => `"${String(v).replaceAll('"', '""')}"`).join(' ');
const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
  cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true,
});

const records = [];
const stderrChunks = [];
let buffer = '';
let closed = false;
let exitCode;
const exited = new Promise(resolve => child.on('exit', code => { closed = true; exitCode = code; resolve(code); }));
child.on('error', error => { stderrChunks.push(String(error)); closed = true; });
child.stderr.on('data', c => { stderrChunks.push(c.toString()); });
child.stdout.on('data', chunk => {
  buffer += chunk.toString();
  let index;
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let event;
    try { event = JSON.parse(line); } catch { stderrChunks.push(`INVALID_JSON_LINE:${line}`); continue; }
    event._at = new Date().toISOString();
    records.push(event);
  }
});
const send = value => { if (closed) throw new Error('stdin closed'); child.stdin.write(JSON.stringify(value) + '\n'); };
const pendingUi = new Map();
function respondUi(event, body) { pendingUi.delete(event.id); send({ type: 'extension_ui_response', id: event.id, ...body }); }

// UI request policy — applied exactly once per id, logged with verdicts.
const uiLog = [];
const seenUi = new Set();
function drainUi() {
  for (const event of records) {
    if (event.type !== 'extension_ui_request' || seenUi.has(event.id)) continue;
    seenUi.add(event.id);
    let verdict;
    if (uiPolicy === 'autoApproveExternal') {
      const text = `${event.title ?? ''}\n${event.message ?? ''}`;
      verdict = event.method === 'confirm' && /Allow external search\?/i.test(text) ? 'approved' : 'denied';
    } else if (uiPolicy === 'recordOnly') {
      verdict = 'unanswered';
    } else {
      verdict = 'denied';
    }
    uiLog.push({ at: event._at, method: event.method, title: event.title, message: event.message, options: event.options, verdict, source: 'extension_ui_request (Forge extension dialogs surface through the host RPC ui bridge)' });
    if (verdict === 'approved') respondUi(event, { confirmed: true });
    else if (verdict === 'denied') respondUi(event, event.method === 'confirm' ? { confirmed: false } : { cancelled: true });
  }
}

function waitFor(predicate, description, timeout = timeoutMs) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeout;
    const tick = () => {
      drainUi();
      const hit = records.find(predicate);
      if (hit) return resolve(hit);
      if (closed) return reject(new Error(`closed while waiting for ${description}\nrecent=${JSON.stringify(records.slice(-15))}\nstderr=${stderrChunks.join('')}`));
      if (Date.now() > deadline) return reject(new Error(`timeout waiting for ${description}\nrecent=${JSON.stringify(records.slice(-15))}\nstderr=${stderrChunks.join('')}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

// ---- run ------------------------------------------------------------------------

const summary = {
  driver: 'permission-probe.mjs',
  scenario: scenarioName,
  uiPolicy,
  versions: { host: hostVersion, localSdk: localVersion, expected: '1.10.0' },
  piCmd: pi,
  extension,
  extensionSource: extension === baselineDist ? 'baseline dist-e8194db (pinned)' : 'custom PI_FORGE_DIST',
  work, home,
  rpcArgs,
  startedAt: new Date().toISOString(),
  prompts: [],
  toolCalls: [],
  uiRequests: uiLog,
  providerRequests: [], // filled at the end from parentRequests
};
let runError;
try {
  const cmdStart = records.length;
  send({ id: 'probe-commands', type: 'get_commands' });
  await waitFor(e => e.type === 'response' && e.id === 'probe-commands', 'get_commands response');
  send({ id: 'probe-prompt', type: 'prompt', message: `PROBE ${scenarioName}: call the scripted tools exactly as planned, then stop.` });
  const settled = await waitFor(e => e.type === 'agent_settled', 'agent_settled', timeoutMs);
  summary.settledAt = settled._at;
} catch (error) {
  runError = String(error?.message || error);
} finally {
  drainUi();
  if (!closed) { try { child.stdin.end(); } catch { /* ignore */ } await Promise.race([exited, new Promise(r => setTimeout(r, 5000))]); }
  if (!closed) { try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { /* ignore */ } await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]); }
  server.close();
}

// ---- derive per-tool facts --------------------------------------------------------

for (const event of records) {
  if (event.type === 'tool_execution_start') {
    summary.toolCalls.push({ phase: 'start', at: event._at, toolName: event.toolName, toolCallId: event.toolCallId, input: event.input });
  } else if (event.type === 'tool_execution_end') {
    const start = [...summary.toolCalls].reverse().find(c => c.phase === 'start' && c.toolCallId === event.toolCallId);
    summary.toolCalls.push({
      phase: 'end', at: event._at, toolName: event.toolName, toolCallId: event.toolCallId,
      isError: event.isError, durationMs: event.durationMs,
      input: start?.input,
      resultPreview: JSON.stringify(event.result ?? event.output ?? '').slice(0, 600),
    });
  }
}
summary.providerRequests = parentRequests.map(r => ({
  id: r.id, step: r.step, tools: r.tools,
  grepDeclared: r.tools.includes('grep'), findDeclared: r.tools.includes('find'),
  readDeclared: r.tools.includes('read'), lsDeclared: r.tools.includes('ls'),
  toolResultTexts: r.toolResultTexts.map(t => String(t).slice(0, 2000)),
  toolResultCount: r.toolResultTexts.length,
}));
// "actual reads" from the model's perspective: distinct toolResult payloads per tool
const toolEnds = summary.toolCalls.filter(c => c.phase === 'end');
summary.reads = toolEnds.map(c => ({ toolName: c.toolName, toolCallId: c.toolCallId, isError: c.isError, durationMs: c.durationMs, resultPreview: c.resultPreview }));
summary.counts = {
  toolCallsStarted: summary.toolCalls.filter(c => c.phase === 'start').length,
  toolCallsEnded: toolEnds.length,
  toolErrors: toolEnds.filter(c => c.isError).length,
  uiRequestsTotal: uiLog.length,
  uiApproved: uiLog.filter(u => u.verdict === 'approved').length,
  uiDenied: uiLog.filter(u => u.verdict === 'denied').length,
  uiUnanswered: uiLog.filter(u => u.verdict === 'unanswered').length,
  providerRequests: parentRequests.length,
};
summary.runError = runError;
summary.networkEvents = existsSync(networkLog) ? readFileSync(networkLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];

// ---- evidence ---------------------------------------------------------------------

const eventsFile = path.join(outDir, 'events.jsonl');
writeFileSync(eventsFile, records.map(r => JSON.stringify(r)).join('\n'), 'utf8');
writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
writeFileSync(path.join(outDir, 'provider-requests.json'), JSON.stringify(parentRequests, null, 2), 'utf8');
writeFileSync(path.join(outDir, 'stderr.txt'), stderrChunks.join(''), 'utf8');
if (!keepRun) rmSync(root, { recursive: true, force: true });

console.log(JSON.stringify({
  scenario: scenarioName,
  uiPolicy,
  versions: summary.versions,
  counts: summary.counts,
  toolCalls: toolEnds.map(c => ({ tool: c.toolName, isError: c.isError, ms: c.durationMs, preview: (c.resultPreview || '').slice(0, 220) })),
  ui: uiLog.map(u => ({ method: u.method, title: u.title, message: u.message, verdict: u.verdict })),
  runError,
  evidence: { outDir, eventsFile },
}, null, 2));
