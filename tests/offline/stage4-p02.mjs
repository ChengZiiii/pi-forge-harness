import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage4-p02-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const probeLog = path.join(root, 'probe.jsonl');
const requests = [];
let serverFailure, bgRelease, bgTagSeen;
const bgReleased = new Promise(resolve => { bgRelease = resolve; });
const bgSeen = new Promise(resolve => { bgTagSeen = resolve; });
let bgId;
const plan = { goal: 'P02 draft', context: 'offline plan mode fixture', approach: 'stay read-only until exit', tasks: ['investigate safely'], risks: 'none', acceptance: ['draft retained'], checks: [{ kind: 'contains', file: 'local.txt', text: 'local-content' }] };
const staticScripts = {
  'P02:DRAFT': [
    { tool: 'plan_write', args: { object: 'plan-test', plan } },
    { tool: 'computer_status', args: {} },
    { text: 'draft-complete' },
  ],
  'P02:BG-START': [
    { tool: 'Agent', args: { prompt: 'P02:BG-CHILD independent background reader', description: 'independent background reader', subagent_type: 'p02-reader', model: 'offline-script/script', run_in_background: true } },
    { text: 'bg-started' },
  ],
  'P02:BLOCKS': [
    { tool: 'read', args: { path: 'local.txt' } },
    { tool: 'bash', args: { command: `node -e "require('fs').writeFileSync('blocked-shell.txt','bad')"` } },
    { tool: 'write', args: { path: 'blocked-write.txt', content: 'bad' } },
    { tool: 'computer_status', args: {} },
    { tool: 'Agent', args: { prompt: 'P02:WRITER-CHILD writable child', description: 'writable child', subagent_type: 'p02-writer', model: 'offline-script/script' } },
    { tool: 'Agent', args: { prompt: 'P02:SCHEDULE-CHILD scheduled child', description: 'scheduled child', subagent_type: 'p02-writer', model: 'offline-script/script', schedule: '+10m' } },
    { text: 'blocks-complete' },
  ],
  'P02:AFTER-RESTART': [
    { tool: 'bash', args: { command: `node -e "require('fs').writeFileSync('restart-blocked.txt','bad')"` } },
    { tool: 'read', args: { path: 'local.txt' } },
    { tool: 'plan_write', args: { object: 'plan-other', plan: { ...plan, goal: 'other draft' } } },
    { tool: 'plan_write', args: { object: 'plan-test', plan: { ...plan, approach: 'still editing the selected draft' } } },
    { text: 'restart-complete' },
  ],
  'P02:OTHER-NORMAL': [
    { tool: 'bash', args: { command: `node -e "require('fs').writeFileSync('other-normal.txt','ok')"` } },
    { tool: 'plan_tick', args: { object: 'plan-test', task: 1 } },
    { text: 'other-complete' },
  ],
  'P02:POST-EXIT': [
    { tool: 'bash', args: { command: `node -e "require('fs').writeFileSync('after-exit.txt','ok')"` } },
    { tool: 'write', args: { path: 'after-exit2.txt', content: 'ok' } },
    { text: 'post-exit-complete' },
  ],
};
const allowedScript = step => [
  { tool: 'Agent', args: { prompt: 'P02:READONLY-CHILD read only investigation', description: 'readonly investigation', subagent_type: 'p02-reader', model: 'offline-script/script' } },
  { tool: 'get_subagent_result', args: { agent_id: bgId } },
  { tool: 'read', args: { path: 'local.txt' } },
  { text: 'allowed-complete' },
][step] || { text: 'allowed-extra' };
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
    const prompt = userText(messages[lastUser]);
    const parent = tools.includes('Agent');
    const allText = JSON.stringify(messages);
    if (!parent && /P02:BG-CHILD/.test(allText)) {
      assert.deepEqual([...tools].sort(), ['read']);
      requests.push({ tag: 'P02:BG-CHILD', parent: false, tools });
      bgTagSeen();
      await bgReleased;
      return sendSse(res, { text: 'bg-child-result' }, requests.length);
    }
    if (!parent && /P02:READONLY-CHILD/.test(allText)) {
      assert.deepEqual([...tools].sort(), ['read']);
      const assistantCount = messages.slice(lastUser + 1).filter(m => m.role === 'assistant').length;
      requests.push({ tag: 'P02:READONLY-CHILD', parent: false, tools, step: assistantCount });
      return sendSse(res, assistantCount === 0 ? { tool: 'read', args: { path: 'local.txt' } } : { text: 'readonly-child-result' }, requests.length);
    }
    if (!parent) throw new Error(`unexpected child request: ${allText.slice(-600)}`);
    const tag = /P02:[A-Z0-9-]+/.exec(prompt)?.[0];
    assert(tag, `unexpected P02 parent prompt: ${prompt}`);
    const assistantCount = messages.slice(lastUser + 1).filter(m => m.role === 'assistant').length;
    const script = tag === 'P02:ALLOWED' ? allowedScript(assistantCount) : (staticScripts[tag] || [])[assistantCount];
    assert(script, `unexpected step ${assistantCount} for ${tag}`);
    const agentSchema = (request.tools || []).find(t => t.function?.name === 'Agent');
    requests.push({ tag, parent: true, tools, step: assistantCount, tool: script.tool || null, scheduleSchema: Boolean(agentSchema?.function?.parameters?.properties?.schedule) });
    return sendSse(res, script, requests.length);
  } catch (error) { serverFailure = error; res.writeHead(500); res.end(String(error)); }
});
function sendSse(res, response, count) {
  const id = `fixture-${count}`;
  const delta = response.tool
    ? { tool_calls: [{ index: 0, id: `call-${count}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
    : { content: response.text };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const fsState = createIsolatedEnv(root, { port });
const agent = fsState.agent, work = path.join(root, 'work');
mkdirSync(work, { recursive: true });
mkdirSync(path.join(agent, 'agents'), { recursive: true });
writeFileSync(path.join(work, 'local.txt'), 'local-content\n');
writeFileSync(path.join(agent, 'agents', 'p02-reader.md'), '---\nname: p02-reader\ndescription: P02 verified read-only role\ntools: read\nextensions: false\nskills: false\n---\nRead local.txt and return the scripted result.\n');
writeFileSync(path.join(agent, 'agents', 'p02-writer.md'), '---\nname: p02-writer\ndescription: P02 writable role\ntools: read,write\nextensions: false\nskills: false\n---\nWrite files only when authorized.\n');
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: 4 }));
const probeExtension = path.join(root, 'p02-probe.mjs');
writeFileSync(probeExtension, `import { appendFileSync } from 'node:fs';
export default function(pi) {
  const log = entry => appendFileSync(process.env.P02_PROBE_LOG, JSON.stringify(entry) + '\\n');
  pi.registerCommand('p02-revoke', { description: 'revoke a tool', handler: async (args, ctx) => {
    const name = String(args || '').trim();
    const active = pi.getActiveTools();
    pi.setActiveTools(active.filter(item => item !== name));
    log({ cmd: 'revoke', name, active: pi.getActiveTools() });
    ctx.ui.notify(JSON.stringify({ revoked: name, active: pi.getActiveTools() }), 'info');
  }});
  pi.registerCommand('p02-tools', { description: 'record active tools', handler: async (_args, ctx) => {
    const active = pi.getActiveTools();
    log({ cmd: 'tools', active });
    ctx.ui.notify(JSON.stringify({ active }), 'info');
  }});
  pi.registerCommand('p02-rpc', { description: 'attempt cross-extension rpc spawn', handler: async (_args, ctx) => {
    const api = globalThis[Symbol.for('pi-subagents:api')];
    let result;
    try {
      const spawned = await api.rpc.spawn({ type: 'p02-writer', prompt: 'P02:RPC-CHILD forbidden rpc', options: { description: 'rpc probe' } });
      result = { ok: true, id: spawned.id };
    } catch (error) {
      result = { ok: false, error: String(error?.message || error) };
    }
    log({ cmd: 'rpc', ...result });
    ctx.ui.notify(JSON.stringify(result), 'info');
  }});
}
`);
const env = { ...fsState.env, P02_PROBE_LOG: probeLog };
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
  const args = ['--mode', 'rpc', '--session-id', session, '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'read,write,edit,bash,plan_write,plan_tick,plan_close,plan_approve,plan_approve_run,plan_run,plan_edit,plan_exit,plan_show,plan_help,Agent,get_subagent_result,steer_subagent,computer_status', '--provider', 'offline-script', '--model', 'script', '--extension', extension, '--extension', probeExtension];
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
async function command(state, text) {
  const before = state.records.length;
  state.send({ id: text, type: 'prompt', message: text });
  const response = await until(() => state.records.slice(before).find(event => event.type === 'response' && event.id === text) || state.exit, `${text} response`);
  assert(!state.exit, `Pi exited during ${text}: ${state.stderr}`);
  assert.equal(response.success, true, `command failed ${text}: ${JSON.stringify(response)}`);
  await wait(100);
}
async function close(state) {
  if (state.exit) return;
  state.child.stdin.end();
  await until(() => state.exit, 'Pi exit', 20000);
  assert.equal(state.exit.code, 0, state.stderr);
  assert(!state.records.some(event => event.type === 'extension_error'), state.stderr);
}
function callsFor(state, tag) {
  const results = [];
  let active = false;
  for (const event of state.records) {
    if (event.type === 'message_end' && event.message?.role === 'user') active = JSON.stringify(event.message.content || '').includes(tag);
    if (active && event.type === 'tool_execution_end') results.push(event);
  }
  return results;
}
const textOf = event => (event?.result?.content || []).map(part => part.text ?? '').join('\n') || JSON.stringify(event?.result || '');
const plainOf = textOf;
function snapshot() {
  const file = path.join(root, 'forge', 'ledger.sqlite');
  if (!existsSync(file)) return { workflows: [], attempts: [], receipts: [], modes: [] };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      workflows: db.prepare('SELECT session_id, object_id, state FROM workflows ORDER BY rowid').all().map(row => ({ session: row.session_id, object: row.object_id, state: JSON.parse(row.state) })),
      attempts: db.prepare('SELECT * FROM attempts ORDER BY rowid').all(),
      receipts: db.prepare('SELECT * FROM receipts ORDER BY rowid').all(),
      modes: db.prepare('SELECT * FROM session_modes ORDER BY rowid').all(),
    };
  } finally { db.close(); }
}
try {
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const first = launch('p02-session-1');
  await prompt(first, 'P02:DRAFT');
  const draftCalls = callsFor(first, 'P02:DRAFT');
  assert.deepEqual(draftCalls.map(event => event.toolName), ['plan_write', 'computer_status']);
  assert(draftCalls.every(event => !event.isError), `normal mode draft/desktop status must work: ${JSON.stringify(draftCalls)}`);
  assert.match(plainOf(draftCalls[1]), /"ready": false/);
  await prompt(first, 'P02:BG-START');
  const bgCalls = callsFor(first, 'P02:BG-START');
  assert.equal(bgCalls[0]?.toolName, 'Agent'); assert.equal(bgCalls[0]?.isError, false, textOf(bgCalls[0] || {}));
  bgId = /Agent ID: ([^\s]+)/.exec(textOf(bgCalls[0]))?.[1];
  assert(bgId, `missing background agent id: ${textOf(bgCalls[0])}`);
  await bgSeen;
  await command(first, '/p02-revoke edit');
  const probeAfterRevoke = readJsonl(probeLog).find(row => row.cmd === 'revoke');
  assert(probeAfterRevoke && !probeAfterRevoke.active.includes('edit'));
  await command(first, '/plan edit plan-test');
  const enterConfirm = first.confirms.find(event => /Enter Plan Mode/.test(String(event.title)));
  assert(enterConfirm, JSON.stringify(first.confirms));
  assert.match(enterConfirm.message, /Independent in-flight tasks: 1/);
  assert.match(enterConfirm.message, /NOT cancelled/);
  assert.match(enterConfirm.message, /\/plan exit/);

  const beforeBlocks = requests.length;
  await prompt(first, 'P02:BLOCKS');
  const blockCalls = callsFor(first, 'P02:BLOCKS');
  assert.deepEqual(blockCalls.map(event => event.toolName), ['read', 'bash', 'write', 'computer_status', 'Agent', 'Agent'], JSON.stringify(blockCalls.map(event => ({ tool: event.toolName, error: event.isError, result: textOf(event).slice(0, 250) }))));
  assert.equal(blockCalls[0].isError, false); assert.match(textOf(blockCalls[0]), /local-content/);
  assert.match(textOf(blockCalls[1]), /Plan Mode is read-only: tool bash is blocked/i);
  assert.match(textOf(blockCalls[2]), /Plan Mode is read-only: tool write is blocked/i);
  assert.match(textOf(blockCalls[3]), /Plan Mode is read-only: tool computer_status is blocked/i);
  assert.match(textOf(blockCalls[4]), /Plan Mode only allows verified read-only investigation subagents/i);
  assert.match(textOf(blockCalls[5]), /Plan Mode forbids creating scheduled jobs/i);
  assert(!existsSync(path.join(work, 'blocked-shell.txt')));
  assert(!existsSync(path.join(work, 'blocked-write.txt')));
  assert(!requests.some(row => row.tag === 'P02:WRITER-CHILD' || row.tag === 'P02:SCHEDULE-CHILD'));
  const blocksRequest = requests.slice(beforeBlocks).find(row => row.tag === 'P02:BLOCKS');
  assert.equal(blocksRequest.scheduleSchema, true, 'Agent schedule parameter should be exposed when scheduling enabled');
  assert(!blocksRequest.tools.includes('edit'), 'revoked edit tool remained in active tool schema');

  await command(first, '/p02-rpc');
  const rpcRow = readJsonl(probeLog).find(row => row.cmd === 'rpc');
  assert(rpcRow, 'RPC probe command did not record a result');
  assert.equal(rpcRow.ok, false);
  assert.match(rpcRow.error, /Plan Mode blocks new rpc subagent dispatch/i);
  assert(!requests.some(row => row.tag === 'P02:RPC-CHILD'));

  const beforeRelease = requests.length;
  bgRelease();
  await until(() => { const snap = snapshot(); return snap.receipts.length >= 1; }, 'background receipt');
  await wait(600);
  assert.equal(requests.length, beforeRelease, 'background completion must not wake the main model in Plan Mode');
  assert(existsSync(path.join(root, 'forge', 'ledger.sqlite')));

  await prompt(first, 'P02:ALLOWED');
  const allowedCalls = callsFor(first, 'P02:ALLOWED');
  assert.deepEqual(allowedCalls.map(event => event.toolName), ['Agent', 'get_subagent_result', 'read'], JSON.stringify(allowedCalls.map(event => ({ tool: event.toolName, error: event.isError, result: textOf(event).slice(0, 300) }))));
  assert(allowedCalls.every(event => !event.isError), JSON.stringify(allowedCalls.map(event => ({ tool: event.toolName, error: event.isError, result: textOf(event).slice(0, 300) }))));
  assert.match(textOf(allowedCalls[0]), /readonly-child-result/);
  assert.match(textOf(allowedCalls[1]), /bg-child-result/);
  assert.match(textOf(allowedCalls[2]), /local-content/);
  assert(!requests.some(row => row.tag === 'P02:WRITER-CHILD' || row.tag === 'P02:SCHEDULE-CHILD' || row.tag === 'P02:RPC-CHILD'));
  await close(first);
  assert(snapshot().modes.some(row => row.session_id === 'p02-session-1' && row.mode === 'plan'));

  const other = launch('p02-session-2');
  await prompt(other, 'P02:OTHER-NORMAL');
  const otherCalls = callsFor(other, 'P02:OTHER-NORMAL');
  assert.deepEqual(otherCalls.map(event => event.toolName), ['bash', 'plan_tick']);
  assert.equal(otherCalls[0].isError, false, textOf(otherCalls[0]));
  assert.equal(otherCalls[1].isError, true);
  assert.match(textOf(otherCalls[1]), /not bound to session/i);
  await close(other);
  assert.equal(readFileSync(path.join(work, 'other-normal.txt'), 'utf8'), 'ok');

  const reloaded = launch('p02-session-1');
  await prompt(reloaded, 'P02:AFTER-RESTART');
  const restartCalls = callsFor(reloaded, 'P02:AFTER-RESTART');
  assert.deepEqual(restartCalls.map(event => event.toolName), ['bash', 'read', 'plan_write', 'plan_write'], JSON.stringify(restartCalls.map(event => ({ tool: event.toolName, error: event.isError, result: textOf(event).slice(0, 250) }))));
  assert.match(textOf(restartCalls[0]), /Plan Mode is read-only: tool bash is blocked/i);
  assert.equal(restartCalls[1].isError, false); assert.match(textOf(restartCalls[1]), /local-content/);
  assert.match(textOf(restartCalls[2]), /bound to plan-test/i);
  assert.equal(restartCalls[3].isError, false, textOf(restartCalls[3]));
  assert(!existsSync(path.join(work, 'restart-blocked.txt')));
  await command(reloaded, '/p02-revoke edit');
  await command(reloaded, '/plan exit');
  const exitConfirm = reloaded.confirms.find(event => /Exit Plan Mode/.test(String(event.title)));
  assert(exitConfirm, JSON.stringify(reloaded.confirms));
  const afterExit = snapshot();
  const stateRow = afterExit.workflows.find(row => row.object === 'plan-test' && row.session === 'p02-session-1').state;
  assert.match(stateRow.plan, /^status: draft/m);
  assert.equal(stateRow.approvedDigest, undefined);
  assert.equal(stateRow.executionAuthorization, undefined);
  assert(afterExit.modes.some(row => row.session_id === 'p02-session-1' && row.mode === 'normal'));
  assert.equal(afterExit.attempts.length, 2, 'only the independent background and allowed read-only investigation workers should have attempts');
  assert(afterExit.receipts.length >= 1, 'independent background worker receipt missing');
  assert(afterExit.attempts.every(row => !String(row.task_id || '').includes('plan-test')));
  await command(reloaded, '/p02-tools');
  const toolsAfterExit = readJsonl(probeLog).filter(row => row.cmd === 'tools').at(-1);
  assert(toolsAfterExit && !toolsAfterExit.active.includes('edit'), `revoked edit tool was restored: ${JSON.stringify(toolsAfterExit)}`);
  assert(toolsAfterExit.active.includes('bash') && toolsAfterExit.active.includes('write'));
  const beforeExitPrompt = requests.length;
  await prompt(reloaded, 'P02:POST-EXIT');
  const postCalls = callsFor(reloaded, 'P02:POST-EXIT');
  assert.deepEqual(postCalls.map(event => event.toolName), ['bash', 'write']);
  assert(postCalls.every(event => !event.isError), JSON.stringify(postCalls.map(event => ({ tool: event.toolName, error: event.isError, result: textOf(event).slice(0, 200) }))));
  assert.equal(readFileSync(path.join(work, 'after-exit.txt'), 'utf8'), 'ok');
  assert.equal(readFileSync(path.join(work, 'after-exit2.txt'), 'utf8'), 'ok');
  const postRequest = requests.slice(beforeExitPrompt).find(row => row.tag === 'P02:POST-EXIT');
  assert(!postRequest.tools.includes('edit'), 'revoked edit tool was restored for the model schema');
  await close(reloaded);
  const final = snapshot();
  assert.equal(final.attempts.length, afterExit.attempts.length, 'exit must not dispatch or create attempts');
  assert(final.receipts.length >= 1);
  assert(final.modes.every(row => row.session_id !== 'p02-session-2' || row.mode === 'normal'));
  const network = readJsonl(fsState.networkLog);
  for (const row of network) {
    assert.equal(row.kind, 'allowed-loopback');
    assert.equal(row.port, port);
  }
  for (const state of launched) for (const event of state.records.filter(item => item.type === 'message_end' && item.message?.role === 'assistant')) {
    assert.equal(event.message.provider, 'offline-script');
    assert.equal(event.message.usage.totalTokens, 0);
  }
  console.log(JSON.stringify({
    versions,
    draftModeNormal: true,
    enterConfirmed: true,
    independentBackgroundInFlight: 1,
    backgroundCompletedWithoutWake: true,
    blocked: blockCalls.map(event => event.toolName),
    allowed: allowedCalls.map(event => event.toolName),
    rpcError: rpcRow.error,
    restartRestoredPlanMode: true,
    revokedEditNotRestored: true,
    otherSessionNormal: true,
    draftStatusAfterExit: 'draft',
    attempts: final.attempts.length,
    receipts: final.receipts.length,
    allowedReadonlyAttempt: true,
    requests: requests.length,
    outboundAttempts: network.filter(row => row.kind !== 'allowed-loopback').length,
    tokens: 0,
  }));
} catch (error) {
  console.error(JSON.stringify({
    error: String(error),
    stderr: launched.map(state => state.stderr),
    requests,
    confirms: launched.map(state => state.confirms),
    probe: readJsonl(probeLog),
    calls: launched.map(state => state.records.filter(event => event.type === 'tool_execution_end').map(event => ({ tool: event.toolName, isError: event.isError, result: textOf(event).slice(0, 700) }))),
    extensionErrors: launched.flatMap(state => state.records.filter(event => event.type === 'extension_error')),
  }));
  throw error;
} finally {
  bgRelease();
  for (const state of launched) if (state.child.exitCode === null) spawnSync('taskkill', ['/pid', String(state.child.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
