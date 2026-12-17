import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
import { checkVersions } from './version-check.mjs';

// Stage 7 U02/U03 supplementary fixture: narrow-window rendering, repeated
// keypresses (double-Esc, double-Enter, extra arrows) must not drift the menu
// state machine, an empty .pi/agents directory renders without error, and
// Chinese text renders inside a 60-column window. Zero model calls, zero
// network.
const { Terminal } = xterm;
const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(here, '.u03b-'));
const log = p => { try { return readFileSync(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
let child, raw = '', stderr = '', network, provider;
const COLS = 60, ROWS = 24; // narrow window
const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
const stages = [];

function screenLines() {
  return new Promise(resolve => {
    term.write('', () => {
      const buf = term.buffer.active;
      const lines = [];
      for (let i = 0; i < term.rows; i++) lines.push((buf.getLine(buf.baseY + i)?.translateToString(true) ?? '').replace(/\s+$/, ''));
      resolve(lines);
    });
  });
}
async function screenText() {
  await delay(60);
  return (await screenLines()).join('\n');
}
function send(data) {
  child.stdin.write(data);
  return delay(140);
}
const delay = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(predicate, label, timeout = 20000) {
  const until = Date.now() + timeout;
  let last = '';
  while (Date.now() < until) {
    last = await screenText();
    if (typeof predicate === 'function' ? predicate(last) : typeof predicate === 'string' ? last.includes(predicate) : predicate.test(last)) return last;
    if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode} while waiting for ${label}: ${stderr}`);
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}\n--- screen ---\n${last}`);
}

try {
  const agent = path.join(root, 'agent'), work = path.join(root, 'work');
  mkdirSync(agent); mkdirSync(work);
  // Empty project roles directory: the list must render builtins only.
  mkdirSync(path.join(work, '.pi', 'agents'), { recursive: true });
  network = path.join(root, 'network.jsonl'); provider = path.join(root, 'provider.jsonl');
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
    OFFLINE_NETWORK_LOG: network, OFFLINE_PROVIDER_LOG: provider,
    NODE_OPTIONS: [ 'network-guard.cjs', 'tui-pipe-narrow.cjs' ].map(f => `--require="${path.join(here, f).replaceAll('\\', '/')}"`).join(' ') };
  // tui-pipe.cjs pins 120x40; provide a narrow variant for this fixture.
  writeFileSync(path.join(here, 'tui-pipe-narrow.cjs'), `Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
process.stdout.columns = ${COLS};
process.stdout.rows = ${ROWS};
`);
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = ['--no-session', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(here, 'surface-provider.js'), '--extension', path.resolve(here, '../../src/index.ts')];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  child.stdout.on('data', x => { const t = x.toString(); raw += t; term.write(t); });
  child.stderr.on('data', x => { stderr += x.toString(); });

  await waitFor(/Trust project folder\?/, 'project trust prompt');
  await send('\u001b[B\u001b[B\r');
  await waitFor(/offline-script|Script/i, 'Pi TUI ready');
  await delay(2500);
  stages.push('startup-narrow-window');

  // Empty project roles dir: /forge-pool → list renders builtins, no crash.
  await send('/forge-pool\r');
  await waitFor(/Worker Pool/, 'pool menu on empty dir');
  await send('\r'); // View and edit roles
  let screen = await waitFor(/→\s+general-purpose/, 'role list on empty dir');
  assert.match(screen, /Agent types/, `list title missing on empty dir:\n${screen}`);
  assert.doesNotMatch(screen, /error|Error/, `error text on empty dir:\n${screen}`);
  stages.push('empty-agents-dir-renders');

  // Repeated keys: separate Esc keyframes (a combined "\u001b\u001b" parse as
  // one escape sequence), list → pool menu → prompt, then reopen cleanly.
  await send('\u001b');
  await send('\u001b');
  await waitFor(t => !t.includes('Worker Pool') && !t.includes('Agent types'), 'back at prompt after double-esc', 10000);
  await send('/forge-pool\r');
  await waitFor(/Worker Pool/, 'pool menu after double-esc');
  stages.push('double-esc-recovers');
  await send('\r'); // View and edit roles
  await waitFor(/→\s+general-purpose/, 'role list again');
  // Arrow noise must not move past the row; double-Enter must not corrupt.
  await send('\u001b[A');
  await send('\u001b[A');
  await send('\u001b[B');
  await send('\u001b[B');
  await send('\r');
  await waitFor(/Edit|Eject|Disable|Back/, 'detail via noisy arrows');
  await send('\r');
  await send('\r');
  await delay(600);
  screen = await screenText();
  assert.doesNotMatch(screen, /error|Error/, `error text after double-enter:\n${screen}`);
  await send('\u001b');
  await delay(300);
  await send('\u001b');
  stages.push('repeated-keys-no-drift');

  // Chinese label renders inside the narrow window without corruption.
  writeFileSync(path.join(work, '.pi', 'agents', 'cn-agent.md'), '---\ndescription: 中文窄屏渲染夹具\ntools: read\n---\n窄屏正文。\n');
  await send('/forge-pool\r');
  await waitFor(/Worker Pool/, 'pool menu for narrow chinese');
  await send('\u001b[B\u001b[B\u001b[B\r'); // Reload roles
  await waitFor(/Worker roles reloaded/, 'reload for cn-agent');
  await send('\r'); // View and edit roles
  screen = await waitFor(/cn-agent/, 'list shows cn-agent in narrow window');
  const joined = screen.replace(/\n/g, '');
  assert.ok(/中文窄屏渲染夹具|中文窄屏|渲染夹具/.test(joined), `chinese description not rendered in ${COLS} cols:\n${screen}`);
  assert.doesNotMatch(screen, /\uFFFD/, `replacement char in narrow window:\n${screen}`);
  stages.push('chinese-narrow-window-renders');

  assert.equal(log(network), '', 'network attempt');
  assert.equal(log(provider), '', 'unexpected model invocation');
  stages.push('zero-model-zero-network');
  console.log(JSON.stringify({
    versions, stages, cols: COLS, rows: ROWS,
    evidence: `Supplementary U02/U03 coverage in a ${COLS}x${ROWS} window: empty .pi/agents renders builtin-only list without errors; double-Esc/double-Enter/arrow noise leaves the menu state machine consistent; Chinese description renders with no replacement characters; zero provider calls, zero network.`,
    providerCalls: 0,
    blockedOutboundAttempts: 0,
  }));
} catch (e) {
  console.error(JSON.stringify({ stages, screen: (await screenLines().catch(() => [])).join('\n'), raw: raw.slice(-6000), stderr, network: log(network ?? ''), provider: log(provider ?? '') }));
  throw e;
} finally {
  if (child?.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  try { term.dispose(); } catch {}
  try { rmSync(path.join(here, 'tui-pipe-narrow.cjs'), { force: true }); } catch {}
  rmSync(root, { recursive: true, force: true });
}
