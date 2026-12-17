// Probe: run tui-agents flow but dump every incremental output after each keypress
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url)).replace(/\\/g,'/');
const offlineDir = 'C:/Users/Soren/Desktop/AgentWorkCommon/opencode_plugin_dev/pi-forge/tests/offline';
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(offlineDir, '.probe-'));
const agent = path.join(root, 'agent'), work = path.join(root, 'work');
mkdirSync(agent); mkdirSync(work);
const network = path.join(root, 'network.jsonl');
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
  PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
  PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1',
  OFFLINE_NETWORK_LOG: network,
  NODE_OPTIONS: ['network-guard.cjs', 'tui-pipe.cjs'].map(f => `--require="${path.join(offlineDir, f).replaceAll(String.fromCharCode(92), "/")}"`).join(' ') };
const args = ['--no-session', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(offlineDir, 'surface-provider.js'), '--extension', 'C:/Users/Soren/Desktop/AgentWorkCommon/opencode_plugin_dev/pi-forge/src/index.ts'];
const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
let output = '', stderr = '';
child.stdout.on('data', x => { output += x.toString(); });
child.stderr.on('data', x => { stderr += x.toString(); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = s => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '|').replace(/\x1b\]8;;\x07/g, '');
async function waitOrDump(pattern, label, timeout = 12000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (pattern.test(output)) { console.log(`[OK] ${label}`); return true; }
    if (child.exitCode !== null) { console.log(`[EXIT] ${label} code=${child.exitCode} stderr=${stderr.slice(-300)}`); return false; }
    await sleep(100);
  }
  console.log(`[TIMEOUT] ${label}`);
  console.log('--- dump ---');
  console.log(clean(output).slice(-1600).replace(/\|{2,}/g, '|').replace(/\n{2,}/g, '\n'));
  return false;
}
try {
  await waitOrDump(/Trust project folder\?/, 'trust');
  child.stdin.write('\u001b[B\u001b[B\r');
  await waitOrDump(/offline-script|Script/i, 'model pick');
  await sleep(2500);
  output = '';
  child.stdin.write('/agents\r');
  await waitOrDump(/Create new agent/, 'agents menu');
  output=''; child.stdin.write('\\u001b[B\\u001b[B\\r'); await sleep(4000); console.log('AFTER-CREATE:', clean(output).slice(-900));
  output = ''; child.stdin.write('\\u001b[B\\u001b[B\\r'); // Create new agent (3rd entry)
  await waitOrDump(/Choose location/, 'location');
  output = ''; child.stdin.write('\r'); // Project
  await waitOrDump(/Creation method/, 'method');
  output = ''; child.stdin.write('\u001b[B\r'); // Manual
  await waitOrDump(/Agent name/, 'name');
  output = ''; child.stdin.write('offline-agent\r');
  await waitOrDump(/Description/, 'description');
  output = ''; child.stdin.write('offline fixture\r');
  await waitOrDump(/Tools|read-only/, 'tools menu');
  output = ''; child.stdin.write('\u001b[B\u001b[B\r'); // read-only
  await waitOrDump(/Provider/, 'provider menu');
  output = ''; child.stdin.write('\r');
  await waitOrDump(/Model — offline-script/, 'model menu');
  output = ''; child.stdin.write('\r');
  await waitOrDump(/Thinking/, 'thinking menu');
  output = ''; child.stdin.write('\r'); // inherit
  await waitOrDump(/Skills/, 'skills menu', 8000);
  output = ''; child.stdin.write('\r'); // inherit all
  await waitOrDump(/System prompt/, 'system prompt', 8000);
  console.log('ALL-OK');
} finally {
  if (child.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  await sleep(500);
  rmSync(root, { recursive: true, force: true });
}
process.exit(0);
