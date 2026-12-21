import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
import { checkVersions } from './version-check.mjs';

// U02 edge-case fixture for the unified Role Pool + configurator on the real
// Pi TUI (isolated HOME/agent/session/Forge dirs, offline provider, network
// guard): non-ASCII name rejected with zero writes; preview cancel + discard
// zero writes; Chinese description/prompt persisted and rendered; unknown
// frontmatter fields preserved through structured edit; external conflict is
// not overwritten and the draft returns to the editor; a malformed sibling is
// isolated and does not break save/reload. Zero model calls, zero network.
const { Terminal } = xterm;
const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(here, '.u02-'));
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
    if (lines.some(line => /^\s*→\s/.test(line) && line.includes(substring))) {
      await send('\r');
      return;
    }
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
  const projectRoles = path.join(work, '.pi', 'agents');
  mkdirSync(projectRoles, { recursive: true });
  const rolePath = name => path.join(projectRoles, `${name}.md`);
  writeFileSync(rolePath('extra-agent'), '---\ndescription: has extra fields\ntools: read\nmemory: project\nrun_in_background: true\ncustom_field: keep-me\n---\nExtra-field body.\n');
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
  let screen = await openPoolViaOverview();
  screen = await waitFor(/Role Pool \(5\) — all sources · no search/, 'role pool startup');
  assert.match(flat(screen), /extra-agent/);
  stages.push('startup');

  // ---- A. Non-ASCII role name rejected, zero files written ----
  await send('n');
  await waitFor(/Create role — choose scope/, 'create scope for name rejection');
  await pickOption('Project (.pi/agents/)', 'project scope for name rejection');
  await waitFor(/New role name \(required; ASCII portable/, 'new role name input');
  await send('角色测试\r');
  const rejectedScreen = await waitFor(/New role names must use ASCII letters/, 'non-ASCII name rejection warning', 10000);
  assert.match(rejectedScreen, /New role name \(required; ASCII portable/, 'name input should re-prompt after rejection');
  assert(!existsSync(rolePath('角色测试')), 'rejected name must not create any file');
  assert.deepEqual(readdirSync(projectRoles), ['extra-agent.md'], 'rejected name must not create extra files');
  await send('\u001b'); // cancel the name input -> back to pool
  await waitFor(/Role Pool \(5\) — all sources · no search/, 'pool after name rejection');
  stages.push('non-ascii-name-rejected-zero-writes');

  // ---- B. Cancel at preview then discard config = zero writes ----
  await send('n');
  await waitFor(/Create role — choose scope/, 'create scope for cancel');
  await pickOption('Project (.pi/agents/)', 'project scope for cancel');
  await waitFor(/New role name \(required; ASCII portable/, 'name input for cancel');
  await send('cancel-agent\r');
  await waitFor(/Description \(required; colons/, 'description input for cancel');
  await send('should never persist\r');
  screen = await waitFor(/Role configuration — cancel-agent/, 'config page for cancel');
  assert.match(flat(screen), /Editing: Project/);
  await pickOption('Preview & save', 'preview for cancel');
  await waitFor(/Preview — create cancel-agent/, 'preview before cancel');
  await send('\u001b'); // Esc back to config page
  screen = await waitFor(/Role configuration — cancel-agent/, 'config page after preview cancel');
  await send('\u001b'); // Esc on dirty config -> discard dialog
  screen = await waitFor(/Unsaved changes — default is to keep editing your draft/, 'dirty discard dialog');
  assert.match(flat(screen), /Discard changes \(zero writes, reload later\)/);
  await pickOption('Discard changes (zero writes, reload later)', 'discard draft');
  await waitFor(/Role Pool \(5\) — all sources · no search/, 'pool after cancel/discard');
  assert(!existsSync(rolePath('cancel-agent')), 'cancel/discard must not write the role file');
  assert.deepEqual(readdirSync(projectRoles), ['extra-agent.md'], 'cancel/discard changed the directory');
  stages.push('preview-cancel-discard-zero-writes');

  // ---- C. Chinese description + prompt persist and render ----
  await send('n');
  await waitFor(/Create role — choose scope/, 'create scope for chinese');
  await pickOption('Project (.pi/agents/)', 'project scope for chinese');
  await waitFor(/New role name \(required; ASCII portable/, 'name input for chinese');
  await send('chinese-agent\r');
  await waitFor(/Description \(required; colons/, 'description input for chinese');
  await send('中文描述：离线夹具角色\r');
  screen = await waitFor(/Role configuration — chinese-agent/, 'config page for chinese');
  assert.match(flat(screen), /中文描述：离线夹具角色/);
  assert.doesNotMatch(screen, /\uFFFD/, 'replacement character on chinese config page');
  await pickOption('Instructions · System prompt', 'prompt field for chinese');
  await waitFor(/System prompt — chinese-agent/, 'prompt editor for chinese');
  await replaceInput('你是离线夹具。只返回固定文本。');
  screen = await waitFor(t => flat(t).includes('Role configuration — chinese-agent') && flat(t).includes('Modified: yes'), 'config after chinese prompt');
  assert.doesNotMatch(screen, /\uFFFD/, 'replacement character after chinese prompt');
  await pickOption('Preview & save', 'preview for chinese');
  screen = await waitFor(/Preview — create chinese-agent/, 'preview for chinese');
  await send('f');
  screen = await waitFor(t => /Full content f/.test(t) && t.includes('你是离线夹具。只返回固定文本。'), 'full preview with chinese prompt');
  assert.match(flat(screen), /中文描述：离线夹具角色/, 'chinese description missing in full preview');
  assert.doesNotMatch(screen, /\uFFFD/, 'replacement character in chinese preview');
  await send('\r');
  screen = await waitFor(t => t.includes('Operation: create') && /File: saved/.test(t) && /Reload: succeeded/.test(t), 'chinese receipt');
  let normalized = flat(screen);
  assert.match(normalized, /Effective source: Project/);
  assert.match(normalized, /Target status: active/);
  await pickOption('Back to Role Pool', 'back to pool after chinese save');
  screen = await waitFor(/Role Pool \(6\) — all sources · no search/, 'pool after chinese save');
  normalized = flat(screen);
  assert.match(normalized, /chinese-agent \[Project · enabled · active\]/, `chinese row missing from pool:\n${screen}`);
  assert.match(normalized, /中文描述：离线夹具角色/, 'chinese description not rendered in pool');
  assert.doesNotMatch(screen, /\uFFFD/, 'replacement character in pool');
  const chinese = readFileSync(rolePath('chinese-agent'), 'utf8');
  assert.match(chinese, /description: 中文描述：离线夹具角色/);
  assert.match(chinese, /你是离线夹具。只返回固定文本。/);
  stages.push('chinese-description-prompt-persisted');

  // ---- D. Unknown frontmatter fields preserved across structured edit ----
  await pickPoolRow('extra-agent', 'open extra-agent config');
  screen = await waitFor(/Role configuration — extra-agent/, 'extra-agent config page');
  normalized = flat(screen);
  assert.match(normalized, /Modified: no/);
  assert.match(normalized, /Editing: Project/);
  assert.match(normalized, /Selected: active/);
  await pickOption('Identity · Description', 'extra-agent description field');
  await waitFor(/Description \(required; colons/, 'extra-agent description input');
  await replaceInput('changed extra description');
  screen = await waitFor(t => flat(t).includes('Role configuration — extra-agent') && flat(t).includes('Modified: yes') && flat(t).includes('Identity · Description: changed extra description'), 'extra-agent config after description edit');
  await pickOption('Preview & save', 'extra-agent preview');
  await waitFor(/Preview — edit extra-agent/, 'extra-agent preview page');
  await send('f');
  screen = await waitFor(t => /Full content f/.test(t) && t.includes('Extra-field body.'), 'extra-agent full preview');
  normalized = flat(screen);
  assert.match(normalized, /memory: project/, 'full preview lost memory');
  assert.match(normalized, /run_in_background: true/, 'full preview lost run_in_background');
  assert.match(normalized, /custom_field: keep-me/, 'full preview lost custom_field');
  await send('\r');
  screen = await waitFor(t => t.includes('Operation: edit') && /File: saved/.test(t) && /Reload: succeeded/.test(t), 'extra-agent receipt');
  normalized = flat(screen);
  assert.match(normalized, /Effective source: Project/);
  assert.match(normalized, /Target status: active/);
  await pickOption('Back to Role Pool', 'back to pool after extra edit');
  await waitFor(/Role Pool \(6\) — all sources · no search/, 'pool after extra edit');
  const extra = readFileSync(rolePath('extra-agent'), 'utf8');
  assert.match(extra, /description: changed extra description/);
  assert.match(extra, /memory: project/, 'unknown field memory lost');
  assert.match(extra, /run_in_background: true/, 'unknown field run_in_background lost');
  assert.match(extra, /custom_field: keep-me/, 'unknown field custom_field lost');
  assert.match(extra, /Extra-field body\./);
  assert(!readdirSync(projectRoles).some(f => f.endsWith('.tmp')), 'leftover temp file after edit');
  stages.push('unknown-fields-preserved-through-edit');

  // ---- E. External modification conflict: disk not overwritten, draft stays ----
  await pickPoolRow('chinese-agent', 'open chinese-agent config');
  await waitFor(/Role configuration — chinese-agent/, 'chinese config before conflict');
  await pickOption('Identity · Description', 'chinese description field before conflict');
  await waitFor(/Description \(required; colons/, 'chinese description input before conflict');
  await replaceInput('local draft should not win');
  screen = await waitFor(t => flat(t).includes('Role configuration — chinese-agent') && flat(t).includes('Modified: yes') && flat(t).includes('local draft should not win'), 'chinese config dirty before conflict');
  const external = '---\ndescription: externally updated\ntools: read\n---\nExternal writer won this race.\n';
  writeFileSync(rolePath('chinese-agent'), external);
  await pickOption('Preview & save', 'chinese preview before conflict');
  await waitFor(/Preview — edit chinese-agent/, 'chinese preview before conflict');
  await send('\r');
  screen = await waitFor(/Conflict — chinese-agent/, 'conflict recovery dialog');
  normalized = flat(screen);
  assert.match(normalized, /Return to editor/);
  assert.match(normalized, /Reload disk and review my changes/);
  assert.match(normalized, /Manual merge \(base is latest disk\)/);
  assert.match(normalized, /Discard my draft and reload/);
  assert.equal(readFileSync(rolePath('chinese-agent'), 'utf8'), external, 'conflict dialog itself must not overwrite disk');
  await pickOption('Return to editor', 'return to editor with draft preserved');
  screen = await waitFor(t => flat(t).includes('Role configuration — chinese-agent') && flat(t).includes('Modified: yes') && flat(t).includes('local draft should not win'), 'config with preserved draft after conflict');
  assert.equal(readFileSync(rolePath('chinese-agent'), 'utf8'), external, 'returning to editor must not overwrite disk');
  await send('\u001b'); // dirty exit -> discard draft (zero writes)
  await waitFor(/Unsaved changes — default is to keep editing your draft/, 'dirty dialog after conflict');
  await pickOption('Discard changes (zero writes, reload later)', 'discard after conflict');
  await waitFor(/Role Pool \(6\) — all sources · no search/, 'pool after conflict discard');
  assert.equal(readFileSync(rolePath('chinese-agent'), 'utf8'), external, 'discard must leave external disk version intact');
  stages.push('external-conflict-preserved-not-overwritten');

  // ---- F. Malformed sibling is isolated; save still persists and reloads ----
  const brokenContent = '---\ndescription: broken sibling\ntools: read\nrun_in_background: maybe\n---\nBroken body.\n';
  writeFileSync(rolePath('broken'), brokenContent);
  await send('r');
  screen = await waitFor(/Role Pool \(7\) — all sources · no search/, 'pool refresh sees broken sibling');
  normalized = flat(screen);
  assert.match(normalized, /broken/, 'broken sibling not listed in pool');
  await pickPoolRow('extra-agent', 'open extra-agent for sibling isolation');
  await waitFor(/Role configuration — extra-agent/, 'extra-agent config for sibling isolation');
  await pickOption('Instructions · System prompt', 'extra-agent prompt for sibling isolation');
  await waitFor(/System prompt — extra-agent/, 'extra-agent prompt editor for sibling isolation');
  await replaceInput('Extra-field body. tail edit');
  await waitFor(t => flat(t).includes('Role configuration — extra-agent') && flat(t).includes('Modified: yes'), 'extra-agent config dirty for sibling isolation');
  await pickOption('Preview & save', 'extra-agent preview for sibling isolation');
  await waitFor(/Preview — edit extra-agent/, 'extra-agent preview for sibling isolation');
  await send('\r');
  screen = await waitFor(t => t.includes('Operation: edit') && /File: saved/.test(t) && /Reload: succeeded/.test(t), 'extra-agent receipt with broken sibling');
  normalized = flat(screen);
  assert.match(normalized, /Effective source: Project/);
  assert.match(normalized, /Target status: active/);
  assert.doesNotMatch(normalized, /Reload: failed/, 'broken sibling should be isolated, not fail reload');
  await pickOption('Back to Role Pool', 'back to pool after sibling isolation');
  await waitFor(/Role Pool \(7\) — all sources · no search/, 'pool after sibling isolation save');
  const extraAfter = readFileSync(rolePath('extra-agent'), 'utf8');
  assert.match(extraAfter, /Extra-field body\. tail edit/);
  assert.match(extraAfter, /memory: project/);
  assert.match(extraAfter, /custom_field: keep-me/);
  assert.equal(readFileSync(rolePath('broken'), 'utf8'), brokenContent, 'broken sibling must remain untouched');
  stages.push('malformed-sibling-isolated-save-reload-succeeds');

  assert.equal(log(network), '', 'network attempt');
  assert.equal(log(provider), '', 'unexpected model invocation');
  stages.push('zero-model-zero-network');
  console.log(JSON.stringify({
    versions, stages,
    evidence: 'U02 edge cases on unified Role Pool real TUI: non-ASCII name refused with warning and zero writes; preview cancel + config discard zero writes; Chinese description/prompt persisted, rendered in config/list/preview without replacement chars; unknown frontmatter fields preserved across structured edit; external modification conflict keeps disk and preserves draft without overwrite; malformed sibling isolated from save/reload; zero provider calls, zero network.',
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
