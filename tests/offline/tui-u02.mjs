import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import xterm from '@xterm/headless';
import { checkVersions } from './version-check.mjs';

// Stage 7 U02 fixture: isolated-TUI edge cases from the acceptance table —
// Chinese text in descriptions/prompts, rejected non-ASCII role names,
// cancel-with-zero-writes, external-modification conflict (kept on-disk
// version), unknown frontmatter fields preserved across edit, and reload
// failure reported as a warning. Zero model calls, zero network.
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
const rolePath = name => path.join(root, 'work', '.pi', 'agents', `${name}.md`);
// Return to the Worker Pool menu from wherever the screen is: Esc closes any
// open list/detail/editor one layer at a time, and the menu is only reopened
// via the command line when it is not already showing.
const poolMenu = async label => {
  for (let i = 0; i < 6; i++) {
    const text = await screenText();
    if (text.includes('Worker Pool')) return text;
    await send('\u001b');
    await delay(300);
  }
  // Back at the prompt: reopen via the command.
  await send('/forge-pool\r');
  return waitFor(/Worker Pool/, label);
};
// ctx.ui.select rows have no stable order across reloads, so navigate by
// reading the cursor row (the line containing "→") until it names the target.
const selectRow = async (name, label) => {
  for (let i = 0; i < 12; i++) {
    const lines = await screenLines();
    const cursorRow = lines.findIndex(l => l.includes('→') && l.includes(name));
    if (cursorRow >= 0) { await send('\r'); return; }
    await send('\u001b[B');
  }
  throw new Error(`could not place cursor on ${name} (${label})\n${(await screenLines()).join('\n')}`);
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

  // ---- A. Non-ASCII role name rejected, zero files written ----
  await poolMenu('pool for name rejection');
  await send('\u001b[B\r'); // Create project role
  await waitFor(/Agent name/, 'wizard name for rejection');
  // Chinese name must be refused: SAFE_RESOURCE_NAME allows ASCII only.
  await send('角色测试\r');
  const rejected = await waitFor(t => /must use only letters|Invalid role|Invalid Agent name|Agent name/.test(t) && !/Description/.test(t), 'name rejection notice', 8000);
  assert.match(rejected, /must use only letters/, `expected ASCII-name rejection, got:\n${rejected}`);
  assert(!existsSync(rolePath('角色测试')) && !existsSync(rolePath('角色测试'.replace(/\s/g, ''))), 'rejected name must not create any file');
  // Wizard exits after the warning; verify by reopening cleanly.
  await poolMenu('pool after name rejection');
  stages.push('non-ascii-name-rejected-zero-writes');

  // ---- B. Cancel at preview = zero writes ----
  await send('\u001b[B\r'); // Create project role
  await waitFor(/Agent name/, 'wizard name for cancel');
  await send('cancel-agent\r');
  await waitFor(/Description/, 'wizard description for cancel');
  await send('should never persist\r');
  await waitFor(/read-only/, 'wizard tools for cancel');
  await send('\u001b[B\u001b[B\r'); // read-only preset
  await waitFor(/Provider/, 'wizard provider for cancel');
  await send('\r'); // offline-script
  await waitFor(/Model — offline-script/, 'wizard model for cancel');
  await send('\r'); // script
  await waitFor(/Thinking level/, 'wizard thinking for cancel');
  await send('\r'); // inherit
  await waitFor(/Skills/, 'wizard skills for cancel');
  await send('\r'); // inherit all
  await waitFor(/System prompt/, 'wizard prompt for cancel');
  await send('draft content\r');
  await waitFor(/Preview — confirm before save/, 'wizard preview for cancel');
  // Move to "Cancel (zero writes)" — options are Save / Edit again / Cancel.
  await send('\u001b[B\u001b[B\r');
  await waitFor(/Cancelled; no files were written/, 'cancel confirmation');
  assert(!existsSync(rolePath('cancel-agent')), 'cancel must not write the role file');
  stages.push('preview-cancel-zero-writes');

  // ---- C. Chinese description + prompt persist and render ----
  await poolMenu('pool for chinese role');
  await send('\u001b[B\r');
  await waitFor(/Agent name/, 'wizard name for chinese');
  await send('chinese-agent\r');
  await waitFor(/Description/, 'wizard description for chinese');
  await send('中文描述：离线夹具角色\r');
  await waitFor(/read-only/, 'wizard tools for chinese');
  await send('\u001b[B\u001b[B\r');
  await waitFor(/Provider/, 'wizard provider for chinese');
  await send('\r');
  await waitFor(/Model — offline-script/, 'wizard model for chinese');
  await send('\r');
  await waitFor(/Thinking level/, 'wizard thinking for chinese');
  await send('\r');
  await waitFor(/Skills/, 'wizard skills for chinese');
  await send('\r');
  await waitFor(/System prompt/, 'wizard prompt for chinese');
  await send('你是离线夹具。只返回固定文本。\r');
  await waitFor(/Preview — confirm before save/, 'wizard preview for chinese');
  // The preview title only lists Save/Edit/Cancel options (content scrolled
  // above the fold); U02 asserts the Chinese text survives the round trip via
  // the file check below, so here we only need the menu to exist.
  assert(await screenText().then(t => t.includes('chinese-agent') || t.includes('Preview')), 'preview menu not open');
  await send('\r'); // Save
  const untilC = Date.now() + 10000;
  while (!existsSync(rolePath('chinese-agent')) && Date.now() < untilC) await delay(200);
  assert(existsSync(rolePath('chinese-agent')), 'chinese role file not written');
  const chinese = readFileSync(rolePath('chinese-agent'), 'utf8');
  assert.match(chinese, /description: 中文描述：离线夹具角色/);
  assert.match(chinese, /你是离线夹具/);
  await waitFor(/Worker Pool/, 'wizard returned after chinese save');
  stages.push('chinese-description-prompt-persisted');

  // ---- D. Unknown frontmatter fields preserved across edit ----
  writeFileSync(rolePath('extra-agent'), '---\ndescription: has extra fields\ntools: read\nmemory: project\nrun_in_background: true\ncustom_field: keep-me\n---\nExtra-field body.\n');
  // The wizard left the pool menu open; close it or "/forge-pool" lands in the
  // select filter and its Enter races the menu open (picked the first row).
  await poolMenu('pool for extra fields');
  // extra-agent was written externally; the open list snapshot predates it.
  // Reload roles (4th menu row) so the registry sees the new file.
  await send('\u001b[B\u001b[B\u001b[B\r');
  await waitFor(/Worker roles reloaded/, 'reload roles notice', 10000);
  await send('\r'); // View and edit roles
  await waitFor(/extra-agent/, 'list with extra-agent');
  await selectRow('extra-agent', 'list with extra-agent');
  await waitFor(/Edit|Disable|Delete/, 'detail menu for extra-agent');
  await send('\r'); // Edit
  await waitFor(/Extra-field body/, 'editor shows extra-agent');
  await send('\u0005 appended\r');
  await waitFor(t => /Saved/.test(t) && /reloaded|reload FAILED/.test(t), 'extra-agent save feedback');
  const extra = readFileSync(rolePath('extra-agent'), 'utf8');
  assert.match(extra, /memory: project/, 'unknown field memory lost');
  assert.match(extra, /run_in_background: true/, 'unknown field run_in_background lost');
  assert.match(extra, /custom_field: keep-me/, 'unknown field custom_field lost');
  assert.match(extra, /Extra-field body\.\s+appended/);
  stages.push('unknown-fields-preserved-through-edit');

  // ---- E. External modification during edit: decline keeps on-disk version ----
  await poolMenu('pool for conflict case');
  await send('\r'); // View and edit roles
  await waitFor(/chinese-agent/, 'list for conflict case');
  await selectRow('chinese-agent', 'list for conflict case');
  await waitFor(/Edit|Disable|Delete/, 'detail menu for chinese-agent');
  await send('\r'); // Edit — editor opens with disk content
  await waitFor(/你是离线夹具/, 'editor shows chinese-agent');
  // External writer changes the file while the editor is open.
  writeFileSync(rolePath('chinese-agent'), '---\ndescription: externally updated\ntools: read\n---\nExternal writer won this race.\n');
  await send('\u0005 local edit\r');
  const conflict = await waitFor(/Role changed on disk|Kept the on-disk version|Saved/, 'conflict prompt', 12000);
  if (/Role changed on disk/.test(conflict)) {
    // Decline: "Kept the on-disk version; your edit was not written."
    await send('\u001b[B\r'); // select No
    await waitFor(/Kept the on-disk version/, 'conflict decline notice');
    const onDisk = readFileSync(rolePath('chinese-agent'), 'utf8');
    assert.match(onDisk, /externally updated/, 'decline must keep the external edit');
    assert.doesNotMatch(onDisk, /local edit/, 'decline wrote the local edit anyway');
  } else {
    throw new Error(`conflict prompt not shown; screen:\n${conflict}`);
  }
  stages.push('external-conflict-not-overwritten');

  // ---- F. Reload failure reported as warning, save still true ----
  await poolMenu('pool for reload failure');
  await send('\r'); // View and edit roles
  await waitFor(/extra-agent/, 'list for reload failure');
  await selectRow('extra-agent', 'list for reload failure');
  await waitFor(/Edit|Disable|Delete/, 'detail menu for reload failure');
  await send('\r'); // Edit
  await waitFor(/Extra-field body/, 'editor for reload failure');
  // reloadCustomAgents loads the whole directory, so one broken sibling file
  // makes the reload throw while this edit itself is valid. Save must still
  // persist and the toast must report the failure, not success.
  writeFileSync(rolePath('broken'), '---\ndescription: poisoned sibling\nrun_in_background: maybe\n---\nbody\n');
  await send('\u0005 tail edit\r');
  await waitFor(t => /Saved/.test(t) && /reload FAILED/.test(t), 'reload failure warning', 15000);
  const reloadedFile = readFileSync(rolePath('extra-agent'), 'utf8');
  assert.match(reloadedFile, /tail edit/, 'edit must persist even when reload fails');
  stages.push('reload-failure-reported-as-warning');

  assert.equal(log(network), '', 'network attempt');
  assert.equal(log(provider), '', 'unexpected model invocation');
  stages.push('zero-model-zero-network');
  console.log(JSON.stringify({
    versions, stages,
    evidence: 'U02 edge cases on real TUI: non-ASCII name refused with zero writes; preview cancel zero writes; Chinese description/prompt persisted and rendered; unknown frontmatter fields preserved; external modification conflict keeps on-disk version when declined; invalid-field save reports reload FAILED as warning; zero provider calls, zero network.',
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
