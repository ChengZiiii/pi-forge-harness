import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
import { checkVersions } from './version-check.mjs';

// Narrow-window fixture (60x24) for the unified Role Pool and config page:
// an empty project roles directory renders builtin roles without errors,
// repeated keys (double-Esc, noisy arrows, repeated Enter) never drift or
// write, and Chinese descriptions remain readable with no replacement chars.
// Zero model calls, zero network.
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
async function pickOption(substring, label, max = 30) {
  for (let i = 0; i <= max; i++) {
    const lines = await screenLines();
    if (lines.some(line => /^\s*→\s/.test(line) && line.includes(substring))) { await send('\r'); return; }
    await send('\u001b[B');
  }
  throw new Error(`could not select option containing "${substring}" (${label})\n${(await screenLines()).join('\n')}`);
}
async function openPoolViaOverview() {
  await send('/agents\r');
  await waitFor(t => t.includes('Runs') && t.includes('Roles') && t.includes('Workflows') && t.includes('Settings & schedules') && t.includes('Health & diagnostics') && t.includes('Top widget'), 'overview select');
  await pickOption('Roles', 'open roles category');
  await waitFor(t => t.includes('Role Pool (view, edit, create)') && t.includes('Generate agent system…') && t.includes('Back'), 'roles category');
  await pickOption('Role Pool (', 'open Role Pool');
  return waitFor(/Role Pool \(\d+\) — all sources · no search/, 'role pool');
}
async function pickPoolRow(name, label) {
  for (let i = 0; i < 10; i++) await send('\u001b[A');
  for (let i = 0; i < 20; i++) {
    const lines = await screenLines();
    if (lines.some(line => /^\s*→\s/.test(line) && line.includes(name))) { await send('\r'); return; }
    await send('\u001b[B');
  }
  throw new Error(`could not select pool row ${name} (${label})\n${(await screenLines()).join('\n')}`);
}

try {
  const agent = path.join(root, 'agent'), work = path.join(root, 'work');
  mkdirSync(agent); mkdirSync(work);
  const projectRoles = path.join(work, '.pi', 'agents');
  mkdirSync(projectRoles, { recursive: true });
  network = path.join(root, 'network.jsonl'); provider = path.join(root, 'provider.jsonl');
  // tui-pipe.cjs pins 120x40; provide a narrow variant inside the fixture root
  // so concurrent runs never share a shim file in the repository.
  const narrowShim = path.join(root, 'tui-pipe-narrow.cjs');
  writeFileSync(narrowShim, `Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
process.stdout.columns = ${COLS};
process.stdout.rows = ${ROWS};
`);
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
    OFFLINE_NETWORK_LOG: network, OFFLINE_PROVIDER_LOG: provider,
    NODE_OPTIONS: [path.join(here, 'network-guard.cjs'), narrowShim].map(f => `--require="${f.replaceAll('\\', '/')}"`).join(' ') };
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

  // Empty project roles dir: /agents overview -> Role Pool with builtins only.
  let screen = await openPoolViaOverview();
  screen = await waitFor(/Role Pool \(4\) — all sources · no search/, 'role pool on empty dir');
  assert.match(screen, /Analysis/, `pool missing builtin role on empty dir:\n${screen}`);
  assert.match(screen, /general-purpose/, `pool missing general-purpose on empty dir:\n${screen}`);
  assert.doesNotMatch(screen, /error|Error/, `error text on empty dir:\n${screen}`);
  assert.doesNotMatch(screen, /\uFFFD/, `replacement char on empty dir:\n${screen}`);
  stages.push('empty-agents-dir-renders');

  // Repeated keys: separate Esc keyframes (a combined "\u001b\u001b" parses as
  // one escape sequence): pool -> roles category -> overview, then close the
  // overview back to the prompt and reopen cleanly.
  await send('\u001b');
  await send('\u001b');
  await waitFor(t => t.includes('Runs') && t.includes('Top widget') && !/Role Pool \(\d+\) —/.test(t), 'overview after double-esc from pool', 10000);
  await send('\u001b');
  await waitFor(t => !t.includes('Role Pool') && !t.includes('Built-in role') && !t.includes('Top widget'), 'back at prompt after double-esc', 10000);
  screen = await openPoolViaOverview();
  await waitFor(/Role Pool \(4\) — all sources · no search/, 'pool after double-esc');
  stages.push('double-esc-recovers');

  // Arrow noise must not drift into a wrong action; repeated Enter cannot
  // write anything without explicit preview confirmation.
  await send('\u001b[A');
  await send('\u001b[A');
  await send('\u001b[B');
  await send('\u001b[B');
  await send('\r');
  screen = await waitFor(/Built-in role: /, 'builtin detail via noisy arrows');
  assert.match(screen, /Eject into an editable override/, `builtin menu missing eject:\n${screen}`);
  assert.match(screen, /Back/, `builtin menu missing back:\n${screen}`);
  await send('\u001b[B');
  await send('\u001b[B');
  await send('\r');
  await waitFor(/Role Pool \(4\) — all sources · no search/, 'back to pool from builtin menu');
  // Two Enters in a row: the first opens the builtin detail menu, the second
  // selects its default Eject action into the scope chooser. No config is
  // confirmed and no file may appear.
  await send('\r');
  await send('\r');
  screen = await waitFor(/Choose override scope/, 'repeated enter reaches scope chooser without writing');
  assert.doesNotMatch(screen, /error|Error/, `error text after repeated enter:\n${screen}`);
  assert.deepEqual(
    readdirSafe(projectRoles),
    [],
    'repeated Enter without preview confirmation must not create role files',
  );
  // Esc on the scope chooser re-opens the builtin menu (native select cancel);
  // choose Back, then q to return to the prompt.
  await send('\u001b');
  await waitFor(/Built-in role: /, 'builtin menu after cancelling scope chooser');
  await send('\u001b[B');
  await send('\u001b[B');
  await send('\r');
  await waitFor(/Role Pool \(4\) — all sources · no search/, 'pool before q');
  await send('q');
  await waitFor(t => t.includes('Roles') && t.includes('Role Pool (view, edit, create)') && !/Role Pool \(\d+\) —/.test(t), 'roles category after q');
  await send('\u001b');
  await waitFor(t => t.includes('Runs') && t.includes('Top widget'), 'overview after leaving pool');
  await send('\u001b');
  await waitFor(t => !t.includes('Role Pool') && !t.includes('Top widget'), 'prompt after repeated-keys section', 10000);
  stages.push('repeated-keys-no-drift');

  // Write cn-agent while the pool is open, then refresh with `r`.
  screen = await openPoolViaOverview();
  await waitFor(/Role Pool \(4\) — all sources · no search/, 'pool before refresh for cn-agent');
  writeFileSync(path.join(projectRoles, 'cn-agent.md'), '---\ndescription: 中文窄屏渲染夹具\ntools: read\n---\n窄屏正文。\n');
  await send('r');
  screen = await waitFor(/Role Pool \(5\) — all sources · no search/, 'refresh sees cn-agent');
  assert.match(screen, /cn-agent/, `list missing cn-agent in narrow window:\n${screen}`);
  assert.doesNotMatch(screen, /\uFFFD/, `replacement char in narrow list:\n${screen}`);
  await pickPoolRow('cn-agent', 'open cn-agent config');
  screen = await waitFor(/Role configuration — cn-agent/, 'narrow config page for cn-agent');
  const joined = screen.replace(/\n/g, ' ');
  assert.ok(screen.includes('Identity: Description — 中文窄屏渲染夹具'), `chinese description option not visible in ${COLS} cols:\n${screen}`);
  assert.ok(/中文窄屏渲染夹具/.test(joined), `chinese description not readable in ${COLS} cols:\n${screen}`);
  assert.doesNotMatch(screen, /\uFFFD/, `replacement char in narrow config page:\n${screen}`);
  stages.push('chinese-narrow-window-renders');

  // Esc from clean config returns to the pool; q -> roles category -> overview -> prompt.
  await send('\u001b');
  await waitFor(/Role Pool \(5\) — all sources · no search/, 'pool after closing clean config');
  await send('q');
  await waitFor(t => t.includes('Roles') && t.includes('Role Pool (view, edit, create)') && !/Role Pool \(\d+\) —/.test(t), 'roles category after final q');
  await send('\u001b');
  await waitFor(t => t.includes('Runs') && t.includes('Top widget'), 'overview after final pool exit');
  await send('\u001b');
  await waitFor(t => !t.includes('Role Pool') && !t.includes('Top widget'), 'prompt after closing pool');

  assert.equal(log(network), '', 'network attempt');
  assert.equal(log(provider), '', 'unexpected model invocation');
  stages.push('zero-model-zero-network');
  console.log(JSON.stringify({
    versions, stages, cols: COLS, rows: ROWS,
    evidence: `Narrow ${COLS}x${ROWS} Role Pool: empty project dir renders builtin-only pool; double-Esc/arrow noise/repeated Enter keep state and zero writes; Chinese description readable from compact-config page with no replacement characters; zero provider calls, zero network.`,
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

function readdirSafe(dir) {
  try { return existsSync(dir) ? readdirSync(dir) : []; } catch { return []; }
}
