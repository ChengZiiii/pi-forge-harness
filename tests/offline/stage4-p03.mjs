import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { checkVersions } from './version-check.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pi = process.env.PI_CMD || path.join(process.env.USERPROFILE, '.pi', 'agent', 'bin', 'pi.cmd');
const extension = path.resolve(path.join(here, '../../src/index.ts'));
const root = mkdtempSync(path.join(here, '.stage4-p03-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const requests = [];
let serverFailure;
let releaseChildren;
const childrenReleased = new Promise(resolve => { releaseChildren = resolve; });
const plan = goal => ({ goal, context: 'offline P03 approval semantics fixture', approach: 'separate approval, authorization and scope reapproval', tasks: ['record approval proof'], risks: 'none', acceptance: ['approval semantics verified'], checks: [{ kind: 'contains', file: 'proof.txt', text: 'proof' }] });
const task = description => ({ id: 't1', description, dependencies: [], claims: [{ path: 'proof.txt', mode: 'read' }], acceptance: ['worker report'] });
const scripts = {
  'P03:A-SETUP': [
    { tool: 'plan_write', args: { object: 'p03-only', plan: plan('P03 approve-only plan') } },
    { tool: 'swarm_begin', args: { object: 'p03-only', objective: 'P03 approve-only objective', seats: 1, tasks: [task('P03:WORK-ONLY approve-only worker')] } },
    { text: 'a-setup-complete' },
  ],
  'P03:A-APPROVE': [
    { tool: 'plan_approve', args: { object: 'p03-only' } },
    { tool: 'plan_run', args: { object: 'p03-only' } },
    { text: 'a-approve-complete' },
  ],
  'P03:A-TICK': [
    { tool: 'plan_tick', args: { object: 'p03-only', task: 1 } },
    { tool: 'plan_show', args: { object: 'p03-only' } },
    { text: 'a-tick-complete' },
  ],
  'P03:A-RUN': [
    { tool: 'plan_run', args: { object: 'p03-only' } },
    { text: 'a-run-complete' },
  ],
  'P03:A-RUN-AGAIN': [
    { tool: 'plan_run', args: { object: 'p03-only' } },
    { text: 'a-run-again-complete' },
  ],
  'P03:B-SETUP': [
    { tool: 'plan_write', args: { object: 'p03-combined', plan: plan('P03 combined plan') } },
    { tool: 'swarm_begin', args: { object: 'p03-combined', objective: 'P03 combined objective', seats: 1, tasks: [task('P03:WORK-COMBINED combined worker')] } },
    { text: 'b-setup-complete' },
  ],
  'P03:B-COMBINE': [
    { tool: 'plan_approve_run', args: { object: 'p03-combined' } },
    { text: 'b-combine-complete' },
  ],
  'P03:B-COMBINE-AGAIN': [
    { tool: 'plan_approve_run', args: { object: 'p03-combined' } },
    { text: 'b-combine-again-complete' },
  ],
  'P03:C-SETUP': [
    { tool: 'plan_write', args: { object: 'p03-scope', plan: plan('P03 scope plan') } },
    { tool: 'plan_approve_run', args: { object: 'p03-scope' } },
    { text: 'c-setup-complete' },
  ],
  'P03:C-SCOPE': [
    { tool: 'swarm_begin', args: { object: 'p03-scope', objective: 'P03 scope objective', seats: 1, tasks: [task('P03:WORK-SCOPE scope worker')] } },
    { tool: 'plan_run', args: { object: 'p03-scope' } },
    { tool: 'swarm_status', args: { object: 'p03-scope' } },
    { tool: 'plan_approve_run', args: { object: 'p03-scope' } },
    { tool: 'plan_tick', args: { object: 'p03-scope', task: 1 } },
    { text: 'c-scope-complete' },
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
    const prompt = userText(messages[lastUser]);
    const parent = tools.includes('plan_write');
    const allText = JSON.stringify(messages);
    if (!parent) {
      const childTag = /P03:WORK-(ONLY|COMBINED|SCOPE)/.exec(allText)?.[0];
      assert(childTag, `unexpected child prompt: ${allText.slice(-500)}`);
      assert.deepEqual([...tools].sort(), ['read'], `workflow Explore role must be read-only, got ${JSON.stringify(tools)}`);
      requests.push({ tag: childTag, parent: false, tools });
      await childrenReleased;
      return sendSse(res, { text: `report-for-${childTag}` }, requests.length);
    }
    const tag = /P03:[A-Z0-9-]+/.exec(prompt)?.[0];
    if (!tag) {
      assert(/Background (?:agent|worker) results are ready|subagent-notification/i.test(prompt), `unexpected P03 parent prompt: ${prompt}`);
      requests.push({ tag: 'notification', parent: true, tools });
      return sendSse(res, { text: 'notification-ack' }, requests.length);
    }
    assert(scripts[tag], `unexpected P03 parent tag: ${prompt}`);
    const assistantCount = messages.slice(lastUser + 1).filter(m => m.role === 'assistant').length;
    const script = scripts[tag][assistantCount];
    assert(script, `unexpected step ${assistantCount} for ${tag}`);
    requests.push({ tag, parent: true, tools, step: assistantCount, tool: script.tool || null });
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
writeFileSync(path.join(work, 'proof.txt'), 'proof\n');
writeFileSync(path.join(agent, 'agents', 'Explore.md'), '---\nname: Explore\ndescription: P03 offline read-only workflow role\ntools: read\nextensions: false\nskills: false\n---\nReturn the scripted worker report.\n');
writeFileSync(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'offline-script': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }] } } }));
writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({ subagentModel: 'offline-script/script', maxConcurrent: 4 }));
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
  const args = ['--mode', 'rpc', '--session-id', session, '--offline', '--approve', '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--tools', 'plan_write,plan_tick,plan_close,plan_approve,plan_approve_run,plan_run,plan_show,plan_edit,plan_exit,plan_help,swarm_begin,swarm_status,plan_list', '--provider', 'offline-script', '--model', 'script', '--extension', extension];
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
        // Stage 7.4 interactive direct selection: explicit runs also ask
        // ctx.ui.select for mode and Goal attach even over RPC. The scripted
        // fixtures approve swarm proposals, so pick the approved mode and
        // decline the optional Goal attach (both are scope-preserving).
        if (event.type === 'extension_ui_request' && event.method === 'select' && Array.isArray(event.options) && event.options.length) {
          state.confirms.push(event);
          const title = String(event.title ?? '');
          const answer = /Attach Goal supervision/.test(title)
            ? (event.options.find(option => /no goal/i.test(String(option))) ?? event.options[0])
            : (event.options.find(option => String(option) === 'swarm') ?? event.options[0]);
          child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: event.id, value: answer }) + '\n');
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
const textOf = event => (event?.result?.content || []).map(part => part.text ?? '').join('\n') || JSON.stringify(event?.result || '');
function callsFor(state, tag) {
  const results = [];
  let active = false;
  for (const event of state.records) {
    if (event.type === 'message_end' && event.message?.role === 'user') active = JSON.stringify(event.message.content || '').includes(tag);
    if (active && event.type === 'tool_execution_end') results.push(event);
  }
  return results;
}
const snapshot = () => {
  const file = path.join(root, 'forge', 'ledger.sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      workflows: db.prepare('SELECT session_id, object_id, state FROM workflows ORDER BY rowid').all().map(row => ({ session: row.session_id, object: row.object_id, state: JSON.parse(row.state) })),
      decisions: db.prepare('SELECT * FROM decisions ORDER BY rowid').all(),
      attempts: db.prepare('SELECT * FROM attempts ORDER BY rowid').all(),
      receipts: db.prepare('SELECT * FROM receipts ORDER BY rowid').all(),
      modes: db.prepare('SELECT * FROM session_modes ORDER BY rowid').all(),
    };
  } finally { db.close(); }
};
const workflow = (object) => snapshot().workflows.find(row => row.object === object)?.state;
const childRequests = tag => requests.filter(row => row.tag === tag && row.parent === false);
try {
  const versions = checkVersions(pi, env, path.join(root, 'coverage'));
  const first = launch('p03-session-1');

  await prompt(first, 'P03:A-SETUP');
  await command(first, '/plan edit p03-only');
  const enterA = first.confirms.find(event => /Enter Plan Mode \(edit\): p03-only/.test(String(event.title)));
  assert(enterA, JSON.stringify(first.confirms));
  await prompt(first, 'P03:A-APPROVE');
  const approveCalls = callsFor(first, 'A-APPROVE');
  assert.deepEqual(approveCalls.map(event => event.toolName), ['plan_approve', 'plan_run'], JSON.stringify(approveCalls.map(event => ({ tool: event.toolName, error: event.isError, result: textOf(event).slice(0, 240) }))));
  assert.equal(approveCalls[0].isError, false, textOf(approveCalls[0]));
  assert.equal(approveCalls[1].isError, true, textOf(approveCalls[1]));
  assert.match(textOf(approveCalls[1]), /Exit Plan Mode first/i);
  const afterApproveOnly = snapshot();
  const approveOnly = afterApproveOnly.workflows.find(row => row.object === 'p03-only').state;
  assert.match(approveOnly.plan, /^status: approved/m);
  assert.equal(approveOnly.executionAuthorization, undefined, 'approve-only must not authorize execution');
  assert.equal(afterApproveOnly.decisions.length, 1);
  assert.equal(afterApproveOnly.attempts.length, 0, 'approve-only must not dispatch');
  assert.equal(childRequests('P03:WORK-ONLY').length, 0, 'approve-only must not spawn a worker');
  assert(afterApproveOnly.modes.some(row => row.session_id === 'p03-session-1' && row.mode === 'plan'));

  await command(first, '/plan exit');
  assert(first.confirms.find(event => /Exit Plan Mode/.test(String(event.title))));
  await prompt(first, 'P03:A-TICK');
  const tickCalls = callsFor(first, 'A-TICK');
  assert.deepEqual(tickCalls.map(event => event.toolName), ['plan_tick', 'plan_show']);
  assert.equal(tickCalls[0].isError, false, textOf(tickCalls[0]));
  assert.equal(tickCalls[1].isError, false, textOf(tickCalls[1]));
  const afterTick = snapshot();
  assert.equal(afterTick.decisions.length, 1, 'tick must not require another approval decision');
  assert.equal(afterTick.attempts.length, 0, 'tick must not dispatch');
  assert.equal(childRequests('P03:WORK-ONLY').length, 0);
  assert.equal(afterTick.workflows.find(row => row.object === 'p03-only').state.executionAuthorization, undefined);
  await prompt(first, 'P03:A-RUN');
  const runCalls = callsFor(first, 'A-RUN');
  assert.deepEqual(runCalls.map(event => event.toolName), ['plan_run']);
  assert.equal(runCalls[0].isError, false, textOf(runCalls[0]));
  await until(() => snapshot().attempts.some(row => String(row.task_id || '').includes('p03-only')) && childRequests('P03:WORK-ONLY').length === 1, 'explicit run dispatch');
  const afterRun = snapshot();
  assert.equal(afterRun.decisions.length, 2);
  const runState = afterRun.workflows.find(row => row.object === 'p03-only').state;
  assert(runState.executionAuthorization, 'explicit run must authorize matching approved version');
  assert(afterRun.modes.some(row => row.session_id === 'p03-session-1' && row.mode === 'normal'));
  const confirmsBeforeAgain = first.confirms.length;
  await prompt(first, 'P03:A-RUN-AGAIN');
  const againCalls = callsFor(first, 'A-RUN-AGAIN');
  assert.equal(againCalls[0].isError, false, textOf(againCalls[0]));
  assert.match(textOf(againCalls[0]), /Already execution-authorized/i);
  assert.equal(first.confirms.length, confirmsBeforeAgain, 'repeated run must not ask for another trusted decision');
  assert.equal(snapshot().decisions.length, 2, 'repeated run must not consume another decision');
  assert.equal(childRequests('P03:WORK-ONLY').length, 1, 'repeated run must not dispatch again');

  await prompt(first, 'P03:B-SETUP');
  await command(first, '/plan edit p03-combined');
  assert(first.confirms.find(event => /Enter Plan Mode \(edit\): p03-combined/.test(String(event.title))));
  await prompt(first, 'P03:B-COMBINE');
  const combineCalls = callsFor(first, 'B-COMBINE');
  assert.deepEqual(combineCalls.map(event => event.toolName), ['plan_approve_run']);
  assert.equal(combineCalls[0].isError, false, textOf(combineCalls[0]));
  await until(() => snapshot().attempts.some(row => String(row.task_id || '').includes('p03-combined')) && childRequests('P03:WORK-COMBINED').length === 1, 'combined approve-and-run dispatch');
  const afterCombined = snapshot();
  assert.equal(afterCombined.decisions.length, 3);
  const combinedState = afterCombined.workflows.find(row => row.object === 'p03-combined').state;
  assert(combinedState.executionAuthorization);
  assert(afterCombined.modes.some(row => row.session_id === 'p03-session-1' && row.mode === 'normal'), 'combined decision must exit Plan Mode');
  const confirmsBeforeCombineAgain = first.confirms.length;
  await prompt(first, 'P03:B-COMBINE-AGAIN');
  const combineAgainCalls = callsFor(first, 'B-COMBINE-AGAIN');
  assert.equal(combineAgainCalls[0].isError, false, textOf(combineAgainCalls[0]));
  assert.match(textOf(combineAgainCalls[0]), /no new decision consumed/i);
  assert.equal(first.confirms.length, confirmsBeforeCombineAgain);
  assert.equal(snapshot().decisions.length, 3);
  assert.equal(childRequests('P03:WORK-COMBINED').length, 1);

  await prompt(first, 'P03:C-SETUP');
  const scopeSetupCalls = callsFor(first, 'C-SETUP');
  assert.deepEqual(scopeSetupCalls.map(event => event.toolName), ['plan_write', 'plan_approve_run']);
  assert(scopeSetupCalls.every(event => !event.isError), JSON.stringify(scopeSetupCalls.map(event => ({ tool: event.toolName, error: event.isError, result: textOf(event).slice(0, 200) }))));
  const afterScopeSetup = snapshot();
  assert.equal(afterScopeSetup.decisions.length, 4);
  const scopeBefore = afterScopeSetup.workflows.find(row => row.object === 'p03-scope').state;
  assert(scopeBefore.executionAuthorization);
  assert.equal(afterScopeSetup.attempts.some(row => String(row.task_id || '').includes('p03-scope')), false);

  await prompt(first, 'P03:C-SCOPE');
  const scopeCalls = callsFor(first, 'C-SCOPE');
  assert.deepEqual(scopeCalls.map(event => event.toolName), ['swarm_begin', 'plan_run', 'swarm_status', 'plan_approve_run', 'plan_tick'], JSON.stringify(scopeCalls.map(event => ({ tool: event.toolName, error: event.isError, result: textOf(event).slice(0, 260) }))));
  assert.equal(scopeCalls[0].isError, false, textOf(scopeCalls[0]));
  assert.equal(scopeCalls[1].isError, true, 'scope change must invalidate prior approval');
  assert.match(textOf(scopeCalls[1]), /Approved matching plan version required/i);
  assert.equal(scopeCalls[2].isError, false, textOf(scopeCalls[2]));
  assert.match(textOf(scopeCalls[2]), /"ready":\s*\[\]/, 'unauthorized scope change must not have admissible tasks');
  assert.equal(scopeCalls[3].isError, false, textOf(scopeCalls[3]));
  assert.equal(scopeCalls[4].isError, false, textOf(scopeCalls[4]));
  await until(() => snapshot().attempts.some(row => String(row.task_id || '').includes('p03-scope')) && childRequests('P03:WORK-SCOPE').length === 1, 'reapproved scope dispatch');
  const afterScope = snapshot();
  assert.equal(afterScope.decisions.length, 5);
  const scopeState = afterScope.workflows.find(row => row.object === 'p03-scope').state;
  assert(scopeState.executionAuthorization, 'reapproval must authorize the new scope digest');
  assert(scopeState.approvedDigest === scopeState.executionAuthorization.digest);
  assert.match(scopeState.plan, /^status: approved/m);
  assert.match(JSON.stringify(first.confirms.find(event => /Workflow swarm begin: p03-scope/.test(String(event.title)))), /changes the approval digest/i);

  const confirmsBeforeRelease = first.confirms.length;
  // 11 trusted decisions+confirms plus the two stage 7.4 interactive direct
  // selections (mode + Goal attach) asked by each of the two explicit runs.
  assert.equal(confirmsBeforeRelease, 13, JSON.stringify(first.confirms.map(event => event.title)));
  const mid = snapshot();
  assert.equal(mid.decisions.length, 5);
  assert.equal(mid.decisions.every(row => row.consumed === 1), true, 'each trusted decision must be consumed exactly once');
  assert.equal(mid.attempts.length, 3);
  releaseChildren();
  await until(() => snapshot().receipts.length >= 3, 'three workflow worker receipts', 20000);
  await wait(500);
  await close(first);
  const final = snapshot();
  assert.equal(final.attempts.length, 3);
  assert.equal(final.decisions.length, 5);
  assert.equal(final.decisions.every(row => row.consumed === 1), true);
  assert.equal(childRequests('P03:WORK-ONLY').length, 1);
  assert.equal(childRequests('P03:WORK-COMBINED').length, 1);
  assert.equal(childRequests('P03:WORK-SCOPE').length, 1);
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
    approveOnlyNoDispatch: true,
    tickNoReapproval: true,
    earlyRunBlocked: true,
    explicitRunOnce: true,
    combinedApproveRunOnce: true,
    combinedIdempotent: true,
    scopeChangeReapprovalRequired: true,
    confirms: confirmsBeforeRelease,
    decisions: final.decisions.length,
    attempts: final.attempts.length,
    receipts: final.receipts.length,
    childRequests: { only: childRequests('P03:WORK-ONLY').length, combined: childRequests('P03:WORK-COMBINED').length, scope: childRequests('P03:WORK-SCOPE').length },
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
    calls: launched.map(state => state.records.filter(event => event.type === 'tool_execution_end').map(event => ({ tool: event.toolName, isError: event.isError, result: textOf(event).slice(0, 700) }))),
    extensionErrors: launched.flatMap(state => state.records.filter(event => event.type === 'extension_error')),
  }));
  throw error;
} finally {
  releaseChildren();
  for (const state of launched) if (state.child.exitCode === null) spawnSync('taskkill', ['/pid', String(state.child.pid), '/T', '/F'], { windowsHide: true });
  await new Promise(resolve => server.close(resolve));
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
