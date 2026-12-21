import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, countProviderRequests } from './hardened-env.mjs';

// Real Pi 1.10.0 interactive TUI (xterm screen model) keyboard fixture:
// - completion menu shows current commands and discovered computer-use skill,
//   never the removed /forge-desktop or /swarm-accept entries
// - Esc cancels completion/select overlays and input continues normally
// - a 60x24 narrow window keeps every line readable (no overflow/replacement)
// - /quit exits cleanly with zero provider/network calls from menu phases

const { Terminal } = xterm;
const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(here, '../../dist/index.js');
const providerExtension = path.join(here, 'native-desktop-provider.js');
const root = mkdtempSync(path.join(here, '.tui-native-desktop-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
const pipeShim = path.join(root, 'tui-pipe-fixture.cjs');
writeFileSync(pipeShim, `Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
process.stdout.columns = Number(process.env.TUI_COLS || 120);
process.stdout.rows = Number(process.env.TUI_ROWS || 40);
`);
const network = path.join(root, 'network.jsonl');
const providerLog = path.join(root, 'provider.jsonl');
const baseFs = createIsolatedEnv(root, {
  extra: {
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}" --require="${pipeShim.replaceAll('\\', '/')}"`,
    OFFLINE_PROVIDER_LOG: providerLog,
  },
});
writeFileSync(path.join(baseFs.agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));
const baseEnv = baseFs.env;
const versions = checkVersions(pi, baseEnv, path.join(root, 'coverage'));
const stages = [];
let child;
let raw = '';
let stderr = '';
let term;
let cols = 120;
let rows = 40;

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function log(file) { try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return ''; throw error; } }
function screenLines() {
  return new Promise(resolve => {
    term.write('', () => {
      const buffer = term.buffer.active;
      const lines = [];
      for (let i = 0; i < term.rows; i++) {
        lines.push((buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '').replace(/\s+$/, ''));
      }
      resolve(lines);
    });
  });
}
async function screenText() {
  await delay(80);
  return (await screenLines()).join('\n');
}
function send(data) { child.stdin.write(data); return delay(220); }
async function cancelCompletion() {
  await send('\u001b');
  await send('');
  await delay(250);
}
async function waitFor(predicate, label, timeout = 25000) {
  const deadline = Date.now() + timeout;
  let last = '';
  while (Date.now() < deadline) {
    last = await screenText();
    if (typeof predicate === 'function' ? predicate(last) : typeof predicate === 'string' ? last.includes(predicate) : predicate.test(last)) return last;
    if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode} while waiting for ${label}: ${stderr}`);
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}\n--- screen ---\n${last}\n--- provider ---\n${log(providerLog)}`);
}
function visibleWidth(text) {
  let width = 0;
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide = (cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    width += wide ? 2 : 1;
  }
  return width;
}
function assertReadable(screen, label) {
  for (const line of screen.split('\n')) assert(visibleWidth(line) <= cols, `${label}: line exceeds ${cols} columns (${visibleWidth(line)}): ${line}`);
  assert(!screen.includes('\uFFFD'), `${label}: replacement character in screen`);
}

async function launch({ sessionId, scriptFile, width, height, phase }) {
  cols = width; rows = height;
  term = new Terminal({ cols, rows, allowProposedApi: true });
  const env = { ...baseEnv, TUI_COLS: String(width), TUI_ROWS: String(height), OFFLINE_SCRIPT_FILE: scriptFile, OFFLINE_TURN_FILE: `${scriptFile}.turns` };
  const args = [
    '--session-id', sessionId, '--offline', '--approve',
    '--no-extensions', '--no-mcp', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-script', '--model', 'script',
    '--extension', providerExtension, '--extension', extension,
  ];
  const quoted = [pi, ...args].map(value => `"${String(value).replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
    cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true,
  });
  child.stdout.on('data', chunk => { const text = chunk.toString(); raw += text; term.write(text); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  await waitFor(/offline-script|Script/i, `${phase} Pi TUI ready`);
  await delay(2300);
  stages.push(`${phase}-startup-${width}x${height}`);
}

async function stop() {
  if (child?.pid && child.exitCode === null) {
    try { child.stdin.write('/quit\r'); } catch { /* ignore */ }
    for (let i = 0; i < 60 && child.exitCode === null; i++) await delay(100);
    if (child.exitCode === null) {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      await delay(800);
    }
  }
  const code = child?.exitCode ?? null;
  try { term?.dispose(); } catch { /* ignore */ }
  child = undefined;
  term = undefined;
  return code;
}

try {
  const mainScript = path.join(root, 'main-script.json');
  writeFileSync(mainScript, JSON.stringify([{ text: 'keyboard-ok-1' }]));
  await launch({ sessionId: 'tui-native-main', scriptFile: mainScript, width: 120, height: 40, phase: 'main' });
  assert.equal(countProviderRequests(providerLog), 0, 'startup must not call the provider');

  // Completion menu: current commands present, removed commands absent.
  await send('/forge');
  let screen = await waitFor(t => t.includes('forge'), 'slash completion menu');
  assert(!screen.includes('forge-desktop'), `removed command visible in completion:
${screen}`);
  assert(!screen.includes('swarm-accept'), `removed command visible in completion:
${screen}`);
  assertReadable(screen, 'wide completion');
  stages.push('completion-menu-no-removed-commands');
  assert.equal(countProviderRequests(providerLog), 0, 'completion menu must not call provider');

  // Esc closes completion; the remaining typed text continues into /forge status.
  await send('\u001b');
  await delay(200);
  await send(' status\r');
  screen = await waitFor(t => t.includes('readOnly') || t.includes('"runtime"') || t.includes('"authorization"') || (t.includes('"desktop"') && t.includes('"switches"') && t.includes('"compatibility"')), 'forge status output after Esc');
  assertReadable(screen, 'forge status output');
  assert.equal(countProviderRequests(providerLog), 0, '/forge status must not call provider');
  stages.push('cancel-completion-continue-command');

  // /agents select cancels with Esc and does not block subsequent input.
  await send('/agents\r');
  screen = await waitFor(t => t.includes('Runs') && t.includes('Roles'), 'overview select menu');
  await send('\u001b');
  await waitFor(t => !t.includes('Runs'), 'overview select closed');
  assert.equal(countProviderRequests(providerLog), 0, 'overview cancel must not call provider');
  await send('first keyboard input\r');
  await waitFor('keyboard-ok-1', 'first keyboard input response');
  assert.equal(countProviderRequests(providerLog), 1, 'normal input after Esc should reach the provider once');
  stages.push('cancel-select-continue-input');

  // /quit exits cleanly and no provider call was added.
  const exitCode = await stop();
  assert.equal(exitCode, 0, `main TUI exit ${exitCode}: ${stderr}`);
  assert.equal(countProviderRequests(providerLog), 1, '/quit must not call provider');
  stages.push('clean-quit');

  // Skill completion is discoverable through the same native entry; Esc keeps
  // the prefix so completing the skill command still invokes the expanded skill.
  const skillScript = path.join(root, 'skill-script.json');
  writeFileSync(skillScript, JSON.stringify([{ text: 'skill-ok' }]));
  await launch({ sessionId: 'tui-native-skill', scriptFile: skillScript, width: 120, height: 40, phase: 'skill' });
  await send('/skill');
  screen = await waitFor(t => t.includes('skill:computer-use'), 'skill completion entry');
  assertReadable(screen, 'skill completion');
  await send('\u001b');
  await delay(200);
  await send(':computer-use test\r');
  await waitFor('skill-ok', 'expanded skill prompt response');
  const skillRow = readJsonl(providerLog).at(-1);
  assert.equal(skillRow.skillExpanded, true, 'skill command did not expand computer-use');
  assert.equal(countProviderRequests(providerLog), 2);
  stages.push('skill-completion-expands');
  const skillExit = await stop();
  assert.equal(skillExit, 0, `skill TUI exit ${skillExit}: ${stderr}`);

  // Narrow 60x24 window: completion, command output and input remain readable.
  const narrowScript = path.join(root, 'narrow-script.json');
  writeFileSync(narrowScript, JSON.stringify([{ text: 'keyboard-ok-narrow' }]));
  await launch({ sessionId: 'tui-native-narrow', scriptFile: narrowScript, width: 60, height: 24, phase: 'narrow' });
  await send('/forge');
  screen = await waitFor(t => t.includes('forge'), 'narrow completion menu');
  assert(!screen.includes('forge-desktop') && !screen.includes('swarm-accept'), 'removed commands visible in narrow completion');
  assertReadable(screen, 'narrow completion');
  stages.push('narrow-completion-readable');
  await send('\u001b');
  await delay(200);
  await send(' status\r');
  screen = await waitFor(t => t.includes('Read-only diagnostics') || t.includes('"switches"'), 'narrow forge status');
  assertReadable(screen, 'narrow forge status');
  assert.equal(countProviderRequests(providerLog), 2, 'narrow status must not call provider');
  await send('narrow input\r');
  screen = await waitFor('keyboard-ok-narrow', 'narrow keyboard input response');
  assertReadable(screen, 'narrow response');
  stages.push('narrow-input-continues');
  const narrowExit = await stop();
  assert.equal(narrowExit, 0, `narrow TUI exit ${narrowExit}: ${stderr}`);

  assert.deepEqual(readJsonl(network), [], 'network guard must record zero outbound attempts');
  assert.equal(countProviderRequests(providerLog), 3, 'provider turns match typed inputs and skill expansion only');
  console.log(JSON.stringify({
    versions,
    entry: extension,
    stages,
    widths: { wide: 120, narrow: 60 },
    providerTurns: countProviderRequests(providerLog),
    blockedOutboundAttempts: 0,
    evidence: 'Real Pi TUI keyboard fixture: completion excludes removed commands, Esc cancels completion/select then continues typed input, skill:computer-use is discovered and expands, 60x24 lines stay readable, /quit exits cleanly.',
  }, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    stages,
    screen: term ? (await screenLines().catch(() => [])).join('\n') : '',
    rawTail: raw.slice(-5000),
    stderr,
    network: log(network),
    provider: log(providerLog),
  }, null, 2));
  await stop().catch(() => {});
  throw error;
} finally {
  await stop().catch(() => {});
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}
