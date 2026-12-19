import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertLoopbackOnly } from './hardened-env.mjs';
import { ForgeLedger, canonicalClaimPath, runIdFor } from '../../src/forge/ledger.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.runtime-faults-'));
const requests = [];
let serverFailure;

const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    const tools = (request.tools || []).map(t => t.function?.name);
    const input = JSON.stringify(request.messages || []);
    const isParent = tools.includes('Agent');
    const hasToolResult = (request.messages || []).some(m => m.role === 'tool');
    let response;
    if (isParent && input.includes('try-dispatch') && !hasToolResult) {
      response = { tool: 'Agent', args: { prompt: 'forbidden-worker-fixture', description: 'fault matrix dispatch', subagent_type: 'Explore', isolated: true, model: 'offline-script/script', run_in_background: true } };
    } else if (isParent && input.includes('ask-desktop-status') && !hasToolResult) {
      response = { tool: 'computer_status', args: {} };
    } else {
      response = { text: 'scripted-parent-done' };
    }
    const id = `fixture-${requests.length}`;
    const delta = response.tool
      ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
      : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    serverFailure = error;
    res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

function writeModels(agentDir) {
  writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
    providers: {
      'offline-script': {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
        models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }],
      },
    },
  }));
}

function baseArgs(sessionId, extra = []) {
  return ['--mode', 'rpc', '--session-id', sessionId, '--offline', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-builtin-tools', '--provider', 'offline-script', '--model', 'script', '--extension', extension, ...extra];
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const children = new Set();
function launch(envInfo, sessionId, extra = []) {
  const args = baseArgs(sessionId, extra);
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
    cwd: envInfo.dir,
    env: envInfo.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: true,
  });
  children.add(child);
  const state = { child, records: [], stderr: '', exit: undefined };
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let n;
    while ((n = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, n).trim();
      buffer = buffer.slice(n + 1);
      if (!line) continue;
      try { state.records.push(JSON.parse(line)); } catch { state.stderr += `\ninvalid RPC: ${line}`; }
    }
  });
  child.stderr.on('data', chunk => { state.stderr += chunk; });
  child.on('error', error => { state.stderr += String(error); });
  child.on('exit', (code, signal) => { state.exit = { code, signal }; children.delete(child); });
  state.send = command => child.stdin.write(JSON.stringify(command) + '\n');
  return state;
}

async function until(test, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (serverFailure) throw serverFailure;
    const value = test();
    if (value) return value;
    await wait(50);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function command(state, id, type) {
  const before = state.records.length;
  state.send({ id, type });
  return until(() => state.records.slice(before).find(e => e.type === 'response' && e.id === id) ?? state.exit, `response ${id}`);
}

async function prompt(state, message) {
  const before = state.records.length;
  state.send({ id: randomUUID(), type: 'prompt', message });
  await until(() => state.records.slice(before).some(e => e.type === 'agent_settled') || state.exit, `agent settled for ${message}`);
  assert(!state.exit, `Pi exited: ${state.stderr}`);
  return state.records.slice(before);
}

async function close(state) {
  if (!state.exit) {
    state.child.stdin.end();
    await until(() => state.exit, 'Pi exit');
  }
  assert.equal(state.exit.code, 0, state.stderr);
}

function kill(state) {
  if (state.child.pid && state.child.exitCode === null) spawnSync('taskkill', ['/pid', String(state.child.pid), '/T', '/F'], { windowsHide: true });
}

const versions = checkVersions(pi, { ...process.env }, path.join(root, 'coverage'));
const modeArg = process.argv.find(a => a.startsWith('--mode='));
const mode = modeArg ? modeArg.slice('--mode='.length) : 'all';
const evidence = { versions, scenarios: {} };
let passed = false;

try {
  // 1. Master switch: zero registrations, zero ledger, zero network.
  if (mode === 'all' || mode === 'switch') {
    const dir = path.join(root, 'switch');
    mkdirSync(dir, { recursive: true });
    const envInfo = createIsolatedEnv(dir, { extra: { PI_FORGE_ENABLED: '0' }, port });
    writeModels(envInfo.agent);
    const before = requests.length;
    const state = launch(envInfo, randomUUID());
    const commands = await command(state, 'commands', 'get_commands');
    const extensionCommands = (commands?.data?.commands ?? []).filter(c => c.source === 'extension');
    assert.equal(extensionCommands.length, 0, `disabled extension registered commands: ${JSON.stringify(extensionCommands)}`);
    assert.equal(existsSync(path.join(envInfo.env.PI_FORGE_DATA_DIR, 'ledger.sqlite')), false, 'disabled extension opened ledger');
    assert.equal(readJsonl(envInfo.networkLog).length, 0, 'disabled extension attempted network');
    assert.equal(requests.length, before, 'disabled extension prompted a model');
    await close(state);
    evidence.scenarios.masterSwitch = { extensionCommands: 0, ledger: false, network: 0 };
  }

  // 2. Desktop disabled: normal Forge loads, but desktop never probes and never creates a lock.
  if (mode === 'all' || mode === 'desktop-off') {
    const dir = path.join(root, 'desktop-off');
    mkdirSync(dir, { recursive: true });
    const envInfo = createIsolatedEnv(dir, {
      extra: { PI_FORGE_DESKTOP_ENABLED: '0', OPENCODE_CUA_DRIVER_CMD: path.join(dir, 'nonexistent-cua-driver.exe') },
      port,
    });
    writeModels(envInfo.agent);
    const sessionId = randomUUID();
    const state = launch(envInfo, sessionId);
    const commands = await command(state, 'commands', 'get_commands');
    const names = (commands?.data?.commands ?? []).filter(c => c.source === 'extension').map(c => c.name);
    assert(!names.includes('forge-desktop') && !names.includes('swarm-accept'), `removed commands still registered: ${JSON.stringify(names)}`);
    const events = await prompt(state, 'ask-desktop-status');
    assert(!events.some(e => e.type === 'extension_error'), JSON.stringify(events));
    const statusEnd = events.find(e => e.type === 'tool_execution_end' && e.toolName === 'computer_status');
    assert(statusEnd, 'computer_status did not run');
    const statusText = JSON.stringify(statusEnd.result ?? statusEnd);
    assert(/disabled|not probed/i.test(statusText), `status did not report disabled/unprobed: ${statusText}`);
    await close(state);
    assert.equal(existsSync(path.join(dir, '.pi', 'forge', 'v1', 'desktop.sqlite')), false, 'desktop lock created while disabled');
    assert.equal(existsSync(path.join(envInfo.env.PI_FORGE_DATA_DIR, 'ledger.sqlite')), true, 'normal Forge did not open ledger');
    const network = assertLoopbackOnly(envInfo.networkLog, port);
    evidence.scenarios.desktopOff = { status: statusText.slice(0, 200), lockExists: false, network: network.length };
  }

  // 3. Durable storage unavailable: runtime degrades without throwing; chat works; dispatch is rejected.
  if (mode === 'all' || mode === 'db-fail') {
    const dir = path.join(root, 'db-fail');
    mkdirSync(dir, { recursive: true });
    const badData = path.join(dir, 'data-root-is-a-file');
    writeFileSync(badData, 'not-a-directory');
    const envInfo = createIsolatedEnv(dir, { extra: { PI_FORGE_DATA_DIR: badData }, port });
    writeModels(envInfo.agent);
    const sessionId = randomUUID();
    const state = launch(envInfo, sessionId);
    const before = requests.length;
    const first = await prompt(state, 'hello-degraded');
    assert(!first.some(e => e.type === 'extension_error'), `session_start threw despite degradation: ${JSON.stringify(first)} ${state.stderr}`);
    assert(requests.length > before, 'chat did not reach scripted provider while degraded');
    const mo = await prompt(state, 'try-dispatch');
    assert(!mo.some(e => e.type === 'extension_error'), `dispatch degraded Pi: ${JSON.stringify(mo)} ${state.stderr}`);
    const toolEnd = mo.find(e => e.type === 'tool_execution_end' && e.toolName === 'Agent');
    assert(toolEnd, `Agent tool did not execute: ${JSON.stringify(mo)}`);
    const errorText = JSON.stringify(toolEnd);
    assert(/Forge runtime not ready|degraded|durable/i.test(errorText), `dispatch was not rejected by runtime gate: ${errorText}`);
    assert(requests.slice(before).every(r => (r.tools || []).some(t => t.function?.name === 'Agent')), 'a child worker request escaped while degraded');
    await close(state);
    assert.equal(existsSync(path.join(badData, 'ledger.sqlite')), false, 'ledger created under invalid data root');
    evidence.scenarios.dbUnavailable = { degradedGracefully: true, dispatchRejected: true, requestsDuringScenario: requests.length - before };
  }

  // 4. Existing owner conflict: never steal control; degrade gracefully; new dispatch rejected; owner/generation unchanged.
  if (mode === 'all' || mode === 'stale-owner') {
    const dir = path.join(root, 'stale-owner');
    mkdirSync(dir, { recursive: true });
    const envInfo = createIsolatedEnv(dir, { port });
    writeModels(envInfo.agent);
    const sessionId = randomUUID();
    const project = canonicalClaimPath(dir);
    const runId = runIdFor(project, sessionId);
    const ledgerPath = path.join(envInfo.env.PI_FORGE_DATA_DIR, 'ledger.sqlite');
    mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const ledger = new ForgeLedger(ledgerPath);
    ledger.openRun({ runId, project, parentSession: sessionId });
    const generation = ledger.acquireControl(runId, 'old-owner-fixture');
    ledger.close();
    const state = launch(envInfo, sessionId);
    await command(state, 'state', 'get_state');
    await wait(300);
    const before = requests.length;
    const mo = await prompt(state, 'try-dispatch');
    assert(!mo.some(e => e.type === 'extension_error'), `owner conflict threw into Pi: ${JSON.stringify(mo)} ${state.stderr}`);
    const toolEnd = mo.find(e => e.type === 'tool_execution_end' && e.toolName === 'Agent');
    assert(toolEnd, 'Agent tool did not execute during owner conflict');
    assert(/Forge runtime not ready|degraded|already controlled/i.test(JSON.stringify(toolEnd)), `dispatch allowed while another owner holds control: ${JSON.stringify(toolEnd)}`);
    assert(requests.slice(before).every(r => (r.tools || []).some(t => t.function?.name === 'Agent')), 'child worker request escaped during owner conflict');
    await close(state);
    const verify = new ForgeLedger(ledgerPath);
    const runs = verify.db.prepare('SELECT run_id, owner, generation FROM runs WHERE run_id=?').get(runId);
    verify.close();
    assert.equal(runs.owner, 'old-owner-fixture', 'new session stole or cleared existing owner');
    assert.equal(Number(runs.generation), generation, 'generation changed during owner conflict');
    evidence.scenarios.ownerConflict = { degradedGracefully: true, dispatchRejected: true, ownerPreserved: true };
  }

  // 5. Normal startup reaches ready and opens durable ledger with single owner.
  if (mode === 'all' || mode === 'normal') {
    const dir = path.join(root, 'normal');
    mkdirSync(dir, { recursive: true });
    const envInfo = createIsolatedEnv(dir, { port });
    writeModels(envInfo.agent);
    const sessionId = randomUUID();
    const state = launch(envInfo, sessionId);
    const events = await prompt(state, 'normal-hello');
    assert(!events.some(e => e.type === 'extension_error'), JSON.stringify(events));
    await close(state);
    const ledgerPath = path.join(envInfo.env.PI_FORGE_DATA_DIR, 'ledger.sqlite');
    assert.equal(existsSync(ledgerPath), true, 'ready runtime did not open ledger');
    const verify = new ForgeLedger(ledgerPath);
    const runs = verify.db.prepare('SELECT run_id, owner, generation FROM runs').all();
    verify.close();
    assert.equal(runs.length, 1);
    assert(runs[0].owner === null, 'clean shutdown did not release own control');
    evidence.scenarios.normal = { ready: true, cleanShutdownReleased: true };
    assertLoopbackOnly(envInfo.networkLog, port);
  }

  assert(!serverFailure, `server failure: ${serverFailure}`);
  passed = true;
  console.log(JSON.stringify({ ...evidence, realInference: 0 }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: String(error), stack: error.stack, root, serverFailure: String(serverFailure || ''), scenarios: evidence.scenarios }, null, 2));
  process.exitCode = 1;
} finally {
  for (const child of children) {
    if (child.pid && child.exitCode === null) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  }
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
}
