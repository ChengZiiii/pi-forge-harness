// Probe 1.4: Pi 1.10.0 `input` event provenance (RPC vs TUI typed vs TUI startup
// arg vs prior-extension transform vs queued/steer). Isolated env, scripted
// offline provider, zero real model calls. Writes evidence JSON to stdout.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkVersions } from '../../../tests/offline/version-check.mjs';
import { createIsolatedEnv, readJsonl, countProviderRequests } from '../../../tests/offline/hardened-env.mjs';
import { defaultPi, spawnPiRpc } from '../../../tests/offline/rpc-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = defaultPi;
const providerExt = path.join(here, 'probe-provider.js');
const inputExt = path.join(here, 'probe-input-ext.js');
const transformExt = path.join(here, 'probe-transform-ext.js');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function log(file) {
  try { return readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; }
}
function readJson(file) {
  if (!existsSync(file)) return [];
  return log(file).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}
async function waitFor(fn, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`timeout waiting for ${label}`);
}

const out = { probe: 'pi-input-event-provenance', piVersion: null, scenarios: {} };

function makeEnv(root, extra = {}) {
  const fsState = createIsolatedEnv(root, { extra });
  return fsState;
}

// ---- Scenario A: RPC prompt (source rpc) ----
async function rpcScenario(name, { message, withTransform = false }) {
  const root = mkdtempSync(path.join(here, '.inprobe-'));
  const work = path.join(root, 'work'); mkdirSync(work, { recursive: true });
  const inputLog = path.join(root, 'input.jsonl');
  const providerLog = path.join(root, 'provider.jsonl');
  const fsState = makeEnv(root, { PROBE_INPUT_LOG: inputLog, PROBE_PROVIDER_LOG: providerLog });
  const exts = ['--extension', providerExt, ...(withTransform ? ['--extension', transformExt] : []), '--extension', inputExt];
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files', '--provider', 'offline-script', '--model', 'script', ...exts];
  const proc = spawnPiRpc({ pi, args, cwd: work, env: fsState.env, label: name });
  try {
    proc.send({ id: 'ready', type: 'get_commands' });
    await proc.waitResponse('ready');
    const start = proc.records.length;
    proc.send({ id: 'p', type: 'prompt', message });
    await proc.waitRecordFrom(start, e => e.type === 'agent_settled', `${name} settled`);
    await delay(200);
    const events = readJson(inputLog);
    out.scenarios[name] = {
      transport: 'rpc', messageLength: message.length, inputEvents: events,
      providerCalls: countProviderRequests(providerLog),
      providerLastUserPrefix: readJson(providerLog).slice(-1)[0]?.userTextPrefix ?? null,
    };
  } finally {
    await proc.kill().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
}

// ---- TUI scenarios (pipe TTY shim, xterm not needed for log-only assertions) ----
async function tuiScenario(name, { startupMessage = null, typed = [], withTransform = false, streamMs = 0, extraEnv = {} }) {
  const root = mkdtempSync(path.join(here, '.inprobe-'));
  const agent = path.join(root, 'agent'); const work = path.join(root, 'work');
  mkdirSync(agent, { recursive: true }); mkdirSync(work, { recursive: true });
  const inputLog = path.join(root, 'input.jsonl');
  const providerLog = path.join(root, 'provider.jsonl');
  const networkLog = path.join(root, 'network.jsonl');
  const pipeShim = path.join(root, 'pipe.cjs');
  writeFileSync(pipeShim,
    `Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });\n` +
    `Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });\n` +
    `process.stdout.columns = 120; process.stdout.rows = 40;\n`);
  const fsState = createIsolatedEnv(root, {
    extra: {
      PROBE_INPUT_LOG: inputLog, PROBE_PROVIDER_LOG: providerLog,
      ...(streamMs ? { PROBE_STREAM_MS: String(streamMs) } : {}),
      ...extraEnv,
      NODE_OPTIONS: `--require="${path.join(here, '../../../tests/offline/network-guard.cjs').replaceAll('\\', '/')}" --require="${pipeShim.replaceAll('\\', '/')}"`,
    },
  });
  const exts = ['--extension', providerExt, ...(withTransform ? ['--extension', transformExt] : []), '--extension', inputExt];
  const args = ['--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-themes', '--no-context-files', '--provider', 'offline-script', '--model', 'script', ...exts];
  if (startupMessage) args.push('--', startupMessage);
  const quoted = [pi, ...args].map(v => `"${String(v).replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
    cwd: work, env: fsState.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true,
  });
  let stderr = '';
  child.stderr.on('data', c => { stderr += c.toString(); });
  try {
    await delay(2500);
    const expectedCalls = (startupMessage ? 1 : 0) + typed.length;
    for (const item of typed) {
      const before = countProviderRequests(providerLog);
      child.stdin.write(item.text + '\r');
      if (item.duringStream) await delay(300);
      await waitFor(() => countProviderRequests(providerLog) > before || child.exitCode !== null, `${name} provider call ${before}`, 30000);
      await delay(item.settleMs ?? 400);
    }
    await delay(300);
    out.scenarios[name] = {
      transport: 'tui-interactive', startupMessage: startupMessage ? { length: startupMessage.length } : null,
      typedCount: typed.length,
      inputEvents: readJson(inputLog),
      providerCalls: countProviderRequests(providerLog),
      providerUserPrefixes: readJson(providerLog).map(r => r.userTextPrefix),
      networkEvents: readJson(networkLog).length,
      stderrTail: stderr.slice(-300),
      expectedCalls,
    };
  } finally {
    if (child.exitCode === null) { try { child.stdin.write('/quit\r'); } catch {} await delay(600); }
    if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    rmSync(root, { recursive: true, force: true });
  }
}

try {
  const vRoot = mkdtempSync(path.join(here, '.inprobe-ver-'));
  const vFs = createIsolatedEnv(vRoot);
  out.piVersion = checkVersions(pi, vFs.env, path.join(vRoot, 'cov'));
  rmSync(vRoot, { recursive: true, force: true });

  // Use ASCII-safe sentinel in logs to keep evidence readable; lengths show the CJK sentence.
  const auth = '允许前台 computer use';
  await rpcScenario('rpc-typed', { message: auth });
  await rpcScenario('rpc-transform', { message: 'TRANSFORM-ME', withTransform: true });
  await tuiScenario('tui-startup-arg', { startupMessage: auth });
  await tuiScenario('tui-typed', { typed: [{ text: auth }] });
  await tuiScenario('tui-transform', { withTransform: true, typed: [{ text: 'TRANSFORM-ME' }] });
  await tuiScenario('tui-queued-steer', { streamMs: 2200, typed: [{ text: 'slow first', settleMs: 1200 }, { text: auth, duringStream: true, settleMs: 1200 }] });
  console.log(JSON.stringify(out, null, 2));
} catch (error) {
  console.error(error.stack || String(error));
  process.exitCode = 1;
}
