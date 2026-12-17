import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const root = mkdtempSync(path.join(here, '.matrix-'));
const agent = path.join(root, 'agent'), work = path.join(root, 'work'); mkdirSync(agent); mkdirSync(work);
const network = path.join(root, 'network.jsonl');
const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, TEMP: root, TMP: root, XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: path.join(root, 'sessions'), PI_FORGE_DATA_DIR: path.join(root, 'forge'), PI_OFFLINE: '1', OFFLINE_NETWORK_LOG: network, NODE_OPTIONS: `--require="${path.join(here, 'network-guard.cjs').replaceAll('\\', '/')}"` };
const task = { id: 'one', description: 'fixture', dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['proof'], wave: 1 };
const plan = { goal: 'fixture', context: 'offline', approach: 'check', tasks: ['verify'], risks: 'none', acceptance: ['proof'] };
const failures = [];
async function run(hasPlan, mode, goal) {
  const name = `${hasPlan ? 'plan' : 'none'}-${mode}-${goal ? 'goal' : 'no-goal'}`;
  const script = []; if (hasPlan) script.push(['plan_write', { object: name, plan }], null);
  if (mode !== 'solo') script.push([`${mode}_begin`, { object: name, objective: 'fixture', seats: 1, tasks: [task] }]);
  if (goal) script.push(hasPlan || mode !== 'solo' ? ['goal_attach', { object: name, maxTurns: 10, description: 'Verify fixture proof', checks: [{ kind: 'contains', file: 'proof.txt', text: 'fixture' }] }] : ['goal_write', { object: name, maxTurns: 10 }]);
  script.push(null);
  const log = path.join(root, `${name}.jsonl`), events = []; let stderr = '', stage = 0, buffer = '', child;
  const args = ['--mode', 'rpc', '--no-session', '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'matrix-offline', '--model', 'script', '--extension', path.join(here, 'matrix-provider.js'), '--extension', path.resolve(here, '../../src/index.ts')];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env: { ...env, MATRIX_SCRIPT: JSON.stringify(script), MATRIX_LOG: log }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const send = value => child.stdin.write(JSON.stringify(value) + '\n');
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout stage ${stage}`)), 30000);
      child.on('error', reject); child.stderr.on('data', c => stderr += c);
      child.stdout.on('data', c => { buffer += c; let n; while ((n = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue; try { const e = JSON.parse(line); events.push(e);
        if (e.type === 'extension_ui_request' && e.method === 'confirm') send({ type: 'extension_ui_response', id: e.id, confirmed: true });
        if (e.type === 'agent_settled' && stage === 0) { if (hasPlan) { stage = 1; send({ id: 'approve', type: 'prompt', message: `/plan approve ${name}` }); } else { stage = 3; child.stdin.end(); } }
        if (e.type === 'response' && e.id === 'approve') { assert.equal(e.success, true); stage = 2; send({ id: 'continue', type: 'prompt', message: 'Continue fixture.' }); }
        if (e.type === 'agent_settled' && stage === 2) { stage = 3; child.stdin.end(); }
      } catch (error) { reject(error); } } });
      child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`)); });
      send({ id: 'start', type: 'prompt', message: 'Execute fixture.' });
    });
    const calls = events.filter(e => e.type === 'tool_execution_end');
    const expected = script.filter(Boolean).map(x => x[0]);
    assert.deepEqual(calls.map(e => e.toolName), expected);
    assert.deepEqual(calls.filter(e => e.isError).map(e => ({ tool: e.toolName, result: e.result })), []);
    if (goal && (hasPlan || mode !== 'solo')) {
      const attached = calls.find(e => e.toolName === 'goal_attach');
      const state = JSON.parse(attached.result.content.find(c => c.type === 'text').text);
      assert.ok(state.goal?.authorization, 'attached goal lacks authorization and cannot supervise execution');
    }
    assert(!events.some(e => e.type === 'extension_error'));
    for (const e of events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant')) { assert.equal(e.message.provider, 'matrix-offline'); assert.equal(e.message.usage.totalTokens, 0); }
    console.log(JSON.stringify({ case: name, outcome: 'setup-only', calls: calls.map(e => e.toolName), confirmations: events.filter(e => e.type === 'extension_ui_request' && e.method === 'confirm').length }));
  } catch (error) { failures.push(name); console.log(JSON.stringify({ case: name, outcome: 'fail', error: String(error), stderr, events: events.filter(e => ['tool_execution_end', 'extension_error', 'extension_ui_request'].includes(e.type)) })); }
  finally { if (child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); }
}
try {
  console.log(JSON.stringify({ versions: checkVersions(pi, env, path.join(root, 'coverage')) }));
  writeFileSync(path.join(work, 'proof.txt'), 'fixture');
  for (const hasPlan of [false, true]) for (const mode of ['solo', 'crew', 'swarm']) for (const goal of [false, true]) await run(hasPlan, mode, goal);
  const attempts = existsSync(network) ? readFileSync(network, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  console.log(JSON.stringify({ summary: { total: 12, failed: failures, blockedOutboundAttempts: attempts } }));
  if (attempts.length || failures.length) process.exitCode = 1;
} finally { rmSync(root, { recursive: true, force: true }); }
