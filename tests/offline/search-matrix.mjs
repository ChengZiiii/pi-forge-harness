import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = process.env.PI_FORGE_DIST ? path.resolve(process.env.PI_FORGE_DIST) : path.resolve(here, '../../src/index.ts');
const root = mkdtempSync(path.join(here, '.search-matrix-'));
const logs = p => { try { return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch (e) { if (e.code === 'ENOENT') return []; throw e; } };
try {
  const where = spawnSync('where.exe', ['rg.exe'], { encoding: 'utf8', windowsHide: true });
  assert.equal(where.status, 0, 'ripgrep required for rg matrix');
  const rg = where.stdout.split(/\r?\n/).find(Boolean);
  const results = [];
  const permissionMode = process.env.FORGE_TEST_PERMISSION_MODE ?? 'standard';
  assert(['standard', 'session', 'readOnly', 'yolo'].includes(permissionMode));
  const automatic = permissionMode === 'readOnly' || permissionMode === 'yolo';
  const disconnect = process.argv.includes('--disconnect');
  assert(!disconnect || !automatic);
  for (const engine of ['ripgrep', 'builtin-js']) for (const decision of (disconnect ? [false] : automatic ? [true] : [true, false])) {
    const cell = path.join(root, `${engine}-${decision}`), agent = path.join(cell, 'agent'), work = path.join(cell, 'work'), outside = path.join(cell, 'outside'), bin = path.join(cell, 'bin');
    for (const dir of [cell, agent, work, outside, bin]) mkdirSync(dir);
    writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ permissionMode }));
    writeFileSync(path.join(work, '.hidden.txt'), 'matrix-needle local\n');
    writeFileSync(path.join(outside, 'secret.txt'), 'matrix-needle external\n');
    symlinkSync(outside, path.join(work, 'external'), 'junction');
    if (engine === 'ripgrep') copyFileSync(rg, path.join(bin, 'rg.exe'));
    const network = path.join(cell, 'network.jsonl'), provider = path.join(cell, 'provider.jsonl');
    const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
      PATH: [bin, path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32')].join(path.delimiter), PATHEXT: process.env.PATHEXT,
      HOME: cell, USERPROFILE: cell, APPDATA: cell, LOCALAPPDATA: cell, TEMP: cell, TMP: cell,
      XDG_CONFIG_HOME: cell, XDG_DATA_HOME: cell, XDG_STATE_HOME: cell, XDG_CACHE_HOME: cell,
      PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(cell, 'sessions'), PI_OFFLINE: '1',
      OFFLINE_NETWORK_LOG: network, OFFLINE_PROVIDER_LOG: provider,
      NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
    const probe = path.join(cell, 'reads.jsonl');
    env.SHELL_BENCH_PROBE_LOG = probe;
    env.SHELL_BENCH_WATCH_ROOTS = JSON.stringify([outside]);
    env.SHELL_BENCH_SLOW_READ_MS = '35';
    env.NODE_OPTIONS += ` --require="${path.join(here, 'shell-search-bench-probe.cjs').split(path.sep).join('/')}"`;
    const versions = checkVersions(pi, env, path.join(cell, 'coverage'));
    const args = ['--mode', 'rpc', '--no-session', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'grep,find', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(here, 'search-matrix-provider.js'), '--extension', extension];
    const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
    const records = []; let buffer = '', stderr = '';
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error(`timeout: ${stderr}`)); }, 45000);
      child.on('error', reject); child.stderr.on('data', x => { stderr += x; });
      child.stdout.on('data', x => { buffer += x.toString(); let n; while ((n = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
        try {
          const e = JSON.parse(line);
          records.push(e);
          if (e.type === 'extension_ui_request' && e.method === 'confirm') {
            if (disconnect) child.stdin.end();
            else child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: e.id, confirmed: decision }) + '\n');
          }
          if (e.type === 'agent_settled') child.stdin.end();
        }
        catch (error) { reject(new Error(`invalid RPC ${line}: ${error}`)); }
      }});
      child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`)); });
      child.stdin.write(JSON.stringify({ id: 'prompt', type: 'prompt', message: 'Execute the predefined search fixture.' }) + '\n');
    });
    try {
      assert.equal(records.filter(e => e.type === 'extension_error').length, 0);
      assert(!/failed to load extension|extension path does not exist|extension.*error|extensions? failed/i.test(stderr), stderr);
      assert(records.find(e => e.type === 'response' && e.id === 'prompt')?.success);
      const prompts = records.filter(e => e.type === 'extension_ui_request' && e.method === 'confirm');
      const externalBytes = logs(probe).filter(row => row.kind === 'read' && row.path?.endsWith('secret.txt'))
        .reduce((sum, row) => sum + row.bytes, 0);
      assert.equal(externalBytes, decision ? Buffer.byteLength('matrix-needle external' + String.fromCharCode(10)) : 0);
      if (disconnect) {
        assert.equal(prompts.length, 1);
        assert.match(prompts[0].title, /external/i);
        assert(!JSON.stringify(records).includes('matrix-needle external'));
        assert(!records.some(e => e.type === 'tool_execution_end' && !e.isError));
        assert.equal(logs(provider).length, 1);
        assert.deepEqual(logs(network), []);
        results.push({ engine, permissionMode, externalBytes, slowReadMs: 35, decision: 'disconnect', prompts: 1, streams: 1, outboundAttempts: 0 });
        continue;
      }
      assert.equal(prompts.length, automatic ? 0 : 2); for (const p of prompts) { assert.match(p.title, /external/i); assert(p.message.replaceAll('\\', '/').toLowerCase().includes(outside.replaceAll('\\', '/').toLowerCase()), JSON.stringify(p)); }
      const calls = records.filter(e => e.type === 'tool_execution_end');
      assert.deepEqual(calls.map(e => e.toolName), ['grep', 'find']);
      for (const call of calls) {
        const text = JSON.stringify(call.result);
        if (decision) { assert.equal(call.isError, false); assert.match(text, /secret\.txt/); assert.match(text, /\.hidden\.txt/); assert(text.includes(`forge search: ${call.toolName === 'find' ? 'builtin-js' : engine}`), text); }
        else { assert.equal(call.isError, true); assert.match(text, /external search denied/i); assert(!text.includes('matrix-needle external')); }
      }
      const messages = records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
      assert(messages.length); for (const m of messages) { assert.equal(m.provider, 'offline-script'); assert.equal(m.usage.totalTokens, 0); }
      assert.equal(logs(provider).length, 3); assert.deepEqual(logs(network), []);
      results.push({ engine, permissionMode, externalBytes, slowReadMs: 35, decision: decision ? 'allow' : 'deny', prompts: prompts.length, calls: calls.map(c => ({ tool: c.toolName, error: c.isError })), streams: 3, outboundAttempts: 0, tokens: 0, versions });
    } catch (error) { console.error(JSON.stringify({ engine, decision, records, stderr, network: logs(network), provider: logs(provider) })); throw error; }
  }
  console.log(JSON.stringify(results));
} finally { rmSync(root, { recursive: true, force: true }); }
