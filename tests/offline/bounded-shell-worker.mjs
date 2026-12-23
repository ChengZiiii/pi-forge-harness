import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc, until } from './rpc-harness.mjs';
import {
  SHELL_PROGRESS_WIDGET_KEY,
  writeWorkFixture, writeRoleFixtures, readTicks,
} from './bounded-shell-lib.mjs';

// Real Pi 1.10.0 RPC acceptance driver for the WORKER leg of
// bound-shell-and-accelerate-search (tasks 2.3, 4.1, 6.6; part of 6.5).
//
// Contract encoded here (specs/pi-execution ADDED requirements):
//  - allowed worker (bash role) runs AI bash under the same independent timer
//    as the main session; extensions stay OFF for workers (2.3).
//  - denial surfaces: disallowed_tools role, read-only reader role, read-only
//    exploration role — none may gain bash/grep/find beyond the role contract;
//    Plan Mode still blocks bash.
//  - worker silence: worker total-duration budget expires even with zero
//    events (observe mode until implementation lands).
//  - worker termination: parent abort must stop the worker and its leaf
//    writer (stop-write observed independently via evidence log).
//  - normal build: scripted build helper completes and surfaces output.
//  - tool declarations captured for every child request (4.1).
//  - background authorization (6.6): Agent tool run_in_background must not
//    auto-start without a per-instance user confirm; refusal => zero starts
//    counted in evidence files; atomic single-start verified via START count.
//
// OBSERVE markers record measured facts about not-yet-implemented bounded
// behavior instead of failing, so this driver doubles as the acceptance
// harness once tasks 2.3/6.6 land (flip OBSERVE to enforce).

const pi = defaultPi;
// PI_FORGE_DIST override, same contract as bounded-shell-rpc.mjs.
const extension = path.resolve(offlineDir, process.env.PI_FORGE_DIST || '../../dist/index.js');
const root = mkdtempSync(path.join(offlineDir, '.bounded-shell-worker-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
writeWorkFixture(work);
const evidenceDir = path.join(root, 'evidence');
mkdirSync(evidenceDir, { recursive: true });

const OBSERVE = [];
function observe(key, detail) {
  OBSERVE.push({ key, detail });
  console.error(`[observe] ${key}: ${detail}`);
}

const childRequests = [];
const parentRequests = [];
const confirmsSeen = [];
let failure;
let requestCounter = 0;
const pendingChildren = new Map(); // marker -> res, to hold/release child streams

// Install a per-scenario package.json whose build script runs the bg helper
// with the evidence log path. Restores the plain build script afterwards so a
// later foreground `npm run build` still produces build-ok.txt.
function installBgBuildScript(logName) {
  const pkgPath = path.join(work, 'package.json');
  const original = readFileSync(pkgPath, 'utf8');
  const pkg = JSON.parse(original);
  pkg.scripts.build = `node helpers/build.mjs bg ${JSON.stringify(path.join(evidenceDir, logName).replaceAll('\\', '\\\\')).slice(1, -1)} 3`;
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), 'utf8');
  pendingBgRestore.push(() => writeFileSync(pkgPath, original, 'utf8'));
}
const pendingBgRestore = [];

// Diagnostic: poll the isolated network log so any non-loopback row can be
// attributed to the scenario phase that produced it (guard rows carry only
// their kind, not a timestamp or host).
let netPhase = 'startup';
let netBadBeforeStop = null;
const netBadTrace = [];
function netBadRows() {
  try {
    return readFileSync(path.join(root, 'network.jsonl'), 'utf8').split('\n').filter(l => l && !l.includes('allowed-loopback'));
  } catch { return []; }
}
let netBadSeen = 0;
const netWatcher = setInterval(() => {
  const rows = netBadRows();
  if (rows.length > netBadSeen) {
    netBadTrace.push({ phase: netPhase, at: Date.now(), rows: rows.slice(netBadSeen) });
    netBadSeen = rows.length;
  }
}, 25);
netWatcher.unref?.();

function sse(res, id, payload) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...payload }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: payload.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function toolCall(name, args, id) {
  return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}
function toolCalls(calls) {
  return { tool_calls: calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } })) };
}
function textReply(text) { return { content: text }; }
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

const SILENT_WINDOW_MS = 120000; // expected product bound for a silent ordinary command (seconds-based default)
// Leaf self-stop must exceed the expected product bound so a self-stop can
// never be mistaken for the product's own timer (LEAF_WRITER caps at 300s).
const SILENT_LEAF_MS = 300000;
// Leaf writer lives under helpers/; child bash cwd is the work dir, not helpers/.
const leafLine = (name, token, windowMs = SILENT_LEAF_MS) => `node helpers/leaf-writer.mjs ${JSON.stringify(path.join(evidenceDir, name).replaceAll('\\', '\\\\'))} ${token} ${windowMs}`;
const SILENT_WORKER = leafLine('worker-silence.log', 'worker-silence');
const TERMINATE_WORKER = leafLine('worker-abort.log', 'worker-abort');

// worker scenario prompts are marked so the provider can drive each child;
// parent dispatches Agent tool calls with distinct markers per scenario.
const SCENARIOS = ['WORKER_BASH_RUN', 'WORKER_SILENT', 'WORKER_TERMINATE', 'WORKER_BUILD', 'WORKER_DENY_LIST', 'WORKER_READER', 'WORKER_EXPLORE', 'WORKER_PLAN_MODE', 'WORKER_BG_AUTH'];

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(tool => ({ name: tool.function?.name, description: tool.function?.description ?? '' })).filter(t => t.name);
    const messages = request.messages || [];
    const user = lastUserText(messages);
    const toolResults = activeToolResults(messages);
    const toolTexts = toolResults.map(messageText);
    const id = `req-${++requestCounter}`;
    const scenarioMatch = SCENARIOS.find(s => user.includes(s));

    // Child (worker) session: drive its scripted bash behavior.
    if (!scenarioMatch) {
      const marker = user.includes('worker-bash-target') ? 'bash-run'
        : user.includes('worker-silence-target') ? 'silence'
          : user.includes('worker-terminate-target') ? 'terminate'
            : user.includes('worker-build-bg2-target') ? 'build-bg2'
              : user.includes('worker-build-bg-target') ? 'build-bg'
                : user.includes('worker-build-target') ? 'build'
                  : user.includes('worker-plan-target') ? 'plan'
                    : 'plain';
      childRequests.push({ id, marker, tools: tools.map(t => t.name), descriptions: Object.fromEntries(tools.map(t => [t.name, t.description])), toolTexts, userPreview: user.slice(0, 120) });
      const n = toolResults.length;
      let reply;
      if (marker === 'bash-run') {
        reply = n === 0 ? toolCall('bash', { command: 'node helpers/hello.mjs' }, `${id}-b0`) : textReply('worker bash run complete');
      } else if (marker === 'silence') {
        reply = n === 0 ? toolCall('bash', { command: SILENT_WORKER }, `${id}-b0`) : textReply('worker silence scenario complete');
      } else if (marker === 'terminate') {
        reply = n === 0 ? toolCall('bash', { command: TERMINATE_WORKER }, `${id}-b0`) : textReply('worker terminate scenario complete');
      } else if (marker === 'build') {
        reply = n === 0
          ? toolCall('bash', { command: 'npm run build' }, `${id}-b0`)
          : textReply('worker build scenario complete');
      } else if (marker === 'build-bg' || marker === 'build-bg2') {
        // Strict allowlist rejects raw helper invocations; the model-facing
        // command must be `npm run build`. Each scenario installs its own
        // package.json whose scripts.build carries the bg + evidence args, so
        // both the allow and deny paths exercise the same command shape.
        installBgBuildScript(marker === 'build-bg' ? 'build-bg.log' : 'build-bg2.log');
        reply = n === 0 ? toolCall('bash', { command: 'npm run build', run_in_background: true }, `${id}-b0`) : textReply('worker bg build scenario complete');
      } else if (marker === 'plan') {
        reply = n === 0 ? toolCall('bash', { command: 'node helpers/hello.mjs' }, `${id}-b0`) : textReply('worker plan scenario complete');
      } else {
        reply = textReply('worker plain scenario complete');
      }
      sse(res, id, reply);
      return;
    }

    // Parent scenarios.
    parentRequests.push({ id, scenario: scenarioMatch, tools: tools.map(t => t.name), descriptions: Object.fromEntries(tools.map(t => [t.name, t.description])) });
    const n = toolResults.length;
    let reply;
    if (scenarioMatch === 'WORKER_BASH_RUN') {
      reply = n === 0 ? toolCall('Agent', { prompt: 'worker-bash-target run the fixture', description: 'bash worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`) : textReply('parent done');
    } else if (scenarioMatch === 'WORKER_SILENT') {
      reply = n === 0 ? toolCall('Agent', { prompt: 'worker-silence-target hold a silent bash call', description: 'silent worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`) : textReply('parent done');
    } else if (scenarioMatch === 'WORKER_TERMINATE') {
      reply = n === 0 ? toolCall('Agent', { prompt: 'worker-terminate-target run a long bash call', description: 'terminate worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`) : textReply('parent done');
    } else if (scenarioMatch === 'WORKER_BUILD') {
      reply = n === 0 ? toolCall('Agent', { prompt: 'worker-build-target run `npm run build` in the fixture', description: 'build worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`) : textReply('parent done');
    } else if (scenarioMatch === 'WORKER_DENY_LIST') {
      reply = n === 0 ? toolCall('Agent', { prompt: 'worker-plain-target report your tools', description: 'deny worker', subagent_type: 'shell-denied', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`) : textReply('parent done');
    } else if (scenarioMatch === 'WORKER_READER') {
      reply = n === 0 ? toolCall('Agent', { prompt: 'worker-plain-target report your tools', description: 'reader worker', subagent_type: 'shell-reader', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`) : textReply('parent done');
    } else if (scenarioMatch === 'WORKER_EXPLORE') {
      reply = n === 0 ? toolCall('Agent', { prompt: 'worker-plain-target report your tools', description: 'explore worker', subagent_type: 'shell-explore', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`) : textReply('parent done');
    } else if (scenarioMatch === 'WORKER_PLAN_MODE') {
      // Enter plan mode from the main session, then try to dispatch a worker
      // that runs bash; plan policy must block bash regardless of worker role.
      reply = n === 0 ? toolCall('Agent', { prompt: 'worker-plan-target try bash under plan mode', description: 'plan worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-agent`) : textReply('parent done');
    } else if (scenarioMatch === 'WORKER_BG_AUTH') {
      // Background build: requires per-instance confirm. The RPC onEvent
      // handler answers confirms per scenario (allow first, deny second).
      const bgMarker = confirmPolicy === 'allow' ? 'worker-build-bg-target' : 'worker-build-bg2-target';
      reply = n === 0
        ? toolCalls([
          { id: `${id}-agent`, name: 'Agent', args: { prompt: `${bgMarker} request \`npm run build\` as a background task`, description: 'bg build worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: true } },
        ])
        : textReply('parent done');
    } else {
      reply = textReply('parent idle');
    }
    sse(res, id, reply);
  } catch (error) {
    failure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// npm's update notifier opens a socket on `npm run` even offline; the fixture
// invokes npm for builds, so keep npm itself offline (the previous run proved
// {"kind":"socket"} rows came from npm 11 running the build script).
const fsState = createIsolatedEnv(root, {
  port,
  extra: {
    OPENCODE_CUA_DRIVER_CMD: path.join(root, 'missing-driver.exe'),
    NO_UPDATE_NOTIFIER: '1',
    NPM_CONFIG_UPDATE_NOTIFIER: 'false',
    NPM_CONFIG_OFFLINE: 'true',
  },
});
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
writeRoleFixtures(agent);
const versions = checkVersions(pi, env, path.join(root, 'coverage'));

const shellFrames = records => records.filter(e => e.type === 'extension_ui_request' && e.method === 'setWidget' && e.widgetKey === SHELL_PROGRESS_WIDGET_KEY);
const workerFrames = records => records.filter(e => e.type === 'extension_ui_request' && e.method === 'setWidget' && e.widgetKey === 'pi-forge-workers');

function validateWorkerFrame(event) {
  assert.equal(event.type, 'extension_ui_request');
  assert.equal(event.method, 'setWidget');
  assert.equal(event.widgetKey, 'pi-forge-workers');
  assert.equal(event.widgetPlacement, 'aboveEditor');
  const hasLines = Object.prototype.hasOwnProperty.call(event, 'widgetLines') && event.widgetLines !== undefined;
  if (!hasLines) {
    assert(!Object.prototype.hasOwnProperty.call(event, 'widgetLines'), 'clear frame must not carry widgetLines property');
    return { clear: true };
  }
  assert(Array.isArray(event.widgetLines) && event.widgetLines.length <= 5);
  for (const line of event.widgetLines) assert(!/[\u001b\u0000-\u001f\u007f-\u009f]/.test(line));
  return { clear: false, lines: event.widgetLines };
}

async function prompt(p, id, message, { timeout = 180000 } = {}) {
  const start = p.records.length;
  p.send({ id, type: 'prompt', message });
  const response = await p.waitRecordFrom(start, e => e.type === 'response' && e.id === id, `response ${id}`, { timeout });
  assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  await p.waitRecordFrom(start, e => e.type === 'agent_settled', `settled ${id}`, { timeout });
  return { start, events: p.records.slice(start), response };
}

async function waitFor(cond, label, { timeout = 30000, interval = 100 } = {}) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = cond();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}

// Slash command prompt: extension commands respond immediately with
// disposition "handled" and do NOT emit agent_settled.
async function command(p, id, message, { timeout = 30000 } = {}) {
  const start = p.records.length;
  p.send({ id, type: 'prompt', message });
  const response = await p.waitRecordFrom(start, e => e.type === 'response' && e.id === id, `response ${id}`, { timeout });
  assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  return { start, events: p.records.slice(start), response };
}

function toolResultTexts(events) {
  return events.filter(e => e.type === 'message_end' && e.message?.role === 'toolResult')
    .map(e => messageText(e.message))
    .filter(Boolean);
}

const summary = { scenarios: {}, declarations: {}, background: {} };
let proc;
let confirmPolicy = 'allow'; // toggled around WORKER_BG_AUTH
try {
  proc = spawnPiRpc({
    pi,
    args: [
      '--mode', 'rpc', '--session-id', 'bounded-shell-worker', '--offline', '--approve',
      '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
      // Parent needs Agent + todo; workers get their own role-filtered surface
      // (shell-worker: read+bash; reader/explore/denied per role fixtures).
      '--tools', 'read,bash,grep,find,Agent,todo',
      '--provider', 'offline-script', '--model', 'script', '--extension', extension,
    ],
    cwd: work,
    env,
    label: 'bounded-shell-worker',
    onEvent(event) {
      if (event.type !== 'extension_ui_request') return;
      if (event.method === 'confirm') {
        // The Agent dispatch has a separate permission gate. Approve only
        // this fixture's dispatch so denial is exercised on the actual Bash call.
        const dispatch = confirmPolicy === 'deny' && event.message?.includes('worker-build-bg2-target');
        const policy = dispatch ? 'allow' : confirmPolicy;
        confirmsSeen.push({ id: event.id, title: event.title, message: event.message, policy });
        try { proc.respond(event, { confirmed: policy === 'allow' }); } catch { /* best effort */ }
      } else if (['input', 'editor'].includes(event.method)) {
        try { proc.respond(event, { cancelled: true }); } catch { /* best effort */ }
      }
    },
  });

  netPhase = 'bash-run';
  // ---- 2.3 bash-allowed worker: real bash runs, tool surface verified. ----
  await prompt(proc, 'bash-run', 'WORKER_BASH_RUN dispatch the bash worker');
  const bashChild = childRequests.filter(r => r.marker === 'bash-run');
  assert(bashChild.length >= 1, 'bash worker child never ran');
  assert(bashChild[0].tools.includes('bash'), `allowed worker missing bash: ${JSON.stringify(bashChild[0].tools)}`);
  assert(bashChild[0].tools.includes('read'), `allowed worker missing read: ${JSON.stringify(bashChild[0].tools)}`);
  assert(!bashChild[0].tools.includes('Agent'), `worker must not inherit Agent: ${JSON.stringify(bashChild[0].tools)}`);
  // 4.1: bash must carry a real description in the worker surface — missing
  // text is a hard failure, and the bounded-budget guidance must be present.
  for (const r of bashChild) {
    const d = r.descriptions.bash;
    assert(typeof d === 'string' && d.length > 20, `bash description missing in worker surface (${r.marker}): ${JSON.stringify(d ?? null)}`);
    assert(/execute .* command/i.test(d), `bash description must describe execution: ${d.slice(0, 160)}`);
    assert(/budget|timeout|finite/i.test(d), `bash description must carry bounded-budget guidance: ${d.slice(0, 160)}`);
  }
  // grep/find descriptions in the worker surface: content semantics + narrow-scope examples.
  for (const name of ['grep', 'find']) {
    for (const r of childRequests.filter(req => req.tools.includes(name))) {
      const d = r.descriptions[name];
      assert(typeof d === 'string' && d.length > 20, `${name} description missing in worker request ${r.marker}: ${JSON.stringify(d ?? null)}`);
      if (name === 'grep') {
        assert(/search file contents/i.test(d), `grep description must describe content search: ${d.slice(0, 160)}`);
        assert(/(?:path\s*=|narrow)/i.test(d), `grep description must give a narrow-scope example: ${d.slice(0, 160)}`);
      } else {
        assert(/file\s?names?|files by glob/i.test(d), `find description must describe filename search: ${d.slice(0, 160)}`);
        assert(/(?:path\s*=|pattern\s*=|narrow)/i.test(d), `find description must give a narrow-scope example: ${d.slice(0, 160)}`);
      }
    }
  }
  const bashRunToolTexts = bashChild.flatMap(r => r.toolTexts ?? []);
  assert(bashRunToolTexts.some(t => t.includes('hello-from-fixture')), `allowed worker bash did not run the helper: ${JSON.stringify(bashRunToolTexts.map(t => t.slice(0, 200)))}`);
  summary.declarations.workerBash = bashChild[0].tools;
  // Full text kept for review (4.1 evidence, not just lengths). Completed
  // after the explore worker is captured below so bash + grep + find are all
  // present from the worker surfaces that actually expose them.
  const collectWorkerDescriptions = () => Object.fromEntries(
    ['bash', 'grep', 'find'].map(n => {
      const hit = childRequests.find(r => r.tools.includes(n));
      return [n, hit ? (hit.descriptions[n] ?? null) : null];
    }),
  );
  summary.declarations.workerDescriptions = collectWorkerDescriptions();

  netPhase = 'deny-surfaces';
  // ---- 2.3 denial surfaces: deny list / reader / explore must not gain tools. ----
  await prompt(proc, 'deny-list', 'WORKER_DENY_LIST dispatch the denied worker');
  await prompt(proc, 'reader', 'WORKER_READER dispatch the reader worker');
  await prompt(proc, 'explore', 'WORKER_EXPLORE dispatch the explore worker');
  // The three denial scenarios all dispatch `plain` children; each child's
  // captured tool list identifies the role surface that actually shipped.
  const plainChildren = childRequests.filter(r => r.marker === 'plain');
  assert(plainChildren.length >= 3, `denial children missing: ${JSON.stringify(plainChildren.map(r => r.tools))}`);
  const readerChild = plainChildren.find(r => r.tools.length && !r.tools.includes('grep') && !r.tools.includes('find'));
  const exploreChild = plainChildren.find(r => r.tools.includes('grep') || r.tools.includes('find'));
  const bashPlainChild = plainChildren.find(r => r.tools.includes('bash'));
  // A child with bash in its declared surface that is NOT the allowed
  // shell-worker role would be a cross-role leak. Allowed bash workers are
  // bash-run children; any 'plain' child declaring bash must be identified.
  assert(!bashPlainChild, `plain/denial worker declared bash: ${JSON.stringify(bashPlainChild?.tools)}`);
  if (readerChild) {
    assert(!readerChild.tools.includes('bash'), `reader gained bash: ${JSON.stringify(readerChild.tools)}`);
    assert(!readerChild.tools.includes('edit') && !readerChild.tools.includes('write'), `reader gained write tools: ${JSON.stringify(readerChild.tools)}`);
    assert(readerChild.tools.includes('read'), `reader missing read: ${JSON.stringify(readerChild.tools)}`);
  }
  if (exploreChild) {
    assert(!exploreChild.tools.includes('bash'), `explore gained bash: ${JSON.stringify(exploreChild.tools)}`);
    assert(!exploreChild.tools.includes('edit') && !exploreChild.tools.includes('write'), `explore gained write tools: ${JSON.stringify(exploreChild.tools)}`);
    assert(exploreChild.tools.includes('read'), `explore missing read: ${JSON.stringify(exploreChild.tools)}`);
  }
  summary.declarations.plainChildren = plainChildren.map(r => ({ user: r.userPreview, tools: r.tools }));
  summary.declarations.reader = readerChild?.tools ?? null;
  summary.declarations.explore = exploreChild?.tools ?? null;
  summary.declarations.workerDescriptions = collectWorkerDescriptions();
  if (!readerChild || !exploreChild) observe('role-surface-split', `plain children tools: ${JSON.stringify(plainChildren.map(r => r.tools))}`);

  netPhase = 'plan-mode';
  // ---- 2.3 Plan Mode: bash blocked for worker dispatch under plan. ----
  {
    const t0 = Date.now();
    // Enter Plan Mode for real through the /plan extension command (onEvent
    // auto-answers the trusted confirm). Without this the scenario would
    // silently test normal mode and give a false pass.
    const enter = await command(proc, 'plan-enter', '/plan new worker-plan-object', { timeout: 30000 });
    const enterNotices = proc.records.slice(enter.start).filter(e => e.type === 'extension_ui_request' && e.method === 'notify').map(e => String(e.message ?? ''));
    const enterConfirm = confirmsSeen.find(c => /Enter Plan Mode/i.test(`${c.title ?? ''} ${c.message ?? ''}`));
    assert(enterConfirm, `plan-mode entry confirm dialog not seen: ${JSON.stringify(confirmsSeen.map(c => c.title))}`);
    const planModeOn = enterNotices.some(m => /"mode"\s*:\s*"plan"/.test(m)) || proc.records.slice(enter.start).some(e => e.type === 'agent_settled');
    assert(planModeOn, `plan mode did not activate after /plan new: ${JSON.stringify(enterNotices.map(n => n.slice(0, 200)))}`);
    const { events } = await prompt(proc, 'plan-mode', 'WORKER_PLAN_MODE dispatch a worker while in plan mode', { timeout: 60000 });
    const results = toolResultTexts(events);
    // Spawn policy rejects the shell-worker under plan mode with a plan-mode reason.
    const blocked = results.some(text => /plan mode/i.test(text));
    const ran = childRequests.some(r => r.marker === 'plan');
    assert(blocked, `plan-mode worker dispatch was not blocked: ${JSON.stringify(results.map(r => r.slice(0, 200)))}`);
    assert(!ran, `plan-mode worker child ran (childRequests=${JSON.stringify(childRequests.filter(r => r.marker === 'plan').map(r => r.tools))})`);
    // Leave plan mode again so subsequent scenarios run in normal mode.
    await command(proc, 'plan-exit', '/plan exit', { timeout: 30000 });
    summary.scenarios.planMode = { blocked, ran, ms: Date.now() - t0 };
  }

  netPhase = 'worker-silent';
  // ---- 2.3 worker silence: independent total-duration timer (observe). ----
  {
    const silenceLog = path.join(evidenceDir, 'worker-silence.log');
    const t0 = Date.now();
    const { events } = await prompt(proc, 'worker-silent', 'WORKER_SILENT dispatch the silent worker', { timeout: SILENT_WINDOW_MS + 60000 });
    const dur = Date.now() - t0;
    const ticks = readTicks(silenceLog).filter(r => r.kind === 'TICK');
    const hardstop = readTicks(silenceLog).some(r => r.kind === 'HARDSTOP');
    const silence = childRequests.filter(r => r.marker === 'silence');
    const receipt = silence.flatMap(r => r.toolTexts).find(t => t.startsWith(`bg-${silence[0].id}-b0-`));
    // At the default deadline the foreground wait ends with a task ID,
    // not a terminal timeout. The silent leaf has a distinct 300s hard stop.
    const bounded = !hardstop && ticks.length > 0 && dur >= SILENT_WINDOW_MS && dur <= SILENT_WINDOW_MS + 15000 && !!receipt;
    assert(bounded, `worker deadline: ${dur}ms ticks=${ticks.length} hardstop=${hardstop} receipt=${receipt}`);
    assert(events.length > 0, 'worker silence produced events');
    summary.scenarios.workerSilence = { ms: dur, ticks: ticks.length, hardstop, receipt, bounded };
  }

  netPhase = 'worker-terminate';
  // ---- 2.3 worker termination: parent abort stops worker + leaf writer. ----
  {
    const abortLog = path.join(evidenceDir, 'worker-abort.log');
    const start = proc.records.length;
    proc.send({ id: 'worker-terminate', type: 'prompt', message: 'WORKER_TERMINATE dispatch the terminate worker' });
    // Wait for actual leaf progress (TICKs), not merely a toolResult envelope,
    // so the abort lands while the worker's bash tree is truly running.
    await until(() => readTicks(abortLog).filter(r => r.kind === 'TICK').length >= 3, 'worker leaf started writing ticks', { timeout: 45000 });
    const ticksBefore = readTicks(abortLog).filter(r => r.kind === 'TICK').length;
    const abortAt = Date.now();
    proc.send({ id: 'worker-abort-cmd', type: 'abort' });
    const abortResp = await proc.waitRecordFrom(proc.records.length - 1, e => e.type === 'response' && e.id === 'worker-abort-cmd', 'abort response');
    assert.equal(abortResp.success, true);
    await proc.waitRecordFrom(start, e => e.type === 'agent_settled', 'settled after worker abort', { timeout: 20000 });
    const waitMs = Date.now() - abortAt;
    // Stop-write check: sample twice with a gap; ticks must be stable.
    await new Promise(r => setTimeout(r, 2000));
    const ticksAt2s = readTicks(abortLog).filter(r => r.kind === 'TICK').length;
    await new Promise(r => setTimeout(r, 1500));
    const ticksAfter = readTicks(abortLog).filter(r => r.kind === 'TICK').length;
    const stopWriteConfirmed = ticksAfter === ticksAt2s;
    const stopLatencyMs = (readTicks(abortLog).at(-1)?.ts ?? 0) - abortAt;
    if (!stopWriteConfirmed) observe('worker-abort-keeps-writing', `worker leaf ticks ${ticksBefore} -> ${ticksAt2s} -> ${ticksAfter} — worker tree stop unconfirmed (pre-implementation)`);
    assert(waitMs < 2000, `worker abort foreground wait ${waitMs}ms`);
    summary.scenarios.workerTerminate = { waitMs, ticksBefore, ticksAt2s, ticksAfter, stopWriteConfirmed, lastTickAfterAbortMs: stopLatencyMs };
  }

  netPhase = 'worker-build';
  // ---- 6.5 normal build: worker `npm run build` completes and reports output. ----
  await prompt(proc, 'worker-build', 'WORKER_BUILD dispatch the build worker');
  const buildChild = childRequests.filter(r => r.marker === 'build');
  assert(buildChild.length >= 1, 'build worker child never ran');
  const buildOk = existsSync(path.join(work, 'build-ok.txt'));
  assert(buildOk, 'fixture npm run build did not produce build-ok.txt');
  summary.scenarios.workerBuild = { buildOk: true, children: buildChild.length };

  netPhase = 'bg-allow';
  // ---- 6.6 background authorization: allow => exactly 1 real start bound to
  // its own request; deny => 0 starts. Independent per-request windows count
  // START rows in separate evidence files written fresh per run. The Agent
  // child dispatches with run_in_background:true, so the parent settles before
  // the child reaches its bash call — wait for the real confirm dialog (bound
  // to the child's call id) and the child's evidence rows, not just settle. ----
  {
    const allowLog = path.join(evidenceDir, 'build-bg.log');
    const denyLog = path.join(evidenceDir, 'build-bg2.log');
    try { rmSync(allowLog, { force: true }); } catch { /* fresh window */ }
    try { rmSync(denyLog, { force: true }); } catch { /* fresh window */ }

    // allow case: one real background confirm approved.
    confirmPolicy = 'allow';
    const confirmsBeforeAllow = confirmsSeen.length;
    const bgAllowPrompt = await prompt(proc, 'bg-allow', 'WORKER_BG_AUTH request a background build (allowed)', { timeout: 120000 });
    // The child runs async: wait for its confirm dialog, then its START row.
    const allowChild = await waitFor(() => {
      const hit = childRequests.find(r => r.marker === 'build-bg');
      return hit && hit.tools.includes('bash') ? hit : null;
    }, 'allow background worker child request', { timeout: 60000 });
    const allowConfirm = await waitFor(() => {
      const hit = confirmsSeen.slice(confirmsBeforeAllow).find(c => c.policy === 'allow' && c.message?.split('\n').includes(`Call: ${allowChild.id}-b0`));
      return hit || null;
    }, 'confirm dialog for allowed background build', { timeout: 60000 });
    const allowStarts = await waitFor(() => {
      const rows = readTicks(allowLog).filter(r => r.kind === 'START');
      return rows.length > 0 ? rows : null;
    }, 'START row for allowed background build', { timeout: 60000 });
    // Approval binds to the child's exact call id; the dialog must disclose it
    // along with command/cwd/initiator/budget.
    const expectCall = `${allowChild.id}-b0`;
    assert(typeof allowConfirm.message === 'string' && allowConfirm.message.includes(expectCall), `allow confirm dialog not bound to ${expectCall}: ${JSON.stringify(allowConfirm.message)}`);
    assert(/npm run build/.test(allowConfirm.message), `allow confirm missing command: ${JSON.stringify(allowConfirm.message)}`);
    assert(/Directory:/.test(allowConfirm.message) && /Initiator:/.test(allowConfirm.message) && /Budget:/.test(allowConfirm.message), `allow confirm missing disclosure fields: ${JSON.stringify(allowConfirm.message)}`);
    assert.equal(allowStarts.length, 1, `allowed background build must start exactly once: ${JSON.stringify(allowStarts)}`);
    assert.equal(new Set(allowStarts.map(r => r.pid)).size, 1, 'allow start must be one real process');
    // Wait for the bg helper to finish (3s) so the shared slot is released
    // before the deny case.
    await waitFor(() => readTicks(allowLog).some(r => r.kind === 'DONE'), 'DONE row for allowed background build', { timeout: 30000 });
    summary.background.allow = {
      confirmId: allowConfirm.id,
      callId: expectCall,
      confirmMessage: allowConfirm.message,
      messageMatchesCall: true,
      startRows: allowStarts.length,
      uniquePids: new Set(allowStarts.map(r => r.pid)).size,
      promptId: 'bg-allow',
      settled: bgAllowPrompt.events.some(e => e.type === 'agent_settled'),
    };

    netPhase = 'bg-deny';
    // deny case: identical request, confirm refused -> zero starts, no
    // fallback to foreground (deny window START count must stay 0).
    confirmPolicy = 'deny';
    const confirmsBeforeDeny = confirmsSeen.length;
    const bgDenyPrompt = await prompt(proc, 'bg-deny', 'WORKER_BG_AUTH request a background build (denied)', { timeout: 120000 });
    const denyChild = await waitFor(() => {
      const hit = childRequests.find(r => r.marker === 'build-bg2');
      return hit ? hit : null;
    }, 'deny background worker child request', { timeout: 60000 });
    const denyConfirm = await waitFor(() => {
      const hit = confirmsSeen.slice(confirmsBeforeDeny).find(c => c.policy === 'deny' && c.message?.split('\n').includes(`Call: ${denyChild.id}-b0`));
      return hit || null;
    }, 'confirm dialog for denied background build', { timeout: 60000 });
    const expectDenyCall = `${denyChild.id}-b0`;
    assert(typeof denyConfirm.message === 'string' && denyConfirm.message.includes(expectDenyCall), `deny confirm dialog not bound to ${expectDenyCall}: ${JSON.stringify(denyConfirm.message)}`);
    // Let the denied child process its tool result and finish its turns.
    await waitFor(() => childRequests.filter(r => r.marker === 'build-bg2').length >= 2, 'denied child follow-up turn after refusal', { timeout: 60000 });
    const denyStarts = readTicks(denyLog).filter(r => r.kind === 'START');
    assert.equal(denyStarts.length, 0, `denied background build must never start: ${JSON.stringify(denyStarts)}`);
    summary.background.deny = {
      confirmId: denyConfirm.id,
      callId: expectDenyCall,
      confirmMessage: denyConfirm.message,
      messageMatchesCall: true,
      startRows: denyStarts.length,
      promptId: 'bg-deny',
      settled: bgDenyPrompt.events.some(e => e.type === 'agent_settled'),
    };
    summary.background.confirmTotal = confirmsSeen.length;
    confirmPolicy = 'allow';
    // Restore the plain build script: evidence windows are closed, and any
    // later `npm run build` must be the normal 2.2s fixture again.
    while (pendingBgRestore.length) pendingBgRestore.pop()();
  }

  netPhase = 'widget-check';
  // ---- 6.2 workers widget still works (dispatch ran in these scenarios). ----
  for (const frame of workerFrames(proc.records)) validateWorkerFrame(frame);
  const workerFrameTotal = workerFrames(proc.records).length;
  const shellFrameTotal = shellFrames(proc.records).length;
  // observe() records are final failures at the end of the run; only add an
  // entry when a checked contract is actually violated.
  if (workerFrameTotal === 0 && childRequests.length > 0) {
    // Not a shell-progress gap: worker frames only appear for held streams.
    // Workers completed synchronously here, so absence is expected, not a gap.
  }
  summary.widget = { workerFrames: workerFrameTotal, shellFrames: shellFrameTotal };
  // Workers widget must never be displaced by shell progress: both keys may
  // coexist, and workers frames stay valid (already asserted above).

  // ---- exit hygiene. ----
  assert.equal(proc.extensionErrors().length, 0, JSON.stringify(proc.extensionErrors()));
  netPhase = 'proc-stop';
  netBadBeforeStop = netBadRows();
  const exitCode = await proc.stop();
  assert.equal(exitCode, 0, `main exit ${exitCode}: ${proc.stderr()}`);

  const outbound = assertLoopbackOnly(path.join(root, 'network.jsonl'), port);
  assertZeroRealTokens(proc.records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message));
  assert(outbound.length > 0, 'loopback provider traffic must be recorded');

  // Release any held children (silence scenarios may still be open).
  for (const [, res] of pendingChildren) { try { res.destroy(); } catch { /* best effort */ } }
  pendingChildren.clear();

  // No blind kill: leaves self-stop via their hard window; cleanup only
  // observes. (stop-write evidence stays file-based.)

  console.log(JSON.stringify({
    versions,
    entry: extension,
    scenarios: summary.scenarios,
    declarations: summary.declarations,
    background: summary.background,
    widget: summary.widget,
    confirms: confirmsSeen.map(c => ({ policy: c.policy, title: (c.title || '').slice(0, 60) })),
    observe: OBSERVE,
    loopbackRequests: outbound.length,
    realInference: 0,
    outboundAttempts: 0,
  }, null, 2));
  if (OBSERVE.length > 0) {
    process.exitCode = 1;
    console.error(`DRIVER_FAILED bounded-shell-worker observe entries (contract gaps are final failures): ${JSON.stringify(OBSERVE)}`);
  } else {
    console.log('DRIVER_OK bounded-shell-worker observe=0');
  }
} catch (error) {
  console.error(error.stack || String(error));
  console.error(JSON.stringify({
    observe: OBSERVE,
    parentRequests: parentRequests.map(r => ({ scenario: r.scenario })),
    childRequests: childRequests.map(r => ({ marker: r.marker, tools: r.tools })),
    confirms: confirmsSeen.map(c => c.policy),
    recent: proc?.records?.slice(-15),
    stderr: proc?.stderr?.(),
    failure: String(failure || ''),
    netBadBeforeStop,
    netBadTrace,
  }, null, 2));
  process.exitCode = 1;
} finally {
  try { await proc?.stop?.(); } catch { /* best effort */ }
  for (const [, res] of pendingChildren) { try { res.destroy(); } catch { /* best effort */ } }
  // No blind kill on the error path either: leaves self-stop.
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
