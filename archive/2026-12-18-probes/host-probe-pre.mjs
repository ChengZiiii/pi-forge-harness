// Runs the real Pi 1.10.0 host in RPC mode with scripted provider. No network.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));
const project = path.resolve(here, '../..');
const onlineDir = path.join(project, 'tests/offline');
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(onlineDir, '.host-probe-'));
const work = path.join(root, 'work'), agent = path.join(root, 'agent');
mkdirSync(work); mkdirSync(agent);
const probeLog = path.join(root, 'probe.jsonl');
const network = path.join(root, 'network.jsonl');
writeFileSync(path.join(agent, 'settings.json'), '{}');
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
  PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
  PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1', PROBE_PRE: process.env.PROBE_PRE || 'nextTurn',
  OFFLINE_NETWORK_LOG: network, PROBE_LOG: probeLog,
  NODE_OPTIONS: `--require="${path.join(onlineDir, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const args = ['--mode', 'rpc', '--no-session', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'probe-offline', '--model', 'script', '--extension', path.join(here, 'host-probe-pre-extension.js')];
const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
const records = []; let buffer = '', stderr = '';
const done = new Promise((resolve, reject) => {
  const timer = setTimeout(() => { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error('timeout: ' + stderr)); }, 25000);
  child.on('error', reject); child.stderr.on('data', x => { stderr += x; });
  child.stdout.on('data', x => { buffer += x.toString(); let n; while ((n = buffer.indexOf('\n')) !== -1) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue; try { const ev = JSON.parse(line); records.push(ev); if (ev.type === 'agent_settled') { clearTimeout(timer); child.stdin.end(); resolve(); } } catch (e) { reject(new Error('bad rpc ' + line)); } } });
  child.on('exit', code => { if (!records.some(r => r.type === 'agent_settled')) { clearTimeout(timer); reject(new Error('exit ' + code + ' ' + stderr)); } });
});
try {
  child.stdin.write(JSON.stringify({ id: 'commands', type: 'get_commands' }) + '\n');
  child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Run the scripted probe.' }) + '\n');
  await done;
  await new Promise(r => setTimeout(r, 300));
  const probe = existsSync(probeLog) ? readFileSync(probeLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const outbound = existsSync(network) ? readFileSync(network, 'utf8').trim() : '';
  const commands = records.find(r => r.type === 'response' && r.id === 'commands')?.data?.commands ?? [];
  const summary = {
    pi: process.env.PI_CMD || 'default',
    commandNames: commands.map(c => `${c.name}[${c.source}]`),
    hasAgentCommand: commands.some(c => c.name === 'agent'),
    probe,
    rpcTypes: records.map(r => r.type + (r.message?.role ? ':' + r.message.role : '') + (r.message?.customType ? ':' + r.message.customType : '')),
    blockedOutbound: outbound,
    stderrTail: stderr.slice(-200),
  };
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(r => setTimeout(r, 300));
  rmSync(root, { recursive: true, force: true });
}
