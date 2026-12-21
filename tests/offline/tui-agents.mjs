import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
import { checkVersions } from './version-check.mjs';

// Unified Role Pool + Role Configurator fixture driven through the real Pi TUI
// (xterm screen model, isolated HOME/agent/session/Forge dirs, offline provider,
// network guard). Covers: /agents and /forge-pool entering the same Role Pool,
// manual create through the shared config page (read-only preset, model,
// thinking, prompt), preview Summary/Diff/Full plus confirmation, structured
// receipt and save, existing-role structured edit without Markdown, conflict
// protection against an external writer, search/scope/refresh, and zero model
// calls / zero network.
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
const flat = text => text.replace(/\s+/g, ' ');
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
async function pickOption(substring, label, max = 40) {
  for (let i = 0; i <= max; i++) {
    const lines = await screenLines();
    const cursor = lines.find(line => /^\s*→\s/.test(line) && line.includes(substring));
    if (cursor) { await send('\r'); return cursor; }
    await send('\u001b[B');
  }
  throw new Error(`could not select option containing "${substring}" (${label})\n${(await screenLines()).join('\n')}`);
}
async function openPoolViaOverview() {
  await send('/agents\r');
  let screen = await waitFor(t => t.includes('Runs') && t.includes('Roles') && t.includes('Workflows') && t.includes('Settings & schedules') && t.includes('Health & diagnostics') && t.includes('Top widget'), 'overview select');
  assert.match(flat(screen), /Pi Forge/, `overview title missing Pi Forge:\n${screen}`);
  await pickOption('Roles', 'open roles category');
  await waitFor(t => t.includes('Role Pool (view, edit, create)') && t.includes('Generate agent system…') && t.includes('Back'), 'roles category');
  await pickOption('Role Pool (', 'open Role Pool');
  return waitFor(/Role Pool \(\d+\) — all sources · no search/, 'role pool');
}
async function pickPoolRow(name, label) {
  // Move to the top first so a row above the remembered selection is reachable.
  for (let i = 0; i < 10; i++) await send('\u001b[A');
  for (let i = 0; i < 30; i++) {
    const lines = await screenLines();
    if (lines.some(line => /^\s*→\s/.test(line) && line.includes(name))) {
      await send('\r');
      return;
    }
    await send('\u001b[B');
  }
  throw new Error(`could not select pool row ${name} (${label})\n${(await screenLines()).join('\n')}`);
}
const replaceInput = async (text) => {
  await send('\u0015'); // ctrl+u: delete current input prefill
  await send(text + '\r');
};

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

  // ---- A. /agents overview exposes the unified Role Pool entry ----
  let screen = await openPoolViaOverview();
  let normalized = flat(screen);
  assert.match(normalized, /Role Pool \(4\) — all sources · no search/, `pool count/title unexpected:\n${screen}`);
  assert.match(normalized, /general-purpose/, `pool missing builtin general-purpose:\n${screen}`);
  assert.match(normalized, /Explore/, `pool missing builtin Explore:\n${screen}`);
  assert.match(normalized, /Built-in/, `pool missing scope legend/row:\n${screen}`);
  assert.match(normalized, /legend is not selectable/, `pool missing legend warning:\n${screen}`);
  assert.match(normalized, /↑\/↓ move Enter open n New \/ Search t Source r Refresh q Back/, `pool missing keyboard help:\n${screen}`);
  stages.push('agents-overview-entry-role-pool');

  // q from the pool returns to the roles category; Esc there refreshes the
  // overview; Esc on the overview ends the command. Re-entering through
  // /agents reaches the same Role Pool (the old /forge-pool command is gone).
  await send('q');
  await waitFor(t => t.includes('Roles') && t.includes('Role Pool (view, edit, create)') && !/Role Pool \(\d+\) —/.test(t), 'back to roles category');
  await send('\u001b');
  await waitFor(t => t.includes('Runs') && t.includes('Top widget') && !t.includes('Role Pool ('), 'back to overview');
  await send('\u001b');
  await waitFor(t => !t.includes('Runs') && !t.includes('Top widget') && !t.includes('Role Pool ('), 'prompt after closing /agents overview');
  screen = await openPoolViaOverview();
  normalized = flat(screen);
  assert.match(normalized, /general-purpose/);
  assert.match(normalized, /Explore/);
  assert.match(normalized, /n New \/ Search t Source r Refresh q Back/);
  stages.push('agents-overview-reentry-same-pool');

  // ---- B. Manual creation through the shared Role Configurator ----
  await send('n');
  screen = await waitFor(/Create role — choose scope/, 'create scope select');
  normalized = flat(screen);
  assert.match(normalized, /Project \(\.pi\/agents\/\) — trusted; overrides global/);
  assert.match(normalized, /Global \(/);
  assert.match(normalized, /Back/);
  await pickOption('Project (.pi/agents/)', 'choose project scope');
  await waitFor(/New role name \(required; ASCII portable/, 'manual name input');
  await send('offline-agent\r');
  await waitFor(/Description \(required; colons, #, quotes, Chinese preserved\)/, 'manual description input');
  await send('offline fixture: #safe\r');
  screen = await waitFor(/Role configuration — offline-agent/, 'new role config page');
  normalized = flat(screen);
  assert.match(normalized, /Editing: Project/);
  assert.match(normalized, /Modified: yes/);
  assert.match(normalized, /Selected: not created yet/);
  assert.match(normalized, /Effective: none/);
  assert.match(normalized, /Permissions · Apply Read-only preset \(read, grep; extensions off\)/);
  stages.push('manual-create-config-page');

  await pickOption('Permissions · Apply Read-only preset', 'apply read-only preset');
  screen = await waitFor(t => {
    const n = flat(t);
    return n.includes('Role configuration — offline-agent') && n.includes('Permissions · Tools: read, grep') && n.includes('Permissions · External Extensions: saved none (disabled) → preflight effective none');
  }, 'read-only preset applied');
  stages.push('readonly-preset-applied');

  await pickOption('Model and reasoning · Model', 'open model provider select');
  screen = await waitFor(/Model provider —/, 'model provider select');
  assert.match(flat(screen), /inherit \(parent model\)/);
  await pickOption('offline-script', 'choose offline-script provider');
  screen = await waitFor(/Model — provider offline-script/, 'model select');
  assert.match(flat(screen), /offline-script\/script — available/);
  await pickOption('offline-script/script — available', 'choose offline-script model');
  screen = await waitFor(t => {
    const n = flat(t);
    return n.includes('Role configuration — offline-agent') && n.includes('Model and reasoning · Model: offline-script/script');
  }, 'config page after model selection');
  await pickOption('Model and reasoning · Thinking', 'open thinking select');
  screen = await waitFor(/Thinking level — model offline-script\/script \(available\)/, 'thinking select');
  normalized = flat(screen);
  assert.match(normalized, /off \(disable reasoning\) — supported/, `off must be supported for non-reasoning model:\n${screen}`);
  assert.match(normalized, /Supported by host: off/, 'host-supported thinking note missing');
  assert.doesNotMatch(normalized, /high — unsupported|→ high|\(high\)/, 'unsupported thinking level must not be offered');
  await pickOption('off (disable reasoning) — supported', 'choose off thinking');
  screen = await waitFor(t => {
    const n = flat(t);
    return n.includes('Role configuration — offline-agent') && n.includes('Model and reasoning · Thinking: off');
  }, 'config page after thinking selection');
  stages.push('model-and-thinking-configured');

  await pickOption('Instructions · System prompt', 'open prompt editor');
  await waitFor(/System prompt — offline-agent/, 'prompt editor');
  await send('You are an offline fixture.\r');
  screen = await waitFor(t => flat(t).includes('Role configuration — offline-agent') && flat(t).includes('Modified: yes'), 'config page after prompt edit');
  stages.push('prompt-entered');

  await pickOption('Preview & save', 'open preview');
  screen = await waitFor(/Preview — create offline-agent/, 'create preview');
  normalized = flat(screen);
  assert.match(normalized, /Operation: create/);
  assert.match(normalized, /Role: offline-agent/);
  assert.match(normalized, /Permissions preview: declared read, grep/);
  assert.match(normalized, /Thinking: supported off/);
  assert.match(normalized, /\[\* Summary s\]/);
  await send('f');
  screen = await waitFor(t => t.includes('[* Full content f]') && t.includes('You are an offline fixture.'), 'create preview full content');
  await send('\r'); // Enter confirms when not unverified
  screen = await waitFor(t => {
    const n = flat(t);
    return n.includes('Operation: create') && n.includes('File: saved') && n.includes('Reload: succeeded');
  }, 'create receipt', 15000);
  normalized = flat(screen);
  assert.match(normalized, /Effective source: Project/);
  assert.match(normalized, /Target status: active/);
  assert.match(normalized, /Model status: available/);
  assert.match(normalized, /Back to Role Pool/);
  await pickOption('Back to Role Pool', 'back to pool after create');
  screen = await waitFor(/Role Pool \(5\) — all sources · no search/, 'pool refreshed after create');
  normalized = flat(screen);
  assert.match(normalized, /offline-agent \[Project · enabled · active\]/, `new role row missing:\n${screen}`);
  stages.push('create-preview-receipt-save');

  const rolePath = path.join(work, '.pi', 'agents', 'offline-agent.md');
  assert(existsSync(rolePath), 'role file was not written');
  const created = readFileSync(rolePath, 'utf8');
  assert.match(created, /description: ["']offline fixture: #safe["']/, `description quoting unexpected:\n${created}`);
  assert.match(created, /tools: .*read.*grep|tools: \[.*read.*grep/, `tools missing read/grep:\n${created}`);
  assert.match(created, /extensions: false/);
  assert.match(created, /model: offline-script\/script/);
  assert.match(created, /thinking: off/);
  assert.doesNotMatch(created, /tools: all/);
  assert.match(created, /You are an offline fixture\./);
  assert.equal(existsSync(path.join(work, '.pi', 'agents', '.offline-agent.md.tmp')), false);
  stages.push('created-role-content-verified');

  // ---- C. Structured edit of an existing role (no Markdown editor) ----
  await pickPoolRow('offline-agent', 'open created role');
  screen = await waitFor(/Role configuration — offline-agent/, 'edit config page');
  normalized = flat(screen);
  assert.match(normalized, /Editing: Project/);
  assert.match(normalized, /Modified: no/);
  await pickOption('Identity · Description', 'edit description');
  await waitFor(/Description \(required; colons, #, quotes, Chinese are safe and preserved\)/, 'description input');
  await replaceInput('offline fixture edited: #safe');
  screen = await waitFor(t => {
    const n = flat(t);
    return n.includes('Role configuration — offline-agent') && n.includes('Modified: yes') && n.includes('Identity · Description: offline fixture edited: #safe');
  }, 'config after description edit');
  await pickOption('Instructions · System prompt', 'edit prompt');
  await waitFor(/System prompt — offline-agent/, 'prompt editor edit');
  await replaceInput('You are an edited offline fixture.');
  screen = await waitFor(t => flat(t).includes('Role configuration — offline-agent') && flat(t).includes('Modified: yes'), 'config after prompt edit');
  await pickOption('Preview & save', 'preview structured edit');
  screen = await waitFor(/Preview — edit offline-agent/, 'edit preview');
  assert.match(flat(screen), /Operation: edit/);
  await send('d');
  await waitFor(t => t.includes('[* Diff d]') && t.includes('edited offline fixture'), 'diff tab shows edits');
  await send('f');
  screen = await waitFor(t => t.includes('[* Full content f]') && t.includes('You are an edited offline fixture.'), 'full tab shows content');
  await send('\r');
  screen = await waitFor(t => {
    const n = flat(t);
    return n.includes('Operation: edit') && n.includes('File: saved') && n.includes('Reload: succeeded');
  }, 'edit receipt', 15000);
  normalized = flat(screen);
  assert.match(normalized, /Effective source: Project/);
  assert.match(normalized, /Target status: active/);
  await pickOption('Back to Role Pool', 'back to pool after edit');
  await waitFor(/Role Pool \(5\) — all sources · no search/, 'pool after edit');
  const edited = readFileSync(rolePath, 'utf8');
  assert.match(edited, /description: ["']offline fixture edited: #safe["']/);
  assert.match(edited, /You are an edited offline fixture\./);
  assert.match(edited, /tools: .*read.*grep|tools: \[.*read.*grep/);
  assert.match(edited, /extensions: false/);
  assert.match(edited, /model: offline-script\/script/);
  assert.match(edited, /thinking: off/);
  stages.push('structured-edit-preview-receipt-save');

  // ---- D. External modification during draft is never overwritten ----
  await pickPoolRow('offline-agent', 'open role for conflict');
  await waitFor(/Role configuration — offline-agent/, 'conflict edit config');
  await pickOption('Identity · Description', 'edit local description');
  await waitFor(/Description \(required; colons, #, quotes, Chinese are safe and preserved\)/, 'conflict description input');
  await replaceInput('local draft conflict');
  await waitFor(t => flat(t).includes('Modified: yes') && flat(t).includes('local draft conflict'), 'local draft ready');
  const external = '---\ndescription: external disk change\ntools: read\nmodel: offline-script/script\nthinking: off\nextensions: false\n---\n\nExternal body.\n';
  writeFileSync(rolePath, external);
  await pickOption('Preview & save', 'preview conflict draft');
  await waitFor(/Preview — edit offline-agent/, 'conflict preview');
  await send('\r');
  screen = await waitFor(/Conflict — offline-agent/, 'conflict recovery dialog', 15000);
  normalized = flat(screen);
  assert.match(normalized, /Return to editor/);
  assert.match(normalized, /Reload disk and review my changes/);
  assert.match(normalized, /Manual merge \(base is latest disk\)/);
  assert.match(normalized, /Discard my draft and reload/);
  assert.equal(readFileSync(rolePath, 'utf8'), external, 'conflict recovery must not overwrite disk');
  await pickOption('Discard my draft and reload', 'discard conflict draft');
  await waitFor(/Role Pool \(5\) — all sources · no search/, 'pool after conflict discard');
  assert.equal(readFileSync(rolePath, 'utf8'), external, 'discarded draft must not write');
  await pickPoolRow('offline-agent', 'reopen refreshed copy after conflict');
  screen = await waitFor(/Role configuration — offline-agent/, 'refreshed config page');
  assert.match(flat(screen), /Identity · Description: external disk change/, `refreshed copy must show disk description:\n${screen}`);
  await send('\u001b');
  await waitFor(/Role Pool \(5\) — all sources · no search/, 'pool after refreshed check');
  stages.push('conflict-protected-not-overwritten');

  // ---- E. Search, empty search, source cycling and refresh ----
  await send('/');
  await waitFor(/Search roles by name or description/, 'search input');
  await send('offline\r');
  screen = await waitFor(/Role Pool \(1\) — all sources · search "offline"/, 'filtered pool');
  assert.match(screen, /offline-agent/);
  assert.doesNotMatch(screen, /general-purpose/, 'search must filter builtins');
  await send('/');
  await waitFor(/Search roles by name or description/, 'search input for no-match');
  await replaceInput('nomatchzzz');
  screen = await waitFor(/Role Pool \(0\) — all sources · search "nomatchzzz"/, 'empty search result');
  assert.match(screen, /No roles match "nomatchzzz"\./);
  assert.match(flat(screen), /n New role \/ Search t Change source r Refresh q Back/);
  await send('/');
  await waitFor(/Search roles by name or description/, 'search input for clear');
  await replaceInput('');
  screen = await waitFor(/Role Pool \(5\) — all sources · no search/, 'search cleared');
  await send('t');
  screen = await waitFor(/Role Pool \(1\) — Project · no search/, 'project scope');
  assert.match(screen, /offline-agent/);
  assert.doesNotMatch(screen, /general-purpose/, 'project scope must exclude builtins');
  await send('t');
  screen = await waitFor(/Role Pool \(0\) — Global · no search/, 'global scope empty');
  assert.match(screen, /No roles in this source\./);
  await send('t');
  screen = await waitFor(/Role Pool \(4\) — Built-in · no search/, 'builtin scope');
  assert.match(screen, /general-purpose/);
  assert.doesNotMatch(screen, /offline-agent/);
  await send('t');
  await waitFor(/Role Pool \(5\) — all sources · no search/, 'all scope restored');
  const globalPath = path.join(agent, 'agents', 'global-agent.md');
  mkdirSync(path.dirname(globalPath), { recursive: true });
  writeFileSync(globalPath, '---\ndescription: global refresh row\ntools: read\n---\n\nGlobal body.\n');
  await send('r');
  screen = await waitFor(/Role Pool \(6\) — all sources · no search/, 'refresh sees new global role');
  normalized = flat(screen);
  assert.match(normalized, /global-agent \[Global · enabled · active\]/, `refreshed global row missing:\n${screen}`);
  assert.match(normalized, /global refresh row/);
  stages.push('search-empty-scope-refresh');

  assert.equal(log(network), '', 'network attempt');
  assert.equal(log(provider), '', 'unexpected model invocation');
  stages.push('zero-model-zero-network');
  console.log(JSON.stringify({
    versions, stages,
    evidence: 'Unified Role Pool reached only through the /agents overview -> Roles; manual create via config page with read-only preset, fixed offline model/thinking off, prompt; preview Summary/Diff/Full and receipt; structured edit preserving model/permissions; external conflict protected; search/scope/refresh; zero provider calls, zero network.',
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
