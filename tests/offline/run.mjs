import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extensions = (process.argv.length > 2 ? process.argv.slice(2) : [path.join(here, '../../src/index.ts')]).map(p => path.resolve(p));
const baseExtension = extensions[0];
const root = mkdtempSync(path.join(here, '.run-'));
const readLog = p => { try { return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
async function run(scenario) {
  const dir = path.join(root, scenario); mkdirSync(dir);
  const agent = path.join(dir, 'agent'); mkdirSync(agent);
  const network = path.join(dir, 'network.jsonl'), provider = path.join(dir, 'provider.jsonl');
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
    PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir,
    TEMP: dir, TMP: dir, XDG_CONFIG_HOME: dir, XDG_DATA_HOME: dir, XDG_STATE_HOME: dir, XDG_CACHE_HOME: dir,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(dir, 'sessions'), PI_OFFLINE: '1',
    OFFLINE_NETWORK_LOG: network, OFFLINE_PROVIDER_LOG: provider, OFFLINE_SCENARIO: scenario,
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
  const versions = checkVersions(pi, env, path.join(dir, 'coverage'));
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(here, 'provider.js'), ...extensions.flatMap(p => ['--extension', p])];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const records = []; let buffer = '', stderr = '', start = 0, settledAt = 0;
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error(`${scenario}: timeout; ${stderr}`)); }, 25000);
    child.on('error', reject); child.stderr.on('data', x => { stderr += x; });
    child.stdout.on('data', x => { buffer += x.toString(); let n; while ((n = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
      let event; try { event = JSON.parse(line); } catch { reject(new Error(`invalid RPC: ${line}`)); return; }
      records.push(event);
      if (event.type === 'agent_settled') { settledAt = Date.now(); child.stdin.end(); }
    }});
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`${scenario}: exit ${code}; ${stderr}`)); });
  });
  start = Date.now();
  child.stdin.write(JSON.stringify({ id: 'commands', type: 'get_commands' }) + '\n');
  child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Execute the predefined fixture.' }) + '\n');
  await done;
  const log = readLog(provider), outgoing = readLog(network);
  try {
    assert.equal(records.filter(e => e.type === 'extension_error').length, 0, 'RPC extension error');
    assert(!/failed to load extension|extension path does not exist|extension.*error|extensions? failed/i.test(stderr), `extension loading error: ${stderr}`);
    const commandResponse = records.find(e => e.type === 'response' && e.id === 'commands');
    assert(commandResponse?.success && Array.isArray(commandResponse.data?.commands), 'get_commands failed');
    const commands = commandResponse.data.commands;
    for (const name of ['agents', 'hooks', 'agents templates']) {
      const matches = commands.filter(c => c.name === name && c.source === 'extension');
      assert.equal(matches.length, 1, `missing or duplicate extension command /${name}: ${JSON.stringify(commands)}`);
      assert.equal(path.resolve(matches[0].sourceInfo?.path || '').toLowerCase(), baseExtension.toLowerCase(), `wrong source for /${name}`);
    }
    assert(records.some(e => e.type === 'response' && e.id === 'prompt' && e.success), 'prompt not accepted');
    assert(records.some(e => e.type === 'agent_settled'), 'no settled event');
    assert.equal(outgoing.length, 0, `blocked outbound attempts: ${JSON.stringify(outgoing)}`);
    const messages = records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
    assert(messages.length, 'no assistant messages');
    for (const m of messages) { assert.equal(m.provider, 'offline-script'); assert.equal(m.usage.totalTokens, 0); }
    if (scenario === 'disconnect') {
      assert(messages.some(m => m.stopReason === 'error' && m.errorMessage?.includes('scripted stream disconnect')));
      assert.equal(log.filter(e => e.event === 'tool').length, 0);
      assert.equal(log.filter(e => e.event === 'stream').length, 1);
    } else {
      assert.deepEqual(log.filter(e => e.event === 'tool').map(e => e.args), [{ value: 'predetermined' }]);
      assert.equal(log.filter(e => e.event === 'stream').length, 2);
      assert(records.some(e => e.type === 'tool_execution_end' && e.toolName === 'offline_probe' && !e.isError));
      assert(messages.some(m => m.content?.some(c => c.text === 'script complete')));
      if (scenario === 'delay') {
        const streams = log.filter(e => e.event === 'stream');
        const tool = log.find(e => e.event === 'tool');
        assert(tool.at - streams[0].at >= 450, 'first scripted delay not observed');
        assert(settledAt - streams[1].at >= 450, 'second scripted delay not observed');
      }
    }
    console.log(JSON.stringify({ scenario, versions, baseExtension, commands: commands.filter(c => ['agents', 'hooks', 'agents templates'].includes(c.name)).map(c => ({ name: c.name, source: c.source, path: c.sourceInfo?.path })), streams: log.filter(e => e.event === 'stream').length, tools: log.filter(e => e.event === 'tool').length, blockedOutboundAttempts: outgoing.length, reportedTokens: messages.reduce((n, m) => n + m.usage.totalTokens, 0), elapsedMs: settledAt - start }));
  } catch (e) { console.error(JSON.stringify({ scenario, records, log, outgoing, stderr })); throw e; }
}
try { for (const scenario of ['tool', 'disconnect', 'delay']) await run(scenario); }
finally { rmSync(root, { recursive: true, force: true }); }
