import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(here, '.tui-'));
const log = p => { try { return readFileSync(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
let child;
try {
  const agent = path.join(root, 'agent'), work = path.join(root, 'work');
  mkdirSync(agent); mkdirSync(work);
  const network = path.join(root, 'network.jsonl'), provider = path.join(root, 'provider.jsonl');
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
  let output = '', stderr = '';
  child.stdout.on('data', x => { output += x.toString(); });
  child.stderr.on('data', x => { stderr += x.toString(); });
  const waitFor = async (pattern, timeout = 15000) => {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      if (pattern.test(output)) return;
      if (child.exitCode !== null) throw new Error(`Pi exited ${child.exitCode}`);
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for ${pattern}`);
  };
  try {
    await waitFor(/Trust project folder\?/);
    child.stdin.write('\u001b[B\u001b[B\r');
    await waitFor(/offline-script|Script/i);
    await new Promise(r => setTimeout(r, 3000));
    output = '';
    child.stdin.write('/agents\r');
    await waitFor(/Create new agent/);
    output = ''; child.stdin.write('\u001b[B\u001b[B\r');
    await waitFor(/Choose location/);
    output = ''; child.stdin.write('\r');
    await waitFor(/Creation method/);
    output = ''; child.stdin.write('\u001b[B\r');
    await waitFor(/Agent name \(filename, no spaces\)/);
    output = ''; child.stdin.write('offline-agent\r');
    await waitFor(/Description \(one line\)/);
    output = ''; child.stdin.write('offline fixture\r');
    await waitFor(/read-only/);
    output = ''; child.stdin.write('\u001b[B\u001b[B\r');
    await waitFor(/inherit \(parent model\)/);
    output = ''; child.stdin.write('\r');
    await waitFor(/Thinking level/);
    output = ''; child.stdin.write('\r');
    await waitFor(/System prompt/);
    output = ''; child.stdin.write('You are an offline fixture.\r');
    await waitFor(/Created /);
    const role = readFileSync(path.join(work, '.pi', 'agents', 'offline-agent.md'), 'utf8');
    assert.match(role, /description: offline fixture/);
    assert.match(role, /You are an offline fixture/);
    output = ''; child.stdin.write('/agents\r');
    await waitFor(/Agent types \(5\)/);
    output = ''; child.stdin.write('\r');
    await waitFor(/offline-agent/);
    output = ''; child.stdin.write('\u001b[B'.repeat(4) + '\r');
    await waitFor(/Disable/);
    output = ''; child.stdin.write('\r');
    await waitFor(/Edit offline-agent/);
    output = ''; child.stdin.write('\u0005 edited\r');
    await waitFor(/Updated and reloaded/);
    const editedRole = readFileSync(path.join(work, '.pi', 'agents', 'offline-agent.md'), 'utf8');
    assert.match(editedRole, /offline fixture\.\s+edited/);
    await waitFor(/offline-agent/);
    assert.match(editedRole, /description: offline fixture/);
    assert.equal(log(network), '', 'network attempt');
    assert.equal(log(provider), '', 'unexpected model invocation');
    console.log(JSON.stringify({ versions, evidence: 'Created a project role in /agents, verified saved content and list, edited the role in the built-in editor, and verified the updated file and reload notification.', providerCalls: 0, blockedOutboundAttempts: 0 }));
  } catch (e) {
    console.error(JSON.stringify({ output: output.slice(-20000), stderr, network: log(network), provider: log(provider) }));
    throw e;
  }
} finally {
  if (child?.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  rmSync(root, { recursive: true, force: true });
}
