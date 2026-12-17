import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';
const here = path.dirname(fileURLToPath(import.meta.url)), pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(here, '.plan-'));
const read = p => existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
try {
  const agent = path.join(root, 'agent'), work = path.join(root, 'work'); mkdirSync(agent); mkdirSync(work); writeFileSync(path.join(work, 'proof.txt'), 'fixture proof');
  const network = path.join(root, 'network.jsonl'), provider = path.join(root, 'provider.jsonl');
  const env = {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT,
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root,
    XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root,
    PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'),
    PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: network, OFFLINE_PROVIDER_LOG: provider,
    NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"`,
  };
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'bash,plan_write,plan_tick,plan_close', '--provider', 'offline-plan', '--model', 'script', '--extension', path.join(here, 'plan-provider.js'), '--extension', path.resolve(here, '../../src/index.ts')];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const records = []; let buffer = '', stderr = '', stage = 0;
  const send = x => child.stdin.write(JSON.stringify(x) + '\n');
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); reject(new Error(`timeout stage=${stage}: ${stderr}`)); }, 90000);
      child.on('error', reject); child.stderr.on('data', x => stderr += x);
      child.stdout.on('data', x => {
        buffer += x; let n;
        while ((n = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
          try {
            const e = JSON.parse(line); records.push(e);
            if (e.type === 'extension_ui_request' && e.method === 'confirm') send({ type: 'extension_ui_response', id: e.id, confirmed: true });
            // Stage 7.4: /plan run now asks the execution mode via an
            // interactive select before consuming the decision. The fixture
            // answers "solo" — the approved scope in this fixture — so the
            // original regression intent (approve-only never dispatches;
            // approve_run consumes one decision) is unchanged.
            if (e.type === 'extension_ui_request' && e.method === 'select' && /Execution mode for/.test(e.title ?? '')) send({ type: 'extension_ui_response', id: e.id, value: 'solo' });
            if (e.type === 'extension_ui_request' && e.method === 'select' && /Attach Goal supervision/.test(e.title ?? '')) send({ type: 'extension_ui_response', id: e.id, value: 'no goal' });
            if (e.type === 'agent_settled' && stage === 0) { stage = 1; send({ id: 'enter', type: 'prompt', message: '/plan edit plan-test' }); }
            if (e.type === 'response' && e.id === 'enter') { if (!e.success) throw Error(JSON.stringify(e)); stage = 2; send({ id: 'approve', type: 'prompt', message: '/plan approve plan-test' }); }
            if (e.type === 'response' && e.id === 'approve') { if (!e.success) throw Error(JSON.stringify(e)); stage = 3; send({ id: 'early', type: 'prompt', message: '/plan run plan-test' }); }
            if (e.type === 'response' && e.id === 'early') { if (!e.success) throw Error(JSON.stringify(e)); stage = 4; send({ id: 'second', type: 'prompt', message: 'Continue scripted checks while Plan Mode is explicit.' }); }
            if (e.type === 'agent_settled' && stage === 4) { stage = 5; send({ id: 'exit', type: 'prompt', message: '/plan exit' }); }
            if (e.type === 'response' && e.id === 'exit') { if (!e.success) throw Error(JSON.stringify(e)); stage = 6; send({ id: 'run', type: 'prompt', message: '/plan run plan-test' }); }
            if (e.type === 'response' && e.id === 'run') { if (!e.success) throw Error(JSON.stringify(e)); stage = 7; send({ id: 'third', type: 'prompt', message: 'Complete scripted checks after explicit run.' }); }
            if (e.type === 'agent_settled' && stage === 7) { stage = 8; send({ id: 'show', type: 'prompt', message: '/plan show plan-test' }); }
            if (e.type === 'response' && e.id === 'show') { if (!e.success) throw Error(JSON.stringify(e)); stage = 9; child.stdin.end(); }
          } catch (error) { reject(error); }
        }
      });
      child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`)); });
      send({ id: 'first', type: 'prompt', message: 'Save a draft plan fixture in normal mode.' });
    });
    const calls = records.filter(e => e.type === 'tool_execution_end');
    assert.deepEqual(calls.map(e => e.toolName), ['plan_write', 'bash', 'plan_tick', 'plan_close']);
    assert.equal(calls[0].isError, false); assert.equal(calls[1].isError, true); assert.equal(calls[2].isError, false); assert.equal(calls[3].isError, false);
    assert.match(JSON.stringify(calls[3].result), /status: done/); assert(!existsSync(path.join(work, 'blocked.txt')));
    const confirms = records.filter(e => e.type === 'extension_ui_request' && e.method === 'confirm');
    assert(confirms.length >= 4, JSON.stringify(confirms));
    assert.match(JSON.stringify(records), /Exit Plan Mode first/);
    assert.equal(records.filter(e => e.type === 'extension_error').length, 0); assert.deepEqual(read(network), []); assert.equal(read(provider).length, 7);
    for (const e of records.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) { assert.equal(e.message.provider, 'offline-plan'); assert.equal(e.message.usage.totalTokens, 0); }
    console.log(JSON.stringify({ versions, calls: calls.map(e => ({ name: e.toolName, isError: e.isError })), confirms: confirms.length, streams: read(provider).length, blockedOutboundAttempts: 0, tokens: 0 }));
  } catch (e) { console.error(JSON.stringify({ records, stderr, network: read(network), provider: read(provider) })); throw e; }
} finally { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
