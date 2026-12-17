import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createIsolatedEnv, assertLoopbackOnly, readJsonl } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage4-p01-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const requests = [];
let serverFailure;
const plan = (goal, file, text) => ({ goal, context: 'offline P01 fixture', approach: 'save and verify draft separately from execution', tasks: ['record proof'], risks: 'none', acceptance: ['proof'], checks: [{ kind: 'contains', file, text }] });
const scripts = {
  'P01:A-DRAFT': [
    { tool: 'plan_write', args: { object: 'plan-a', plan: plan('Draft A', 'proof-a.txt', 'proof A') } },
    { tool: 'bash', args: { command: `node -e "require('fs').writeFileSync('unrelated.txt','unrelated ok')"` } },
    { text: 'a-draft-complete' },
  ],
  'P01:B-DRAFT': [
    { tool: 'plan_write', args: { object: 'plan-b', plan: plan('Draft B', 'proof-b.txt', 'proof B') } },
    { text: 'b-draft-complete' },
  ],
  'P01:A-DENY': [
    { tool: 'plan_tick', args: { object: 'plan-a', task: 1 } },
    { tool: 'plan_close', args: { object: 'plan-a', evidence: [{ criterion: 'proof', pass: true, evidence: 'proof-a' }] } },
    { text: 'a-denied-complete' },
  ],
  'P01:B-APPROVE': [
    { tool: 'plan_approve_run', args: { object: 'plan-b' } },
    { tool: 'plan_tick', args: { object: 'plan-b', task: 1 } },
    { tool: 'plan_close', args: { object: 'plan-b', evidence: [{ criterion: 'proof', pass: true, evidence: 'proof-b.txt contains proof B' }] } },
    { text: 'b-approved-complete' },
  ],
  'P01:UNRELATED': [
    { tool: 'bash', args: { command: `node -e "require('fs').writeFileSync('unrelated2.txt','still normal')"` } },
    { text: 'unrelated-complete' },
  ],
  'P01:RELOAD': [
    { tool: 'bash', args: { command: `node -e "require('fs').writeFileSync('reload.txt','normal after reload')"` } },
    { tool: 'plan_tick', args: { object: 'plan-a', task: 1 } },
    { tool: 'plan_show', args: { object: 'plan-a' } },
    { text: 'reload-complete' },
  ],
  'P01:OTHER': [
    { tool: 'bash', args: { command: `node -e "require('fs').writeFileSync('other.txt','other session normal')"` } },
    { tool: 'plan_tick', args: { object: 'plan-a', task: 1 } },
    { text: 'other-complete' },
  ],
};
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST'); assert.equal(req.url, '/v1/chat/completions');
    let body = ''; for await (const part of req) body += part;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(t => t.function?.name);
    const messages = request.messages || [];
    const userText = message => Array.isArray(message?.content) ? message.content.map(part => part.type === 'text' ? part.text : '').join('\n') : String(message?.content ?? '');
    let lastUser = -1;
    for (let index = 0; index < messages.length; index++) if (messages[index].role === 'user') lastUser = index;
    const tag = /P01:[A-Z0-9-]+/.exec(userText(messages[lastUser]))?.[0];
    assert(tag && scripts[tag], `unexpected P01 prompt: ${JSON.stringify(messages[lastUser])}`);
    const assistantCount = messages.slice(lastUser + 1).filter(m => m.role === 'assistant').length;
    const response = scripts[tag][assistantCount] || { text: 'extra-step' };
    requests.push({ tag, tools, step: assistantCount, tool: response.tool || null });
    const id = `fixture-${requests.length}`;
    const delta = response.tool
      ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
      : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) { serverFailure = error; res.writeHead(500); res.end(String(error)); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const fsState = createIsolatedEnv(root, { port });
const agent = fsState.agent, work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
writeFileSync(path.join(work, 'proof-a.txt'), 'proof A\n');
writeFileSync(path.join(work, 'proof-b.txt'), 'proof B\n');
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
const env = fsState.env;
const launched = [];
async function until(test, label, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (serverFailure) throw serverFailure;
    const value = await test();
    if (value) return value;
    await wait(50);
  }
  throw new Error(`timeout waiting for ${label}`);
}
function launch(session) {
  const args = ['--mode', 'rpc', '--session-id', session, '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'bash,plan_write,plan_tick,plan_close,plan_approve_run,plan_show,plan_help', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
  const quoted = [pi, ...args].map(v => `"${v.replaceAll('"', '""')}"`).join(' ');
  const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, windowsVerbatimArguments: true });
  const state = { child, records: [], stderr: '', exit: undefined, confirms: [] }; launched.push(state);
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString(); let n;
    while ((n = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, n).trim(); buffer = buffer.slice(n + 1); if (!line) continue;
      try {
        const event = JSON.parse(line); state.records.push(event);
        if (event.type === 'extension_ui_request' && event.method === 'confirm') {
          state.confirms.push(event);
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, confirmed: true }) + '\n');
        }
      } catch { state.stderr += `\ninvalid RPC: ${line}`; }
    }
  });
  child.stderr.on('data', chunk => { state.stderr += chunk; });
  child.on('error', event => { state.stderr += String(event); });
  child.on('exit', (code, signal) => { state.exit = { code, signal }; });
  state.send = command => child.stdin.write(JSON.stringify(command) + '\n');
  return state;
}
async function prompt(state, text) {
  const before = state.records.length;
  state.send({ id: text, type: 'prompt', message: text });
  await until(() => state.records.slice(before).some(event => event.type === 'agent_settled') || state.exit, `${text} settlement`);
  assert(!state.exit, `Pi exited: ${state.stderr}`);
  assert(!state.records.slice(before).some(event => event.type === 'extension_error'), `extension error: ${JSON.stringify(state.records.filter(event => event.type === 'extension_error'))} ${state.stderr}`);
}
async function close(state) {
  if (state.exit) return;
  state.child.stdin.end();
  await until(() => state.exit, 'Pi exit', 20000);
  assert.equal(state.exit.code, 0, state.stderr);
  assert(!state.records.some(event => event.type === 'extension_error'), state.stderr);
}
const calls = (state, tag) => {
  const results = [];
  let active = false;
  for (const event of state.records) {
    if (event.type === 'message_end' && event.message?.role === 'user') {
      const text = JSON.stringify(event.message.content || '');
      active = text.includes(`P01:${tag}`);
    }
    if (active && event.type === 'tool_execution_end') results.push(event);
  }
  return results;
};
const snapshot = () => {
  const file = path.join(root, 'forge', 'ledger.sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      workflows: db.prepare('SELECT session_id, object_id, state FROM workflows ORDER BY rowid').all().map(row => ({ session: row.session_id, object: row.object_id, state: JSON.parse(row.state) })),
      decisions: db.prepare('SELECT * FROM decisions ORDER BY rowid').all(),
      attempts: db.prepare('SELECT * FROM attempts').all(),
    };
  } finally { db.close(); }
};
try {
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const first = launch('p01-session-1');
  await prompt(first, 'P01:A-DRAFT');
  await prompt(first, 'P01:B-DRAFT');
  await prompt(first, 'P01:A-DENY');
  await prompt(first, 'P01:B-APPROVE');
  await prompt(first, 'P01:UNRELATED');
  assert.equal(first.confirms.length, 1);
  assert.match(JSON.stringify(first.confirms[0]), /Approve and run: plan-b/);
  assert.match(JSON.stringify(first.confirms[0]), /combined approve-and-run/);
  await close(first);
  assert.equal(readFileSync(path.join(work, 'unrelated.txt'), 'utf8'), 'unrelated ok');
  assert.equal(readFileSync(path.join(work, 'unrelated2.txt'), 'utf8'), 'still normal');

  const aDeny = calls(first, 'A-DENY');
  assert.deepEqual(aDeny.map(event => event.toolName), ['plan_tick', 'plan_close']);
  assert(aDeny.every(event => event.isError), `unapproved A must not tick or close: ${JSON.stringify(aDeny)}`);
  assert.match(JSON.stringify(aDeny[0]), /not approved|changed/i);
  const bApprove = calls(first, 'B-APPROVE');
  assert.deepEqual(bApprove.map(event => event.toolName), ['plan_approve_run', 'plan_tick', 'plan_close']);
  assert(bApprove.every(event => !event.isError), `approved B must proceed: ${JSON.stringify(bApprove)}`);
  const mid = snapshot();
  const midA = mid.workflows.find(row => row.object === 'plan-a').state;
  const midB = mid.workflows.find(row => row.object === 'plan-b').state;
  assert.match(midA.plan, /^status: draft/m);
  assert.match(midB.plan, /^status: done/m);
  const approveState = JSON.parse(bApprove[0].result.content[0].text);
  assert(approveState.executionAuthorization);
  assert(approveState.approvedDigest);
  assert.equal(mid.decisions.length, 1);

  const reloaded = launch('p01-session-1');
  await prompt(reloaded, 'P01:RELOAD');
  const reloadCalls = calls(reloaded, 'RELOAD');
  assert.equal(reloadCalls.find(event => event.toolName === 'bash')?.isError, false, 'normal mode survives reload');
  const reloadTick = reloadCalls.find(event => event.toolName === 'plan_tick');
  assert.equal(reloadTick?.isError, true, 'old draft A remains unapproved after reload');
  const shown = reloadCalls.find(event => event.toolName === 'plan_show');
  assert.equal(shown?.isError, false);
  assert.match(JSON.stringify(shown.result), /status: draft/);
  await close(reloaded);
  assert.equal(readFileSync(path.join(work, 'reload.txt'), 'utf8'), 'normal after reload');

  const other = launch('p01-session-2');
  await prompt(other, 'P01:OTHER');
  const otherCalls = calls(other, 'OTHER');
  assert.equal(otherCalls.find(event => event.toolName === 'bash')?.isError, false);
  assert.equal(otherCalls.find(event => event.toolName === 'plan_tick')?.isError, true);
  await close(other);
  assert.equal(readFileSync(path.join(work, 'other.txt'), 'utf8'), 'other session normal');

  const final = snapshot();
  assert.equal(final.workflows.length, 2);
  assert.equal(final.workflows.find(row => row.object === 'plan-a').state.plan.match(/^status: (\w+)/m)[1], 'draft');
  assert.equal(final.workflows.find(row => row.object === 'plan-b').state.plan.match(/^status: (\w+)/m)[1], 'done');
  assert.equal(final.attempts.length, 0);
  assert.equal(final.decisions.length, 1);
  assert.equal(final.decisions[0].consumed, 1);
  const network = readJsonl(fsState.networkLog);
  assertLoopbackOnly(fsState.networkLog, port);
  for (const state of launched) for (const event of state.records.filter(item => item.type === 'message_end' && item.message?.role === 'assistant')) {
    assert.equal(event.message.provider, 'offline-script');
    assert.equal(event.message.usage.totalTokens, 0);
  }
  assert.equal(requests.length, 21, JSON.stringify(requests));
  console.log(JSON.stringify({
    versions,
    drafts: ['plan-a', 'plan-b'],
    unrelatedWrites: ['unrelated.txt', 'unrelated2.txt', 'reload.txt', 'other.txt'],
    aDenied: aDeny.map(event => ({ tool: event.toolName, error: event.isError })),
    bAuthorized: bApprove.map(event => ({ tool: event.toolName, error: event.isError })),
    reloadNormal: true,
    oldDraftStatus: 'draft',
    approvedBStatus: 'done',
    decisions: final.decisions.length,
    attempts: final.attempts.length,
    requests: requests.length,
    outboundAttempts: network.filter(row => row.kind !== 'allowed-loopback').length,
    tokens: 0,
  }));
} catch (error) {
  console.error(JSON.stringify({
    error: String(error),
    stderr: launched.map(state => state.stderr),
    requests,
    calls: launched.map(state => state.records.filter(event => event.type === 'tool_execution_end').map(event => ({ tool: event.toolName, isError: event.isError, result: JSON.stringify(event.result).slice(0, 500) }))),
    extensionErrors: launched.flatMap(state => state.records.filter(event => event.type === 'extension_error')),
    confirms: launched.map(state => state.confirms),
  }));
  throw error;
} finally {
  for (const state of launched) if (state.child.exitCode === null) spawnSync('taskkill', ['/pid', String(state.child.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
