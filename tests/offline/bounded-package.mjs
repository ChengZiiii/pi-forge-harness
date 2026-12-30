import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, assertLoopbackOnly, assertZeroRealTokens } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc, until } from './rpc-harness.mjs';
import { writeWorkFixture, writeRoleFixtures, readTicks, readLogLines } from './bounded-shell-lib.mjs';

// Post-build npm-pack candidate verification through the OFFICIAL install path
// (pi install -> settings.json -> extension load) for
// bound-shell-and-accelerate-search tasks 6.3/6.5 (packaging leg).
//
// Two candidate variants from one tarball:
//   leg A "no koffi": the pristine `npm pack` result. optionalDependencies
//     are not bundled, so this is exactly what npm ships by default.
//     Contract: main-session foreground AI bash still runs, but the summary
//     must disclose degraded Windows supervision and (after a timeout) an
//     unconfirmed stop; a worker's bash must REFUSE to start unsupervised
//     (win-job.ts throws "Cannot supervise Windows Bash"); a background
//     request must never start (zero evidence START rows, no fallback to an
//     unsupervised foreground run).
//   leg B "with koffi": the same extraction seeded with the pinned optional
//     dependency (koffi@3.5.1 + @koromix/koffi-win32-x64@3.5.1 from the
//     workspace node_modules) to reproduce the post-`npm install` state that
//     a registry install would produce. Contract: job-supervised foreground
//     execution (no degraded notice), timeout/orphan kills stop descendant
//     writers (parent-exits-child-writes handled, no "unconfirmed"), worker
//     abort settles within 2s with stop-write proof.
//
// Isolation: every leg gets its own temp HOME/agent/XDG/cache tree
// (hardened-env whitelist), the provider is the deterministic loopback SSE
// script (zero real tokens), the npm cache is redirected into the temp root,
// and the network guard blocks/logs any non-loopback socket. No real user
// config, credentials, production state or real models are touched.
//
// Run AFTER `npm run build` (this driver packs dist, it does not build).
// Evidence: archive/2026-12-21-shell/pack/last-run.json (+ this dir's README).

const pi = defaultPi;
const project = path.resolve(offlineDir, '../..');
// Optional candidate override: a prebuilt candidate tree (package.json +
// dist/ + skills/) such as archive/2026-12-21-shell/candidate4. Without it
// the driver packs the repo's own dist/ (requires `npm run build`).
const candidateRoot = process.env.BOUNDED_PACKAGE_ROOT ? path.resolve(process.env.BOUNDED_PACKAGE_ROOT) : undefined;
const distEntry = path.join(candidateRoot || project, 'dist', 'index.js');
// The candidate extraction and per-leg homes MUST live outside the repo:
// Node resolves bare specifiers (koffi) along directory ancestors, so a
// temp dir inside the repo would silently inherit the workspace node_modules
// and fake the "no koffi" leg into "with koffi" (first-failure.json).
const root = mkdtempSync(path.join(os.tmpdir(), 'pi-forge-bounded-package-'));
const packedDir = path.join(root, 'packed');
mkdirSync(packedDir);
const evidenceOut = process.env.BOUNDED_PACKAGE_EVIDENCE_DIR ||
  path.join(project, 'archive', '2026-12-21-shell', 'pack');
mkdirSync(evidenceOut, { recursive: true });

const OBSERVE = [];
function observe(key, detail) {
  OBSERVE.push({ key, detail });
  console.error(`[observe] ${key}: ${detail}`);
}

const quote = s => `"${s.replaceAll('"', '""')}"`;
function command(executable, args, env, cwd) {
  const line = [executable, ...args].map(quote).join(' ');
  const result = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`],
    { cwd, env, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 120000 });
  assert.equal(result.status, 0, `${line}: ${result.stdout}\n${result.stderr}\n${result.error || ''}`);
  return result.stdout;
}

// ---- deterministic loopback provider (SSE, scripted per scenario) ----

const childRequests = [];
const parentRequests = [];
const confirmsSeen = [];
let confirmPolicy = 'allow'; // toggled around background scenarios
let failure;
let requestCounter = 0;

function sse(res, id, payload) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...payload }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: payload.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function toolCall(name, args, id) {
  return { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] };
}
function textReply(text) { return { content: text }; }
function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('');
  return '';
}
function activeToolResults(messages) {
  // Provider payload shape: tool results arrive as role "tool" with string
  // content after the last user turn (same as the sibling drivers).
  let lastUser = -1;
  for (let i = 0; i < (messages || []).length; i++) if (messages[i].role === 'user') lastUser = i;
  return (messages || []).slice(lastUser + 1).filter(message => message.role === 'tool');
}
function lastUserText(messages) {
  return messageText((messages || []).filter(m => m.role === 'user').at(-1));
}

// Per-leg command fixtures, filled in before the sessions spawn.
const legs = {}; // tag -> { leafCmd, orphanCmd, workerKillCmd, refuseCmd }

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(t => ({ name: t.function?.name, description: t.function?.description ?? '' })).filter(t => t.name);
    const messages = request.messages || [];
    const user = lastUserText(messages);
    const toolResults = activeToolResults(messages);
    const toolTexts = toolResults.map(messageText);
    const id = `req-${++requestCounter}`;
    const scenarioMatch = /^PKG_([AB]) ([A-Z_]+) /.exec(user);

    if (!scenarioMatch) {
      // Child (worker) session.
      const marker = user.includes('pkg-child-refuse') ? 'refuse' : user.includes('pkg-child-kill') ? 'kill' : 'plain';
      childRequests.push({ id, marker, tools: tools.map(t => t.name), descriptions: Object.fromEntries(tools.map(t => [t.name, t.description])), toolTexts });
      const n = toolResults.length;
      let reply;
      if (marker === 'refuse') reply = n === 0 ? toolCall('bash', { command: 'node helpers/hello.mjs' }, `${id}-b0`) : textReply('child fixture complete');
      else if (marker === 'kill') reply = n === 0 ? toolCall('bash', { command: legs.B.workerKillCmd, timeout: 8 }, `${id}-b0`) : textReply('child fixture complete');
      else reply = textReply('child fixture complete');
      sse(res, id, reply);
      return;
    }

    const [, leg, scenario] = scenarioMatch;
    parentRequests.push({ leg, scenario, tools: tools.map(t => t.name), descriptions: Object.fromEntries(tools.map(t => [t.name, t.description])), toolTexts });
    const n = toolResults.length;
    let reply;
    if (n === 0) {
      if (leg === 'A' && scenario === 'BG_REFUSE') reply = toolCall('bash', { command: 'npm run build', run_in_background: true }, `${id}-b0`);
      else if (leg === 'A' && scenario === 'BG_APPROVED_NOKOFFI') reply = toolCall('bash', { command: 'npm run build', run_in_background: true }, `${id}-b1`);
      else if (leg === 'A' && scenario === 'WORKER_REFUSE') reply = toolCall('Agent', { prompt: 'pkg-child-refuse run the fixture and finish', description: 'refuse worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-a0`);
      else if (leg === 'A' && scenario === 'FG_DEGRADE') reply = toolCall('bash', { command: legs.A.leafCmd, timeout: 2 }, `${id}-b0`);
      else if (leg === 'B' && scenario === 'HELLO') reply = toolCall('bash', { command: 'node helpers/hello.mjs' }, `${id}-b0`);
      else if (leg === 'B' && scenario === 'BG_REAL') reply = toolCall('bash', { command: 'npm run build', run_in_background: true }, `${id}-b0`);
      else if (leg === 'B' && scenario === 'FG_KILL') reply = toolCall('bash', { command: legs.B.leafCmd, timeout: 2 }, `${id}-b0`);
      else if (leg === 'B' && scenario === 'FG_ORPHAN') reply = toolCall('bash', { command: legs.B.orphanCmd, timeout: 3 }, `${id}-b0`);
      else if (leg === 'B' && scenario === 'WORKER_KILL') reply = toolCall('Agent', { prompt: 'pkg-child-kill run the fixture and finish', description: 'kill worker', subagent_type: 'shell-worker', isolated: true, model: 'offline-script/script', run_in_background: false }, `${id}-a0`);
      else if (scenario === 'RESTART') reply = toolCall('bash', { command: 'node helpers/hello.mjs' }, `${id}-b1`);
      else reply = textReply('idle scenario');
    } else reply = textReply('fixture complete');
    sse(res, id, reply);
  } catch (error) {
    failure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

// ---- shared helpers ----

async function prompt(p, id, message, { timeout = 120000 } = {}) {
  const start = p.records.length;
  p.send({ id, type: 'prompt', message });
  const response = await p.waitRecordFrom(start, e => e.type === 'response' && e.id === id, `response ${id}`, { timeout });
  assert.equal(response.success, true, `${id}: ${JSON.stringify(response)}`);
  await p.waitRecordFrom(start, e => e.type === 'agent_settled', `settled ${id}`, { timeout });
  return { start, events: p.records.slice(start) };
}

function toolResultTexts(events) {
  return events.filter(e => e.type === 'message_end' && e.message?.role === 'toolResult')
    .map(e => messageText(e.message))
    .filter(Boolean);
}

function tickCount(file) {
  return readTicks(file).filter(r => r.kind === 'TICK').length;
}

async function waitTicks(file, min, timeout = 20000) {
  await until(() => tickCount(file) >= min, `ticks >= ${min} in ${path.basename(file)}`, { timeout });
}

function sessionArgs(sessionId) {
  // Official load path: no --extension, no --no-extensions; the forge package
  // is loaded from settings.json via `pi install`. Builtin tools stay enabled
  // so bindBash can wrap the native bash tool.
  return [
    '--mode', 'rpc', '--session-id', sessionId, '--offline', '--approve',
    '--no-mcp', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-script', '--model', 'script',
  ];
}

/** Command names the forge package itself registers (warmup asserts these). */
const FORGE_COMMANDS = ['agent', 'agents', 'crew', 'dynamic', 'forge', 'goal', 'hooks', 'plan', 'swarm', 'todos', 'workflow'];

function makeSession({ env, cwd, sessionId }) {
  const proc = spawnPiRpc({
    pi, args: sessionArgs(sessionId), cwd, env, label: sessionId,
    onEvent(event) {
      if (event.type !== 'extension_ui_request') return;
      if (event.method === 'confirm') {
        confirmsSeen.push({ session: sessionId, policy: confirmPolicy, title: (event.title || '').slice(0, 60) });
        try { proc.respond(event, { confirmed: confirmPolicy === 'allow' }); } catch { /* best effort */ }
      } else if (['input', 'editor', 'select'].includes(event.method)) {
        try { proc.respond(event, { cancelled: true }); } catch { /* best effort */ }
      }
    },
  });
  return proc;
}

async function warmupCommands(p, installedExtension, pkgDir) {
  const start = p.records.length;
  p.send({ id: 'commands', type: 'get_commands' });
  const response = await p.waitRecordFrom(start, e => e.type === 'response' && e.id === 'commands', 'commands');
  assert.equal(response.success, true);
  const commands = response.data.commands;
  const forgeNames = FORGE_COMMANDS;
  for (const name of forgeNames) {
    const matches = commands.filter(c => c.name === name && c.source === 'extension');
    assert.equal(matches.length, 1, `${name} command: ${JSON.stringify(matches)}`);
    assert.equal(path.resolve(matches[0].sourceInfo?.path || '').toLowerCase(), installedExtension.toLowerCase(),
      `${name} must come from the installed package`);
  }
  // The packaged skill must load through the official path as well.
  const skills = commands.filter(c => c.name === 'skill:computer-use' && c.source === 'skill');
  assert.equal(skills.length, 1, `packaged skill missing: ${JSON.stringify(commands.filter(c => c.name.startsWith('skill')))}`);
  assert.equal(path.resolve(skills[0].sourceInfo?.path || '').toLowerCase(),
    path.join(pkgDir, 'skills', 'computer-use', 'SKILL.md').toLowerCase());
  return commands;
}

function assertSessionHygiene(p) {
  assert.equal(p.extensionErrors().length, 0, JSON.stringify(p.extensionErrors()));
  assert(!/failed to load extension|extension path does not exist|extensions? failed/i.test(p.stderr()), p.stderr());
}

/**
 * Strict clean shutdown per the host's official RPC close flow (rpc-mode:
 * stdin EOF triggers shutdown directly — no extra prompt, single close via
 * rpc-harness.stop): settle -> short drain pause -> stop(15s) which does
 * stdin.end once, waits for natural exit, then hard-stops as fallback.
 * Requires exitCode === 0 exactly; 0xC0000409 (libuv async-close assertion,
 * host-level Windows race) is recorded as a diagnostic but never accepted.
 * Sessions that only ran get_commands (uninstall check) have no prompt and
 * skip the settled wait via `requireSettled=false`.
 */
async function assertCleanExit(p, label, legTag, { requireSettled = true } = {}) {
  if (requireSettled) {
    await until(() => p.records.some(e => e.type === 'agent_settled'),
      `${label}: settled before shutdown`, { timeout: 20000 }).catch(() => { /* keep going; exit check below decides */ });
  }
  await new Promise(r => setTimeout(r, 400));
  const code = await p.stop(15000);
  assert.equal(code, 0, `${label} must exit 0, got ${code}${code === 3221226505 ? ' (0xC0000409 host shutdown race — diagnostic only, still a failure)' : ''}\nstderr tail: ${p.stderr().slice(-600)}`);
  if (/UV_HANDLE_CLOSING/.test(p.stderr())) {
    observe(`${legTag}-stderr-close-warning`, p.stderr().slice(-200));
  }
  return code;
}

function collectAssistantMessages(records, into) {
  for (const e of records) {
    if (e.type === 'message_end' && e.message?.role === 'assistant') into.push(e.message);
  }
}

/** Writes the shared lib fixture plus this driver's scripts.build/orphan additions. */
function writePackageFixture(work, evidence, tag) {
  writeWorkFixture(work);
  const helpers = path.join(work, 'helpers');
  const bgLog = path.join(evidence, `bg-${tag}.log`);
  writeFileSync(path.join(helpers, 'orphan-parent.mjs'), [
    `import { appendFileSync } from 'node:fs';`,
    `import { spawn } from 'node:child_process';`,
    `import path from 'node:path';`,
    `import { fileURLToPath } from 'node:url';`,
    `const here = path.dirname(fileURLToPath(import.meta.url));`,
    `const [arg] = process.argv.slice(2);`,
    `const log = path.isAbsolute(arg) ? arg : path.join(here, arg);`,
    // Absolute path from THIS file's location: the spawned shell's cwd is the
    // work dir, so a bare 'leaf-writer.mjs' resolves nowhere there (the leaf
    // lives in work/helpers).
    `const leafPath = path.join(here, 'leaf-writer.mjs');`,
    `try { appendFileSync(log, 'ORPHAN-PARENT-SPAWN ' + process.pid + ' ' + Date.now() + '\\n'); } catch {}`,
    `const leaf = spawn(process.execPath, [leafPath, log], { cwd: here, detached: true, stdio: 'ignore', windowsHide: true });`,
    `leaf.unref();`,
    `setTimeout(() => { try { appendFileSync(log, 'ORPHAN-PARENT-EXIT ' + process.pid + ' ' + Date.now() + '\\n'); } catch {} process.exit(0); }, 300);`,
    '',
  ].join('\n'), 'utf8');
  const pkg = JSON.parse(readFileSync(path.join(work, 'package.json'), 'utf8'));
  // Strict background whitelist admits only literal `npm run build` etc.: the
  // fixture routes its bg evidence writer through scripts.build.
  pkg.scripts.build = `node helpers/build.mjs bg ${JSON.stringify(bgLog)} 3`;
  writeFileSync(path.join(work, 'package.json'), JSON.stringify(pkg, null, 2), 'utf8');
  return { bgLog, doneFile: path.join(work, 'build-bg-done.txt') };
}

// ---- one leg: install -> scenarios -> restart (-> remove, leg A) ----

async function runLeg(tag, pkgDir, { withKoffi }) {
  const legRoot = path.join(root, `leg${tag}`);
  mkdirSync(legRoot);
  const work = path.join(legRoot, 'work');
  const evidence = path.join(legRoot, 'evidence');
  mkdirSync(work); mkdirSync(evidence);
  const { bgLog, doneFile } = writePackageFixture(work, evidence, tag);
  const leafLog = path.join(evidence, `fg-${tag}.log`);
  const orphanLog = path.join(evidence, `orphan-${tag}.log`);
  const workerKillLog = path.join(evidence, 'worker-kill.log');
  // JSON.stringify alone is the right escaping level: the command reaches
  // Git Bash via PI_BASH_COMMAND + eval, and one eval pass collapses \\ -> \.
  const leafLine = (file, token) => `node helpers/leaf-writer.mjs ${JSON.stringify(file)} ${token}`;
  legs[tag] = {
    leafCmd: leafLine(leafLog, `pkg-${tag}`),
    orphanCmd: `node helpers/orphan-parent.mjs ${JSON.stringify(orphanLog)}`,
    workerKillCmd: leafLine(workerKillLog, `pkg-worker-${tag}`),
    refuseCmd: 'node helpers/hello.mjs',
  };
  // Background evidence must start empty; remove stale fixture artifacts.
  rmSync(bgLog, { force: true }); rmSync(doneFile, { force: true });
  rmSync(leafLog, { force: true }); rmSync(orphanLog, { force: true }); rmSync(workerKillLog, { force: true });

  // npm run build (background scenario) runs npm inside the guarded env; its
  // update-notifier otherwise opens a non-loopback socket and the guard logs
  // {"kind":"socket"}. Force npm offline + no notifier/audit/fund.
  const { env, agent } = createIsolatedEnv(legRoot, {
    port,
    extra: { npm_config_update_notifier: 'false', NO_UPDATE_NOTIFIER: '1', npm_config_offline: 'true', npm_config_audit: 'false', npm_config_fund: 'false' },
  });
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
  const versions = checkVersions(pi, env, path.join(legRoot, 'coverage'));

  const installedExtension = path.join(pkgDir, 'dist', 'index.js');
  command(pi, ['install', pkgDir], env, work);
  // pi stores the package relative to the agent dir; resolve and compare.
  const readPackages = () => JSON.parse(readFileSync(path.join(agent, 'settings.json'), 'utf8')).packages ?? [];
  assert(readPackages().some(entry => path.resolve(agent, entry).toLowerCase() === pkgDir.toLowerCase()),
    `install must register the package path: ${JSON.stringify(readPackages())}`);

  const assistantMessages = [];
  const result = { withKoffi, installed: installedExtension, scenarios: {}, restart: {}, koffiSeed: withKoffi ? seededVersions : undefined, confirms: [] };

  let proc;
  try {
    // ---- session 1: scenarios ----
    proc = makeSession({ env, cwd: work, sessionId: `bounded-package-${tag}` });
    const commands = await warmupCommands(proc, installedExtension, pkgDir);
    assert(commands.some(c => c.name === 'forge' && c.source === 'extension'), 'forge command missing');

    const firstScenario = tag === 'A' ? 'BG_REFUSE' : 'HELLO';
    // Bash wrap must be live before any scenario: verified from the first
    // provider request's tool declarations.
    confirmPolicy = 'deny'; // leg A background must not start, even with approval below
    const first = await prompt(proc, `s1-${firstScenario}`, `PKG_${tag} ${firstScenario} run the scripted fixture task`,
      { timeout: tag === 'A' ? 60000 : 30000 });
    collectAssistantMessages(first.events, assistantMessages);

    const legRequests = () => parentRequests.filter(r => r.leg === tag);
    const bashDesc = legRequests()[0]?.descriptions?.bash ?? '';
    assert(bashDesc.includes('finite budget'), `bounded bash description missing: ${bashDesc.slice(0, 120)}`);
    result.scenarios[firstScenario.toLowerCase()] = tag === 'A'
      ? await assertBgRefuse(legRequests, proc)
      : await assertHello(first.events);
    if (tag === 'A') {
      // Stronger guarantee: even WITH the user approving, an unsupervised
      // background start must not happen without koffi.
      confirmPolicy = 'allow';
      result.scenarios.bgApprovedNoKoffi = await runBgApprovedNoKoffi(proc, legRequests, bgLog, doneFile);
      confirmPolicy = 'deny';
      result.scenarios.workerRefuse = await runWorkerRefuse(proc);
      result.scenarios.fgDegrade = await runFgDegrade(proc, leafLog);
    } else {
      confirmPolicy = 'allow';
      result.scenarios.bgReal = await runBgReal(proc, bgLog, doneFile);
      result.scenarios.fgKill = await runFgKill(proc, leafLog);
      result.scenarios.fgOrphan = await runFgOrphan(proc, orphanLog);
      result.scenarios.workerKill = await runWorkerKill(proc, workerKillLog);
    }

    assertSessionHygiene(proc);
    collectAssistantMessages(proc.records, assistantMessages);
    let exitCode = await assertCleanExit(proc, `leg ${tag} session 1`, tag);
    proc = undefined;
    // ---- session 2: official-path restart persistence ----
    proc = makeSession({ env, cwd: work, sessionId: `bounded-package-${tag}-restart` });
    await warmupCommands(proc, installedExtension, pkgDir);
    const hello = await prompt(proc, `s2-hello`, `PKG_${tag} RESTART sanity run`, { timeout: 30000 });
    const helloTexts = toolResultTexts(hello.events);
    assert(helloTexts.some(t => t.includes('hello-from-fixture')), `restart hello: ${JSON.stringify(helloTexts.map(t => t.slice(0, 100)))}`);
    const restartSummary = helloTexts.find(t => /\[ordinary: completed;/.test(t));
    assert(restartSummary, `restart summary missing: ${JSON.stringify(helloTexts)}`);
    if (withKoffi) assert(!/Degraded Windows supervision/.test(restartSummary), `restart must be supervised: ${restartSummary}`);
    else assert(/Degraded Windows supervision/.test(restartSummary), `restart must disclose degradation: ${restartSummary}`);
    result.restart = { completed: true, degradedDisclosed: /Degraded Windows supervision/.test(restartSummary) };
    assertSessionHygiene(proc);
    collectAssistantMessages(proc.records, assistantMessages);
    exitCode = await assertCleanExit(proc, `leg ${tag} restart`, tag);
    proc = undefined;

    // ---- leg A only: remove + verify clean uninstall ----
    if (tag === 'A') {
      command(pi, ['remove', pkgDir], env, work);
      const remaining = readPackages().filter(entry => path.resolve(agent, entry).toLowerCase() === pkgDir.toLowerCase());
      assert.equal(remaining.length, 0, `remove must drop the package path: ${JSON.stringify(readPackages())}`);
      proc = makeSession({ env, cwd: work, sessionId: `bounded-package-A-removed` });
      const start = proc.records.length;
      proc.send({ id: 'commands', type: 'get_commands' });
      const response = await proc.waitRecordFrom(start, e => e.type === 'response' && e.id === 'commands', 'commands after remove');
      // Forge's own commands must be gone. Host-builtin extension commands
      // (e.g. pi's own "llama" router manager, source=extension) remain.
      const extensionCommands = response.data.commands.filter(c => c.source === 'extension').map(c => c.name);
      const forgeLeftovers = extensionCommands.filter(n => FORGE_COMMANDS.includes(n));
      assert.deepEqual(forgeLeftovers, [], `forge commands survived remove: ${JSON.stringify(forgeLeftovers)}`);
      assertSessionHygiene(proc);
      exitCode = await assertCleanExit(proc, 'leg A removed-session', 'A', { requireSettled: false });
      proc = undefined;
      result.removed = { commandsAbsent: true, settingsClean: true };
    }

    assertLoopbackOnly(path.join(legRoot, 'network.jsonl'), port);
    assertZeroRealTokens(assistantMessages);
    result.confirms = confirmsSeen.slice();
    return result;
  } finally {
    // No PID-based cleanup: leaf writers self-stop via their hard window
    // (leaf-writer maxMs, 30s default) and the supervised tree kill is what
    // the scenarios assert. Only the process handle is closed here.
    if (proc) { try { await proc.stop(); } catch { /* best effort */ } }
  }
}

// ---- scenario assertions ----

async function assertHello(events) {
  const texts = toolResultTexts(events);
  assert(texts.some(t => t.includes('hello-from-fixture')), `hello output missing: ${JSON.stringify(texts.map(t => t.slice(0, 100)))}`);
  const summary = texts.find(t => /\[ordinary: completed;/.test(t));
  assert(summary, `completed summary missing: ${JSON.stringify(texts)}`);
  return { completed: true, summaryHead: summary.slice(0, 160) };
}

function bgRefusalText(legRequests, scenario = 'BG_REFUSE') {
  const after = legRequests().filter(r => r.scenario === scenario && r.toolTexts.length > 0);
  return after.at(-1)?.toolTexts.at(-1) ?? '';
}

/** A bare task-id receipt like "bg-req-15-b0-ab12cd34". */
function looksLikeReceipt(t) {
  return /^[A-Za-z0-9_-]+-[A-Za-z0-9-]+$/.test(String(t).trim());
}

async function assertBgRefuse(legRequests, proc) {
  const refusal = bgRefusalText(legRequests);
  observe('A-bg-refusal-text', refusal.slice(0, 200) || '(empty)');
  assert(/Background execution was not started|Background commands are unavailable|Background denied|not started|unavailable|denied/i.test(refusal),
    `background request must be refused with a visible reason: ${JSON.stringify(refusal.slice(0, 200))}`);
  assert(!/^[a-z0-9-]+-[a-z0-9]+-[a-z0-9]+$/i.test(refusal.trim()), `refusal must not be a task receipt: ${refusal.slice(0, 80)}`);
  return { refused: true, refusalHead: refusal.slice(0, 160), confirms: confirmsSeen.length };
}

/**
 * The sharpest no-koffi guarantee: the user APPROVES the background dialog,
 * but without koffi the supervised executor cannot exist, so admission must
 * fail and zero processes may start (no fallback to an unsupervised run).
 */
async function runBgApprovedNoKoffi(proc, legRequests, bgLog, doneFile) {
  const t0 = Date.now();
  await prompt(proc, 's1-bg-approved', 'PKG_A BG_APPROVED_NOKOFFI run the scripted fixture task', { timeout: 60000 });
  const ms = Date.now() - t0;
  const refusal = bgRefusalText(legRequests, 'BG_APPROVED_NOKOFFI');
  const starts = readTicks(bgLog).filter(r => r.kind === 'START');
  observe('A-bg-approved-nokoffi', `refusal=${refusal.slice(0, 120) || '(empty)'} starts=${starts.length} confirms=${confirmsSeen.length} ms=${ms}`);
  assert(starts.length === 0, `approved background started without koffi: ${JSON.stringify(starts)}`);
  assert(!existsSync(doneFile), 'approved background produced a completion marker without koffi');
  assert(/not started|unavailable|denied|koffi|supervis/i.test(refusal),
    `approved background must surface a visible refusal: ${JSON.stringify(refusal.slice(0, 200))}`);
  return { approvedButRefused: true, starts: 0, refusalHead: refusal.slice(0, 160) };
}

function assertZeroBgStarts(bgLog, doneFile, context) {
  const starts = readTicks(bgLog).filter(r => r.kind === 'START');
  assert.equal(starts.length, 0, `${context}: background command started ${starts.length} time(s): ${JSON.stringify(starts)}`);
  assert(!existsSync(doneFile), `${context}: background completion marker exists`);
}

async function runWorkerRefuse(proc) {
  const t0 = Date.now();
  await prompt(proc, 's1-worker-refuse', 'PKG_A WORKER_REFUSE dispatch the refuse worker', { timeout: 90000 });
  const child = childRequests.filter(r => r.marker === 'refuse');
  assert(child.length >= 1, 'refuse worker child never ran');
  assert(child[0].tools.includes('bash') && child[0].tools.includes('read'),
    `worker role surface drifted: ${JSON.stringify(child[0].tools)}`);
  const errorText = child.map(r => r.toolTexts).flat().find(t => /Cannot supervise Windows Bash|optional koffi/i.test(t));
  if (!errorText) observe('A-worker-refusal-text', JSON.stringify(child.map(r => r.toolTexts)).slice(0, 240));
  assert(errorText, `worker bash must refuse unsupervised start: ${JSON.stringify(child.map(r => r.toolTexts)).slice(0, 240)}`);
  return { refused: true, refusalHead: errorText.slice(0, 160), ms: Date.now() - t0 };
}

async function runFgDegrade(proc, leafLog) {
  const t0 = Date.now();
  const { events } = await prompt(proc, 's1-fg-degrade', 'PKG_A FG_DEGRADE run the scripted fixture task', { timeout: 30000 });
  const waitMs = Date.now() - t0;
  const texts = toolResultTexts(events);
  const summary = texts.find(t => /\[ordinary: unconfirmed/.test(t));
  assert(summary, `degraded timeout must be unconfirmed: ${JSON.stringify(texts.map(t => t.slice(0, 140)))}`);
  assert(/stopping not confirmed/.test(summary), `unconfirmed wording missing: ${summary}`);
  assert(/Degraded Windows supervision/.test(summary), `degraded disclosure missing: ${summary}`);
  assert(/\/ 2s\./.test(summary), `requested budget not honored in summary: ${summary}`);
  const ticksDuring = tickCount(leafLog);
  await new Promise(r => setTimeout(r, 2500));
  const ticksAfter = tickCount(leafLog);
  observe('A-fg-degrade-ticks', `during=${ticksDuring} after2.5s=${ticksAfter} (degraded: stop unconfirmed; leaf self-stops at its 30s hard cap, no PID cleanup)`);
  return { unconfirmed: true, degradedDisclosed: true, waitMs, ticksDuring, ticksAfter };
}

async function runBgReal(proc, bgLog, doneFile) {
  const t0 = Date.now();
  const { events } = await prompt(proc, 's1-bg-real', 'PKG_B BG_REAL run the scripted fixture task', { timeout: 60000 });
  const texts = toolResultTexts(events);
  const receipt = texts.find(t => looksLikeReceipt(t));
  const refusalLike = texts.find(t => /Background execution was not started|Background commands are unavailable|Background denied|not started|koffi|denied/i.test(t) && !looksLikeReceipt(t));
  // Leg B must REALLY start the approved background command; a refusal is a
  // failure here, not an acceptable alternative.
  assert(receipt && !refusalLike, `leg B background must start after approval; got receipt=${(receipt || '').slice(0, 60)} refusal=${(refusalLike || '').slice(0, 120)} texts=${JSON.stringify(texts.map(t => t.slice(0, 80)))}`);
  const receiptAt = Date.now();
  // The receipt only proves the shell started — the npm script writes its
  // START row asynchronously. Wait for START and DONE on separate clocks.
  await until(() => readTicks(bgLog).filter(r => r.kind === 'START').length >= 1,
    'background START row after receipt', { timeout: 10000 });
  const started = readTicks(bgLog).filter(r => r.kind === 'START');
  assert.equal(started.length, 1, `background must start exactly once: ${JSON.stringify(starts0(started))}`);
  assert(started[0].ts <= receiptAt + 10000, 'START must follow the receipt');
  await until(() => readTicks(bgLog).some(r => r.kind === 'DONE'),
    'background DONE row', { timeout: 25000 });
  const waitMs = receiptAt - t0;
  assert(waitMs < 15000, `foreground must not wait for the background task: ${waitMs}ms`);
  const done = readTicks(bgLog).filter(r => r.kind === 'DONE');
  assert(done.length === 1, `background must record exactly one DONE: ${done.length}`);
  assert(!existsSync(path.join(path.dirname(doneFile), 'build-ok.txt')), 'bg script must not take the foreground path');
  observe('B-bg-real-started', `startRows=1 pids=${starts0(started)} foregroundMs=${waitMs} doneRows=1`);
  return { mode: 'started', startRows: 1, foregroundMs: waitMs };
}
const starts0 = rows => rows.map(r => `${r.kind}:${r.pid}`);

async function runFgKill(proc, leafLog) {
  const t0 = Date.now();
  const { events } = await prompt(proc, 's1-fg-kill', 'PKG_B FG_KILL run the scripted fixture task', { timeout: 30000 });
  const waitMs = Date.now() - t0;
  const texts = toolResultTexts(events);
  const summary = texts.find(t => /\[ordinary: timeout; /.test(t));
  assert(summary, `timeout summary missing: ${JSON.stringify(texts.map(t => t.slice(0, 140)))}`);
  assert(!/unconfirmed/i.test(summary), `supervised kill must confirm the stop: ${summary}`);
  assert(!/Degraded Windows supervision/.test(summary), `supervised leg must not degrade: ${summary}`);
  assert(waitMs < 9000, `foreground waited ${waitMs}ms after a 2s deadline`);
  const ticksAtSettle = tickCount(leafLog);
  await new Promise(r => setTimeout(r, 2500));
  const ticksAfter = tickCount(leafLog);
  await new Promise(r => setTimeout(r, 2000));
  const ticksAfter2 = tickCount(leafLog);
  assert.equal(ticksAfter, ticksAtSettle, `leaf kept writing after supervised kill: ${ticksAtSettle} -> ${ticksAfter}`);
  assert.equal(ticksAfter2, ticksAfter, `leaf revived after kill: ${ticksAfter} -> ${ticksAfter2}`);
  return { timeoutConfirmed: true, waitMs, ticksAtSettle, ticksAfter };
}

function rawRows(file, kind) {
  return readLogLines(file)
    .map(line => line.trim().split(/\s+/))
    .filter(parts => parts[0] === kind)
    .map(parts => ({ pid: Number(parts[1]), ts: Number(parts[2]) }))
    .filter(row => Number.isFinite(row.ts));
}

async function runFgOrphan(proc, orphanLog) {
  const t0 = Date.now();
  const { events } = await prompt(proc, 's1-fg-orphan', 'PKG_B FG_ORPHAN run the scripted fixture task', { timeout: 40000 });
  const waitMs = Date.now() - t0;
  const texts = toolResultTexts(events);
  const summary = texts.find(t => /\[ordinary: timeout; /.test(t));
  assert(summary, `orphan timeout summary missing: ${JSON.stringify(texts.map(t => t.slice(0, 140)))}`);
  assert(!/unconfirmed/i.test(summary), `orphan stop must be proven by job accounting: ${summary}`);
  // Real evidence, not a 0->0 freeze: the leaf must have written real TICK
  // rows, and the parent must have exited while the leaf was still writing
  // (parent-exits-child-writes), and the shell wait must hold for the job
  // deadline rather than settling at parent exit.
  const parentExit = rawRows(orphanLog, 'ORPHAN-PARENT-EXIT');
  assert.equal(parentExit.length, 1, `orphan parent must record exactly one exit: ${JSON.stringify(parentExit)}`);
  const ticks = readTicks(orphanLog).filter(r => r.kind === 'TICK');
  assert(ticks.length >= 5, `orphan leaf wrote only ${ticks.length} real TICK rows — child never ran`);
  const leafTicks = ticks.filter(r => r.pid !== parentExit[0].pid);
  assert(leafTicks.some(r => r.ts > parentExit[0].ts),
    `leaf must keep writing after the parent exited (exit ts=${parentExit[0].ts}, ticks=${JSON.stringify(leafTicks.slice(-3))})`);
  // Tool must not settle at parent exit (~0.9s) and must return within the
  // 3s deadline + 2s kill grace.
  assert(waitMs >= 2500, `foreground settled at parent exit (${waitMs}ms) — descendant tracking broken`);
  assert(waitMs <= 3000 + 2000, `foreground took ${waitMs}ms for a 3s deadline orphan (contract: deadline+2s)`);
  const ticksAtSettle = ticks.length;
  await new Promise(r => setTimeout(r, 2500));
  const ticksAfter = tickCount(orphanLog);
  assert.equal(ticksAfter, ticksAtSettle, `orphan leaf kept writing: ${ticksAtSettle} -> ${ticksAfter}`);
  return { timeoutConfirmed: true, waitMs, parentExitedFirst: true, ticksAtSettle, ticksAfter };
}

async function runWorkerKill(proc, workerKillLog) {
  const start = proc.records.length;
  proc.send({ id: 's1-worker-kill', type: 'prompt', message: 'PKG_B WORKER_KILL dispatch the kill worker' });
  await until(() => proc.records.slice(start).some(e => e.type === 'message_end' && e.message?.role === 'assistant' &&
    JSON.stringify(e.message.content || []).includes('pkg-child-kill')), 'kill worker dispatched', { timeout: 30000 });
  await waitTicks(workerKillLog, 3);
  const ticksBefore = tickCount(workerKillLog);
  const abortAt = Date.now();
  proc.send({ id: 's1-worker-abort', type: 'abort' });
  const abortResp = await proc.waitRecordFrom(start, e => e.type === 'response' && e.id === 's1-worker-abort', 'abort response');
  assert.equal(abortResp.success, true);
  await proc.waitRecordFrom(start, e => e.type === 'agent_settled', 'settled after worker abort', { timeout: 15000 });
  const waitMs = Date.now() - abortAt;
  assert(waitMs < 2000, `worker abort foreground wait ${waitMs}ms (contract: settle within 2s)`);
  await new Promise(r => setTimeout(r, 2500));
  const ticksAfter = tickCount(workerKillLog);
  assert.equal(ticksAfter, ticksBefore, `worker leaf kept writing after abort: ${ticksBefore} -> ${ticksAfter}`);
  const child = childRequests.filter(r => r.marker === 'kill');
  assert(child.length >= 1 && child[0].tools.includes('bash'), `kill worker child drift: ${JSON.stringify(child.map(c => c.tools))}`);
  return { abortWaitMs: waitMs, ticksBefore, ticksAfter };
}

// ---- packaging: pack once, verify, extract twice, seed koffi ----

/**
 * Stage a prebuilt candidate tree into a packable project dir: candidate
 * files as-is, the root metadata files npm expects, and the bundled runtime
 * deps copied from the workspace node_modules (candidates carry dist+skills
 * only). The stage lives in the temp root, never inside the repo.
 */
function stageCandidate(projectDir, candidateDir, stageDir) {
  mkdirSync(stageDir, { recursive: true });
  for (const entry of readdirSync(candidateDir)) {
    cpSync(path.join(candidateDir, entry), path.join(stageDir, entry), { recursive: true });
  }
  for (const extra of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES']) {
    const dst = path.join(stageDir, extra);
    const src = path.join(projectDir, extra);
    if (!existsSync(dst) && existsSync(src)) cpSync(src, dst);
  }
  mkdirSync(path.join(stageDir, 'node_modules'), { recursive: true });
  for (const dep of ['croner', 'yaml']) {
    cpSync(path.join(projectDir, 'node_modules', dep), path.join(stageDir, 'node_modules', dep), { recursive: true });
  }
  return stageDir;
}

function walkFiles(dir, base = dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walkFiles(full, base, acc);
    else acc.push(path.relative(base, full));
  }
  return acc;
}

let seededVersions;
try {
  if (!existsSync(distEntry)) {
    throw new Error(`dist/index.js missing — run \`npm run build\` first; this driver packs, it does not build`);
  }
  const versions = checkVersions(pi, { ...process.env }, path.join(root, 'coverage-host'));
  const candidateLabel = candidateRoot ? path.relative(project, candidateRoot).replaceAll('\\', '/') : 'repo dist';
  const summary = { versions, pack: { source: candidateLabel }, legA: null, legB: null, observe: OBSERVE, realInference: 0, outboundAttempts: 0 };
  const writeEvidence = () => {
    try {
      writeFileSync(path.join(evidenceOut, 'last-run.json'), JSON.stringify({ at: new Date().toISOString(), ...summary }, null, 2), 'utf8');
    } catch (e) { console.error(`evidence write failed: ${e}`); }
  };

  try {
    const npm = path.join(path.dirname(process.execPath), 'npm.cmd');
    const packEnv = { ...process.env, npm_config_cache: path.join(root, 'npm-cache'), npm_config_update_notifier: 'false', NO_UPDATE_NOTIFIER: '1' };
    const packStage = candidateRoot ? stageCandidate(project, candidateRoot, path.join(root, 'pack-src')) : project;
    const pack = JSON.parse(command(npm, ['pack', '--offline', '--json', '--ignore-scripts', '--no-audit', '--fund=false', '--pack-destination', packedDir, packStage], packEnv, packStage));
    assert.equal(pack.length, 1);
    const archive = path.join(packedDir, pack[0].filename);
    const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const list = pack[0].files.map(f => f.path);
    assert(list.includes('dist/index.js'), 'dist entry missing from tarball');
    assert(list.includes('node_modules/croner/package.json') && list.includes('node_modules/yaml/package.json'), 'bundled deps missing');
    assert(list.includes('skills/computer-use/SKILL.md'), 'skills missing');
    assert(!list.some(p => /^node_modules\/(koffi|@koromix)\b/.test(p)), 'optional koffi must not ship in the default tarball');
    assert(!list.some(p => /^(src|tests|test|docs|openspec|archive|artifacts|scripts)\//.test(p)), `source/test paths leaked into tarball: ${list.filter(p => /^(src|tests|test|docs|openspec|archive|artifacts|scripts)\//.test(p)).slice(0, 5)}`);
    for (const top of new Set(list.map(p => p.split('/')[0]))) {
      assert(['dist', 'skills', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES', 'package.json', 'node_modules'].includes(top),
        `unexpected top-level pack entry: ${top}`);
    }
    summary.pack = { source: candidateLabel, filename: pack[0].filename, version: pack[0].version, sha256, integrity: pack[0].integrity, fileCount: list.length };

    // Extract twice: leg A pristine, leg B seeded with the pinned optional dep.
    // npm tarballs nest the payload under a `package/` root directory.
    const stageA = path.join(packedDir, 'pkgA');
    const stageB = path.join(packedDir, 'pkgB');
    mkdirSync(stageA); mkdirSync(stageB);
    const tar = path.join(process.env.SystemRoot, 'System32', 'tar.exe');
    command(tar, ['-xzf', archive, '-C', stageA], process.env, packedDir);
    command(tar, ['-xzf', archive, '-C', stageB], process.env, packedDir);
    const pkgA = path.join(stageA, 'package');
    const pkgB = path.join(stageB, 'package');
    assert(existsSync(path.join(pkgA, 'package.json')), `tar extraction failed: ${walkFiles(stageA).slice(0, 5)}`);

    const manifest = JSON.parse(readFileSync(path.join(pkgA, 'package.json'), 'utf8'));
    assert.deepEqual(manifest.pi.extensions, ['./dist/index.js']);
    assert.deepEqual(manifest.pi.skills, ['./skills']);
    assert.equal(manifest.peerDependencies['@sinclair/typebox'], '*');
    assert.equal(manifest.optionalDependencies?.koffi, '3.5.1', 'koffi pin drifted');

    // Credential hygiene: no packaging token material anywhere in the shipped tree.
    const distRel = walkFiles(path.join(pkgA, 'dist')).map(rel => path.join('dist', rel));
    const skillsRel = walkFiles(path.join(pkgA, 'skills')).map(rel => path.join('skills', rel));
    for (const rel of [...distRel, ...skillsRel]) {
      const text = readFileSync(path.join(pkgA, rel), 'utf8');
      assert(!/npmtoken/i.test(text), `token material leaked into ${rel}`);
    }
    assert(!existsSync(path.join(pkgA, 'node_modules', 'koffi')), 'leg A must be pristine (no koffi)');

    const koffiSrc = path.join(project, 'node_modules', 'koffi');
    const koffiPlatSrc = path.join(project, 'node_modules', '@koromix', 'koffi-win32-x64');
    assert(existsSync(koffiSrc) && existsSync(koffiPlatSrc), 'workspace koffi missing — npm install with optionals has not run');
    const koffiVersion = JSON.parse(readFileSync(path.join(koffiSrc, 'package.json'), 'utf8')).version;
    const platVersion = JSON.parse(readFileSync(path.join(koffiPlatSrc, 'package.json'), 'utf8')).version;
    assert.equal(koffiVersion, '3.5.1', 'koffi seed version drift');
    assert.equal(platVersion, '3.5.1', 'koffi platform seed version drift');
    mkdirSync(path.join(pkgB, 'node_modules', '@koromix'), { recursive: true });
    cpSync(koffiSrc, path.join(pkgB, 'node_modules', 'koffi'), { recursive: true });
    cpSync(koffiPlatSrc, path.join(pkgB, 'node_modules', '@koromix', 'koffi-win32-x64'), { recursive: true });
    assert(existsSync(path.join(pkgB, 'node_modules', 'koffi', 'package.json')), 'koffi seed failed');
    seededVersions = { koffi: koffiVersion, platform: '@koromix/koffi-win32-x64', platformVersion: platVersion, seededFrom: 'workspace node_modules (offline stand-in for the registry fetch)' };

    // The no-koffi leg is only meaningful if koffi is genuinely unresolvable
    // from the extraction location (bare specifiers resolve along ancestors;
    // the first failed run leaked through the repo's node_modules).
    const probeRequire = createRequire(path.join(pkgA, 'dist', 'index.js'));
    let noKoffiClean = false;
    try { probeRequire('koffi'); } catch { noKoffiClean = true; }
    assert(noKoffiClean, `koffi must not resolve from the leg A extraction: ${pkgA}`);

    summary.legA = await runLeg('A', pkgA, { withKoffi: false });
    assertZeroBgStarts(path.join(root, 'legA', 'evidence', 'bg-A.log'), path.join(root, 'legA', 'work', 'build-bg-done.txt'), 'leg A final');
    summary.legB = await runLeg('B', pkgB, { withKoffi: true });
    const bgRows = readTicks(path.join(root, 'legB', 'evidence', 'bg-B.log')).filter(r => r.kind === 'START');
    assert(bgRows.length <= 1, `leg B background started ${bgRows.length} times`);

    writeEvidence();
    console.log(JSON.stringify(summary, null, 2));
    console.log(`DRIVER_OK bounded-package legA=${summary.legA ? 'ok' : 'n/a'} legB=${summary.legB ? 'ok' : 'n/a'} observe=${OBSERVE.length}`);
  } catch (error) {
    summary.failure = String(error?.stack || error);
    writeEvidence();
    throw error;
  }
} catch (error) {
  console.error(error?.stack || String(error));
  console.error(JSON.stringify({
    observe: OBSERVE,
    parentRequests: parentRequests.map(r => ({ leg: r.leg, scenario: r.scenario, tools: r.tools })),
    childRequests: childRequests.map(r => ({ marker: r.marker, tools: r.tools, toolTexts: r.toolTexts?.map(t => t.slice(0, 160)) })),
    failure: String(failure || ''),
  }, null, 2));
  process.exitCode = 1;
} finally {
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
