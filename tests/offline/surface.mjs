import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(here, '../../src/index.ts');
const root = mkdtempSync(path.join(here, '.surface-'));
const logs = p => { try { return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
try {
  const agent = path.join(root, 'agent'), work = path.join(root, 'work');
  mkdirSync(agent); mkdirSync(work); mkdirSync(path.join(work, '.hidden-dir'));
  writeFileSync(path.join(work, '.hidden-file'), 'surface-needle in hidden file\n');
  writeFileSync(path.join(work, '.hidden-dir', 'inside.txt'), 'surface-needle in hidden directory\n');
  const network = path.join(root, 'network.jsonl'), provider = path.join(root, 'provider.jsonl');
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_OFFLINE: '1',
    OPENCODE_CUA_DRIVER_CMD: path.join(root, 'definitely-missing-driver.exe'), OFFLINE_NETWORK_LOG: network, OFFLINE_PROVIDER_LOG: provider,
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'grep,find,computer_status', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(here, 'surface-provider.js'), '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const records = []; let buffer = '', stderr = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error(`timeout: ${stderr}`)); }, 45000);
    child.on('error', reject); child.stderr.on('data', x => { stderr += x; });
    child.stdout.on('data', x => { buffer += x.toString(); let n; while ((n = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
      try { const e = JSON.parse(line); records.push(e); if (e.type === 'extension_ui_request' && e.method === 'select') child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: e.id, value: 'Back' }) + '\n'); if (e.type === 'agent_settled') child.stdin.end(); }
      catch { reject(new Error(`invalid RPC: ${line}`)); }
    }});
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`)); });
    child.stdin.write(JSON.stringify({ id: 'commands', type: 'get_commands' }) + '\n');
    child.stdin.write(JSON.stringify({ id: 'pool', type: 'prompt', message: '/forge-pool' }) + '\n');
    child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Execute the predefined surface fixture.' }) + '\n');
  });
  try {
    assert.equal(records.filter(e => e.type === 'extension_error').length, 0);
    assert(!/failed to load extension|extension path does not exist|extension.*error|extensions? failed/i.test(stderr), stderr);
    const commands = records.find(e => e.type === 'response' && e.id === 'commands');
    const pool = commands?.data?.commands?.filter(c => c.name === 'forge-pool' && c.source === 'extension');
    assert.equal(pool?.length, 1, 'missing or duplicate /forge-pool');
    assert.equal(path.resolve(pool[0].sourceInfo?.path || '').toLowerCase(), extension.toLowerCase());
    assert(records.some(e => e.type === 'extension_ui_request' && e.method === 'select' && e.title === 'Worker Pool' && e.options.includes('Back')), '/forge-pool did not open its menu');
    assert(records.find(e => e.type === 'response' && e.id === 'pool')?.success, '/forge-pool failed');
    assert(records.find(e => e.type === 'response' && e.id === 'prompt')?.success, 'prompt failed');
    const calls = records.filter(e => e.type === 'tool_execution_end');
    assert.deepEqual(calls.map(e => e.toolName), ['computer_status', 'grep', 'find', 'grep']);
    const text = e => JSON.stringify(e.result);
    assert.equal(calls[0].isError, false);
    // P0-B: without an explicit /forge-desktop enable, status must not probe the
    // driver at all (lazy registration / no side effects on a disabled surface).
    assert.match(text(calls[0]), /desktop is not enabled; not probed/i);
    for (const call of calls.slice(1, 3)) { assert.equal(call.isError, false); assert.match(text(call), /\.hidden-file/); assert.match(text(call), /\.hidden-dir/); assert.match(text(call), /forge search: (ripgrep|builtin-js)/); }
    assert.equal(calls[3].isError, true, `invalid regex must fail: ${text(calls[3])}`); assert.match(text(calls[3]), /regex|regular expression/i);
    const messages = records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
    assert(messages.length); for (const m of messages) { assert.equal(m.provider, 'offline-script'); assert.equal(m.usage.totalTokens, 0); }
    assert.equal(logs(provider).length, 5); assert.deepEqual(logs(network), [], 'outbound attempt blocked');
    console.log(JSON.stringify({ versions, command: '/forge-pool', calls: calls.map(e => ({ name: e.toolName, isError: e.isError, result: e.result })), streams: logs(provider).length, blockedOutboundAttempts: 0, tokens: 0 }));
  } catch (error) { console.error(JSON.stringify({ records, stderr, network: logs(network), provider: logs(provider) })); throw error; }
} finally { rmSync(root, { recursive: true, force: true }); }
