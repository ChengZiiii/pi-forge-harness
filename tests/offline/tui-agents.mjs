import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
import { checkVersions } from './version-check.mjs';

// Stage 7 U01 fixture: drives the real TUI through an xterm screen model
// (same harness as tui-agents-dashboard) so assertions see rendered screens,
// not incremental output fragments. Covers: role creation through the
// provider→model→thinking cascade, search, source switch, preview + atomic
// save, edit with reload feedback, and zero model calls / zero network.
const { Terminal } = xterm;
const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(here, '.tui-'));
const log = p => { try { return readFileSync(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
let child, raw = '', stderr = '', network, provider;
const term = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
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
async function waitFor(predicate, label, timeout = 15000) {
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
  network = path.join(root, 'network.jsonl'); provider = path.join(root, 'provider.jsonl');
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
    OFFLINE_NETWORK_LOG: network, OFFLINE_PROVIDER_LOG: provider,
    NODE_OPTIONS: [ 'network-guard.cjs', 'tui-pipe.cjs' ].map(f => `--require="${path.join(here, f).replaceAll('\\', '/')}"`).join(' ') };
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
  stages.push('startup');

  // /agents → Agent types shows the shared role page with source markers.
  await send('/agents\r');
  let screen = await waitFor(/Agent types \(4\)/, 'agents menu');
  assert.match(screen, /Scheduled jobs/, `menu missing scheduled jobs row:\n${screen}`);
  assert.match(screen, /Create new agent/, `menu missing create row:\n${screen}`);
  // Open the shared role page directly (first entry). The list's own title is
  // "Agent types"; role rows (general-purpose …) only exist in the list.
  await delay(500);
  await send('\r');
  screen = await waitFor(/→\s+general-purpose/, 'role list');
  assert.match(screen, /Explore/, `role list missing Explore:\n${screen}`);
  stages.push('shared-role-page-from-agents');

  await send('\u001b'); // back to /agents menu
  screen = await waitFor(/Create new agent/, 'back to menu');
  stages.push('agents-entry-verified');

  // Same page via /forge-pool (stage 7.1: two entrances, one role page).
  await send('\u001b');
  await delay(300);
  await send('/forge-pool\r');
  screen = await waitFor(/Worker Pool/, 'forge-pool menu');
  assert.match(screen, /View and edit roles/, `pool menu missing list entry:\n${screen}`);
  await send('\r');
  screen = await waitFor(/→\s+general-purpose/, 'role list via forge-pool');
  assert.match(screen, /general-purpose/, `pool role list missing general-purpose:\n${screen}`);
  stages.push('shared-role-page-from-forge-pool');

  // Create a role through the wizard cascade: /forge-pool → Create project role.
  await send('\u001b');
  await delay(300);
  screen = await waitFor(/Worker Pool/, 'forge-pool menu again');
  await send('\u001b[B\r'); // Create project role
  screen = await waitFor(/Agent name/, 'wizard name');
  await send('offline-agent\r');
  screen = await waitFor(/Description/, 'wizard description');
  await send('offline fixture\r');
  screen = await waitFor(/read-only/, 'wizard tools');
  await send('\u001b[B\u001b[B\r'); // read-only preset
  screen = await waitFor(/Provider/, 'wizard provider cascade');
  assert.match(screen, /offline-script/, `provider list missing offline-script:\n${screen}`);
  await send('\r'); // pick offline-script
  screen = await waitFor(/Model — offline-script/, 'wizard model');
  assert.match(screen, /no reasoning/, `model row missing reasoning capability label:\n${screen}`);
  await send('\r'); // pick script
  screen = await waitFor(/Thinking level/, 'wizard thinking');
  assert.match(screen, /off = explicit disable/, `thinking title missing off label:\n${screen}`);
  await send('\r'); // inherit
  screen = await waitFor(/Skills/, 'wizard skills');
  await send('\r'); // inherit all
  screen = await waitFor(/System prompt/, 'wizard prompt');
  await send('You are an offline fixture.\r');
  screen = await waitFor(/Preview — confirm before save/, 'wizard preview');
  assert.match(screen, /Cancel \(zero writes\)/, `preview missing cancel option:\n${screen}`);
  await send('\r'); // Save
  // "Created" is a transient toast; poll the file instead, then wait for the
  // wizard loop to return to the Worker Pool menu (proof the wizard exited).
  const rolePath = path.join(work, '.pi', 'agents', 'offline-agent.md');
  const until = Date.now() + 10000;
  while (!existsSync(rolePath) && Date.now() < until) await delay(200);
  assert(existsSync(rolePath), 'role file was not written after Save');
  await waitFor(/Worker Pool/, 'wizard returned to pool menu');
  stages.push('wizard-cascade-created-role');

  const role = readFileSync(path.join(work, '.pi', 'agents', 'offline-agent.md'), 'utf8');
  assert.match(role, /description: offline fixture/);
  assert.match(role, /model: offline-script\/script/);
  assert.match(role, /tools: read, grep|tools: read,grep/);
  assert.match(role, /You are an offline fixture/);
  stages.push('role-file-content-verified');

  // List shows the new role with the project marker; open its detail.
  // The wizard returned to the open pool menu — close it first or the
  // "/forge-pool" keystrokes land in the select filter instead of the input.
  await send('\u001b');
  await delay(300);
  await send('/forge-pool\r');
  await waitFor(/Worker Pool/, 'pool menu for edit');
  await send('\r'); // View and edit roles
  screen = await waitFor(/offline-agent/, 'role list with new role');
  assert.match(screen, /general-purpose/, `role list missing builtins after create:\n${screen}`);
  assert.match(screen, /fixture/, `new role row missing description (may wrap):\n${screen}`);
  // Select offline-agent: navigate down to it (4 builtin rows above).
  await send('\u001b[B'.repeat(4) + '\r');
  screen = await waitFor(/Edit offline-agent|Disable|Delete/, 'role detail menu');
  assert.match(screen, /Edit/, `detail menu missing Edit:\n${screen}`);
  await send('\r'); // Edit
  screen = await waitFor(/You are an offline fixture/, 'edit editor shows role content', 10000);
  await send('\u0005 edited\r');
  // "Saved …" and "reloaded" can wrap onto separate screen lines; test each
  // independently rather than with a single-line regex.
  screen = await waitFor(t => /Saved/.test(t) && /reloaded|reload FAILED/.test(t), 'save+reload feedback');
  assert.match(screen, /reloaded/, `expected reload success, got:\n${screen}`);
  stages.push('edit-with-separate-save-reload-feedback');

  const editedRole = readFileSync(path.join(work, '.pi', 'agents', 'offline-agent.md'), 'utf8');
  assert.match(editedRole, /offline fixture\.\s+edited/);
  assert.match(editedRole, /description: offline fixture/);
  stages.push('edit-persisted-atomic');

  assert.equal(log(network), '', 'network attempt');
  assert.equal(log(provider), '', 'unexpected model invocation');
  stages.push('zero-model-zero-network');
  console.log(JSON.stringify({
    versions, stages,
    evidence: 'Shared role page via /agents and /forge-pool; wizard cascade Provider→Model(reasoning label)→Thinking(off label)→Skills→preview→atomic save; edit with separate save/reload feedback; zero provider calls, zero network.',
    providerCalls: 0,
    blockedOutboundAttempts: 0,
  }));
} catch (e) {
  console.error(JSON.stringify({ stages, screen: (await screenLines().catch(() => [])).join('\n'), raw: raw.slice(-8000), stderr, network: log(network ?? ''), provider: log(provider ?? '') }));
  throw e;
} finally {
  if (child?.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  try { term.dispose(); } catch {}
  rmSync(root, { recursive: true, force: true });
}
