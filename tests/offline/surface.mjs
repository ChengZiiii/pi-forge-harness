import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';

// Real Pi RPC surface fixture against the TypeScript source entry. It verifies
// the current extension command set (including todo and excluding the removed
// /forge-pool, /forge-desktop and /swarm-accept), navigates /agents -> Roles -> Role Pool through standard
// selects, cancels each layer, and only then sends the business prompt so the
// menu phase is provably zero model calls. The same expectations run against
// the built dist entry in agents-overview-rpc.mjs.
const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(here, '../../src/index.ts');
const root = mkdtempSync(path.join(here, '.surface-'));
const providerLog = path.join(root, 'provider.jsonl');
try {
  const fsState = createIsolatedEnv(root, {
    extra: {
      OFFLINE_PROVIDER_LOG: providerLog,
      OFFLINE_SCENARIO: 'tool',
      OPENCODE_CUA_DRIVER_CMD: path.join(root, 'definitely-missing-driver.exe'),
    },
  });
  const work = path.join(fsState.dir, 'work');
  mkdirSync(work, { recursive: true });
  mkdirSync(path.join(work, '.hidden-dir'));
  writeFileSync(path.join(work, '.hidden-file'), 'surface-needle in hidden file\n');
  writeFileSync(path.join(work, '.hidden-dir', 'inside.txt'), 'surface-needle in hidden directory\n');
  const network = fsState.networkLog;
  const env = fsState.env;
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'grep,find,computer_status', '--provider', 'offline-script', '--model', 'script', '--extension', path.join(here, 'surface-provider.js'), '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const records = [];
  const selects = [];
  const editors = [];
  const answered = new Set();
  let buffer = '', stderr = '', promptSent = false;
  let overviewCount = 0, rolesCount = 0, poolCount = 0;
  let unexpectedSelect = null;
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  const respond = (event, body) => {
    if (answered.has(event.id)) return;
    answered.add(event.id);
    send({ type: 'extension_ui_response', id: event.id, ...body });
  };
  function onEvent(event) {
    if (event.type === 'extension_ui_request' && event.method === 'select') {
      selects.push({ id: event.id, title: event.title, options: [...(event.options ?? [])] });
      if (/^Pi Forge(?: · |\n)/.test(event.title ?? '')) {
        overviewCount++;
        if (overviewCount === 1) {
          assert.deepEqual(event.options, ['Runs', 'Roles', 'Workflows', 'Settings & schedules', 'Health & diagnostics', 'Top widget']);
          assert.equal(event.title.split('\n').length, 3);
          respond(event, { value: 'Roles' });
        } else {
          respond(event, { cancelled: true });
        }
      } else if (/^Roles\n/.test(event.title ?? '')) {
        rolesCount++;
        assert(event.options.includes('Role Pool (view, edit, create)'), `roles category lost Role Pool: ${JSON.stringify(event.options)}`);
        if (rolesCount === 1) respond(event, { value: 'Role Pool (view, edit, create)' });
        else respond(event, { cancelled: true });
      } else if (/^Role Pool \(/.test(event.title ?? '')) {
        poolCount++;
        assert(event.options.some(option => option.includes('general-purpose')), `Role Pool missing builtin general-purpose: ${JSON.stringify(event.options)}`);
        assert(!event.options.some(option => /legend/i.test(option)), 'legend must not be selectable');
        respond(event, { cancelled: true });
      } else if (event.title === 'Runs\nView agents, execution tree, permissions, and steer or stop') {
        respond(event, { cancelled: true });
      } else {
        unexpectedSelect = { title: event.title, options: event.options };
        respond(event, { cancelled: true });
      }
    }
    if (event.type === 'extension_ui_request' && event.method === 'editor') {
      editors.push({ title: event.title, prefill: event.prefill });
      respond(event, { cancelled: true });
    }
    if (event.type === 'agent_settled' && promptSent) child.stdin.end();
  }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error(`timeout: ${stderr}`)); }, 60000);
    child.on('error', reject);
    child.stderr.on('data', x => { stderr += x.toString(); });
    child.stdout.on('data', x => {
      buffer += x.toString();
      let n;
      while ((n = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, n).trim();
        buffer = buffer.slice(n + 1);
        if (!line) continue;
        try {
          const event = JSON.parse(line);
          records.push(event);
          onEvent(event);
          if (event.type === 'response' && event.id === 'agents' && event.success) {
            assert.equal(event.data?.disposition, 'handled');
            assert(!promptSent, 'agents prompt must complete before business prompt');
            assert.equal(selects.length, 5, `unexpected select count: ${JSON.stringify(selects)}`);
            assert.equal(overviewCount, 2);
            assert.equal(rolesCount, 2);
            assert.equal(poolCount, 1);
            assert.equal(unexpectedSelect, null, `unexpected select: ${JSON.stringify(unexpectedSelect)}`);
            promptSent = true;
            send({ id: 'prompt', type: 'prompt', message: 'Execute the predefined surface fixture.' });
          }
          if (event.type === 'response' && event.id === 'commands') {
            assert.equal(event.success, true, `get_commands failed: ${JSON.stringify(event)}`);
            const names = event.data.commands.filter(c => c.source === 'extension').map(c => c.name);
            const expected = ['plan', 'goal', 'crew', 'swarm', 'agents', 'agent', 'hooks', 'forge', 'todos'];
            assert.deepEqual([...names].sort(), [...expected].sort(), `extension commands mismatch: ${JSON.stringify(names)}`);
            assert.equal(new Set(names).size, 9, `duplicate extension commands: ${JSON.stringify(names)}`);
            assert(!names.some(name => ['forge-pool','forge-desktop','swarm-accept'].includes(name) || name.startsWith('forge-pool:') || name.startsWith('todos:')), `removed/duplicate commands: ${JSON.stringify(names)}`);
            for (const command of event.data.commands.filter(c => c.source === 'extension')) {
              assert.equal(path.resolve(command.sourceInfo?.path ?? '').toLowerCase(), extension.toLowerCase(), `command ${command.name} loaded from ${command.sourceInfo?.path}`);
            }
          }
        } catch (error) {
          reject(error);
        }
      }
    });
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`)); });
    send({ id: 'commands', type: 'get_commands' });
    send({ id: 'agents', type: 'prompt', message: '/agents' });
  });
  try {
    assert.equal(records.filter(e => e.type === 'extension_error').length, 0);
    assert(!/failed to load extension|extension path does not exist|extension.*error|extensions? failed/i.test(stderr), stderr);
    assert(records.find(e => e.type === 'response' && e.id === 'prompt')?.success, 'business prompt failed');
    const calls = records.filter(e => e.type === 'tool_execution_end');
    assert.deepEqual(calls.map(e => e.toolName), ['computer_status', 'grep', 'find', 'grep']);
    const text = e => JSON.stringify(e.result);
    assert.equal(calls[0].isError, false);
    // Desktop tools are registered by default; status is inert before the first
    // qualified request and never probes the driver on a read-only status call.
    assert.match(text(calls[0]), /state.{0,12}idle/i);
    assert.match(text(calls[0]), /probed.{0,8}false/i);
    assert.match(text(calls[0]), /Preparation happens on demand|first qualified computer request/i);
    for (const call of calls.slice(1, 3)) { assert.equal(call.isError, false); assert.match(text(call), /\.hidden-file/); assert.match(text(call), /\.hidden-dir/); assert.match(text(call), /forge search: (ripgrep|builtin-js)/); }
    assert.equal(calls[3].isError, true, `invalid regex must fail: ${text(calls[3])}`); assert.match(text(calls[3]), /regex|regular expression/i);
    const messages = records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant').map(e => e.message);
    assert(messages.length); for (const m of messages) { assert.equal(m.provider, 'offline-script'); assert.equal(m.usage.totalTokens, 0); }
    assert.equal(readJsonl(providerLog).length, 5, 'menu phase must not call the provider; business fixture uses 5 turns');
    assert.deepEqual(readJsonl(network), [], 'outbound attempt blocked');
    console.log(JSON.stringify({
      versions,
      entry: extension,
      navigation: { selects: selects.map(s => s.title.split('\n')[0]), overviewCount, rolesCount, poolCount },
      calls: calls.map(e => ({ name: e.toolName, isError: e.isError, result: e.result })),
      streams: readJsonl(providerLog).length,
      blockedOutboundAttempts: 0,
      tokens: 0,
    }));
  } catch (error) { console.error(JSON.stringify({ records, stderr, network: readJsonl(network), provider: readJsonl(providerLog) })); throw error; }
  finally { rmSync(root, { recursive: true, force: true }); }
} catch (error) {
  try { rmSync(root, { recursive: true, force: true }); } catch {}
  throw error;
}
