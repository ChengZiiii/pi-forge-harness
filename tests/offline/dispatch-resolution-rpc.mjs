import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs';

// Real Pi 1.10.0 offline RPC verification of actual dispatch model/reasoning
// resolution against a local loopback scripted OpenAI-completions provider:
// - parent runs on offline-script/parent-a with thinking high;
// - forgeharness.json subagentModel = offline-script/setting-b routes both the
//   Agent tool and /agent child requests to setting-b, inheriting parent high;
// - subagentModel = inherit routes the child to parent-a with parent high;
// - /agent preview, ledger role snapshot and the child HTTP request agree;
// - a role pinned to an unavailable model is blocked with zero child requests.
// Every provider is a local scripted fixture with zero tokens and zero outbound.

const root = mkdtempSync(path.join(offlineDir, '.dispatch-resolution-rpc-'));
const work = path.join(root, 'work');
mkdirSync(work, { recursive: true });

const requests = [];
const serverFailures = [];
let port = 0;
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(tool => tool.function?.name).filter(Boolean);
    const messages = request.messages || [];
    const isParent = tools.includes('Agent');
    const entry = {
      seq: requests.length + 1,
      isParent,
      model: request.model,
      reasoningEffort: request.reasoning_effort ?? null,
      tools,
    };
    requests.push(entry);

    const textOf = content => {
      if (typeof content === 'string') return content;
      if (!Array.isArray(content)) return '';
      return content.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join(' ');
    };
    let response;
    if (isParent) {
      let markerIndex = -1;
      let marker = '';
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role !== 'user') continue;
        const found = /RUN_AGENT_TOOL_[A-Z_]+/.exec(textOf(messages[i].content));
        if (found) {
          marker = found[0];
          markerIndex = i;
          break;
        }
      }
      entry.marker = marker || null;
      const toolMessages = markerIndex >= 0 ? messages.slice(markerIndex + 1).filter(m => m.role === 'tool') : [];
      if (!marker) {
        response = { text: 'UNEXPECTED-PARENT-NO-MARKER' };
      } else if (toolMessages.length === 0) {
        const prompts = {
          RUN_AGENT_TOOL_B: 'child-task-agent-b',
          RUN_AGENT_TOOL_INHERIT: 'child-task-agent-inherit',
          RUN_AGENT_TOOL_MISSING: 'child-task-missing',
        };
        response = {
          tool: 'Agent',
          args: {
            prompt: prompts[marker],
            description: `Fixture ${marker}`,
            subagent_type: marker === 'RUN_AGENT_TOOL_MISSING' ? 'fixture-missing' : 'fixture-child',
            isolated: true,
            run_in_background: false,
          },
        };
      } else {
        response = { text: `parent-done-${marker}` };
      }
    } else {
      const all = JSON.stringify(messages);
      entry.childTask = all.includes('slash-task-b')
        ? 'slash-task-b'
        : all.includes('child-task-agent-inherit')
          ? 'child-task-agent-inherit'
          : all.includes('child-task-agent-b')
            ? 'child-task-agent-b'
            : all.includes('child-task-missing')
              ? 'child-task-missing'
              : 'unknown';
      if (entry.childTask === 'slash-task-b') response = { text: 'slash-b-result' };
      else if (entry.childTask === 'child-task-agent-b') response = { text: 'child-agent-b-result' };
      else if (entry.childTask === 'child-task-agent-inherit') response = { text: 'child-inherit-result' };
      else if (entry.childTask === 'child-task-missing') response = { text: 'UNEXPECTED-child-missing' };
      else response = { text: 'UNEXPECTED-child-unknown' };
    }

    const id = `fixture-${requests.length}`;
    const delta = response.tool
      ? { tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
      : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: request.model, choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: request.model, choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    serverFailures.push(String(error?.stack || error));
    res.writeHead(500);
    res.end(String(error));
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
port = server.address().port;

const fsState = createIsolatedEnv(root, { port });
const env = fsState.env;
const agentDir = fsState.agent;
const agentRolesDir = path.join(agentDir, 'agents');
mkdirSync(agentRolesDir, { recursive: true });
writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always' }));

const reasoningModel = (id, name) => ({
  id,
  name,
  reasoning: true,
  thinkingLevelMap: { minimal: null, medium: null, xhigh: null, max: null },
  compat: { supportsReasoningEffort: true },
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100000,
  maxTokens: 512,
});
writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({
  providers: {
    'offline-script': {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      api: 'openai-completions',
      apiKey: 'fixture-only',
      models: [
        reasoningModel('parent-a', 'Parent A'),
        reasoningModel('setting-b', 'Setting B'),
      ],
    },
  },
}));
writeFileSync(path.join(agentRolesDir, 'fixture-child.md'), [
  '---',
  'name: fixture-child',
  'description: Scripted fixture child role',
  'tools: read',
  'extensions: false',
  'skills: false',
  '---',
  '',
  'Return the scripted fixture result.',
  '',
].join('\n'));
writeFileSync(path.join(agentRolesDir, 'fixture-missing.md'), [
  '---',
  'name: fixture-missing',
  'description: Fixture role pinned to an unavailable model',
  'model: offline-script/missing-model',
  'tools: read',
  'extensions: false',
  'skills: false',
  '---',
  '',
  'Return the unavailable fixture result.',
  '',
].join('\n'));

const settingsPath = path.join(agentDir, 'forgeharness.json');
const setSubagentModel = value => writeFileSync(settingsPath, JSON.stringify({ subagentModel: value }));
setSubagentModel('offline-script/setting-b');

const extension = path.resolve(offlineDir, '../../dist/index.js');
const versions = checkVersions(defaultPi, env, path.join(root, 'coverage'));
const args = [
  '--mode', 'rpc', '--offline', '--approve', '--no-session',
  '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates',
  '--no-themes', '--no-context-files', '--no-builtin-tools',
  '--provider', 'offline-script', '--model', 'parent-a',
  '--extension', extension,
];

function ledgerSnapshot() {
  const dbFile = path.join(root, 'forge', 'ledger.sqlite');
  if (!existsSync(dbFile)) return { tasks: [], attempts: [], receipts: [] };
  let db;
  try {
    db = new DatabaseSync(dbFile, { readOnly: true });
    const tasks = db.prepare('SELECT task_id, definition FROM tasks ORDER BY rowid').all().map(row => ({
      taskId: row.task_id,
      definition: JSON.parse(row.definition),
    }));
    const attempts = db.prepare('SELECT dispatch_id, task_id, state, stopped, accepted FROM attempts ORDER BY rowid').all();
    const receipts = db.prepare('SELECT receipt_id, dispatch_id, result, consumed FROM receipts ORDER BY rowid').all()
      .map(row => ({ ...row, result: JSON.parse(row.result) }));
    return { tasks, attempts, receipts };
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}
async function waitFor(predicate, description, timeout = 25000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  throw new Error(`timeout waiting for ${description}${lastError ? `: ${lastError}` : ''}`);
}
const taskWithPrompt = (snapshot, prompt) => snapshot.tasks.find(task => task.definition?.prompt === prompt);
const taskRole = definition => definition?.role ?? null;
const summary = { versions, extension, scenarios: [] };

let proc;
let exitCode;
try {
  proc = spawnPiRpc({ pi: defaultPi, args, cwd: work, env, label: 'dispatch-resolution' });

  proc.send({ id: 'commands', type: 'get_commands' });
  const commands = await proc.waitResponse('commands');
  assert.equal(commands.success, true, JSON.stringify(commands));
  const names = commands.data.commands.filter(command => command.source === 'extension').map(command => command.name).sort();
  assert.deepEqual(names, ['agent', 'agents', 'crew', 'dynamic', 'forge', 'goal', 'hooks', 'plan', 'swarm', 'todos', 'workflow']);

  proc.send({ id: 'think', type: 'set_thinking_level', level: 'high' });
  const think = await proc.waitResponse('think');
  assert.equal(think.success, true, JSON.stringify(think));
  proc.send({ id: 'state', type: 'get_state' });
  const state = await proc.waitResponse('state');
  assert.equal(state.success, true, JSON.stringify(state));
  assert.equal(state.data.thinkingLevel, 'high');
  assert.equal(state.data.model.provider, 'offline-script');
  assert.equal(state.data.model.id, 'parent-a');

  const runPrompt = async (id, message) => {
    proc.send({ id, type: 'prompt', message });
    const response = await proc.waitResponse(id);
    assert.equal(response.success, true, JSON.stringify(response));
    await proc.waitSettled();
    return response;
  };

  // 1) Agent tool path: settings subagentModel B beats parent inherit.
  await runPrompt('p-agent-b', 'RUN_AGENT_TOOL_B');
  assert.equal(requests.length, 3, `expected 3 scripted turns, got ${JSON.stringify(requests)}`);
  const parentRequestsB = requests.filter(request => request.isParent);
  assert.equal(parentRequestsB.length, 2);
  for (const request of parentRequestsB) {
    assert.equal(request.model, 'parent-a');
    assert.equal(request.reasoningEffort, 'high');
  }
  const childB = requests.find(request => !request.isParent);
  assert.equal(childB.childTask, 'child-task-agent-b');
  assert.equal(childB.model, 'setting-b');
  assert.equal(childB.reasoningEffort, 'high');
  assert.deepEqual(childB.tools, ['read']);
  const snapB = ledgerSnapshot();
  const taskB = taskWithPrompt(snapB, 'child-task-agent-b');
  assert(taskB, JSON.stringify(snapB.tasks));
  const roleB = taskRole(taskB.definition);
  assert.equal(roleB.model, 'offline-script/setting-b');
  assert.equal(roleB.modelMode, 'host');
  assert.equal(roleB.provider, 'offline-script');
  assert.equal(roleB.modelId, 'setting-b');
  assert.equal(roleB.reasoning, 'high');
  assert.match(roleB.digest, /^[0-9a-f]{64}$/);
  const attemptB = snapB.attempts.find(attempt => attempt.task_id === taskB.taskId);
  assert.equal(attemptB.state, 'reported');
  const receiptB = snapB.receipts.find(receipt => receipt.dispatch_id === attemptB.dispatch_id);
  assert(receiptB.result.result.includes('child-agent-b-result'));
  summary.scenarios.push({
    id: 'agent-tool-host-b',
    parentModel: 'offline-script/parent-a',
    parentReasoning: 'high',
    childRequest: { model: childB.model, reasoning: childB.reasoningEffort, tools: childB.tools },
    roleSnapshot: { model: roleB.model, modelMode: roleB.modelMode, provider: roleB.provider, modelId: roleB.modelId, reasoning: roleB.reasoning, digest: roleB.digest },
    attemptState: attemptB.state,
  });

  // 2) /agent path: preview, role snapshot and child request all use host B.
  const beforeSlashParentRequests = requests.filter(request => request.isParent).length;
  proc.send({ id: 'slash-b', type: 'prompt', message: '/agent' });
  const roleSelect = await proc.waitFor(
    event => event.type === 'extension_ui_request' && event.method === 'select' && event.title === '/agent — choose an agent role',
    'slash role selection',
  );
  const childOption = roleSelect.options.find(option => option.includes('fixture-child'));
  assert(childOption, JSON.stringify(roleSelect.options));
  proc.respond(roleSelect, { value: childOption });
  const taskInput = await proc.waitUi('input');
  assert(taskInput.title.startsWith('Task for fixture-child'), taskInput.title);
  proc.respond(taskInput, { value: 'slash-task-b' });
  const confirmSelect = await proc.waitFor(
    event => event.type === 'extension_ui_request' && event.method === 'select' && /^Dispatch fixture-child /.test(event.title ?? ''),
    'slash confirmation',
  );
  assert.deepEqual(confirmSelect.options, ['Cancel', 'Confirm background dispatch']);
  const preview = proc.uiRequests('notify').find(event => /^Agent dispatch preview/.test(event.message ?? ''));
  assert(preview, JSON.stringify(proc.uiRequests('notify')));
  assert(preview.message.includes('Model: offline-script/setting-b (host)'), preview.message);
  assert(preview.message.includes('Reasoning: high'), preview.message);
  proc.respond(confirmSelect, { value: 'Confirm background dispatch' });
  const slashResponse = await proc.waitResponse('slash-b');
  assert.equal(slashResponse.success, true, JSON.stringify(slashResponse));
  const childSlash = await waitFor(
    () => requests.find(request => !request.isParent && request.childTask === 'slash-task-b'),
    'slash child provider request',
  );
  assert.equal(childSlash.model, 'setting-b');
  assert.equal(childSlash.reasoningEffort, 'high');
  assert.deepEqual(childSlash.tools, ['read']);
  assert.equal(requests.filter(request => request.isParent).length, beforeSlashParentRequests, 'slash command must not call the parent model');
  const slashResult = await waitFor(() => {
    const snapshot = ledgerSnapshot();
    const task = taskWithPrompt(snapshot, 'slash-task-b');
    if (!task) return null;
    const attempt = snapshot.attempts.find(item => item.task_id === task.taskId);
    const receipt = attempt ? snapshot.receipts.find(item => item.dispatch_id === attempt.dispatch_id) : undefined;
    return attempt && receipt ? { snapshot, task, attempt, receipt } : null;
  }, 'slash child completion receipt');
  const slashRole = taskRole(slashResult.task.definition);
  assert.equal(slashRole.model, 'offline-script/setting-b');
  assert.equal(slashRole.modelMode, 'host');
  assert.equal(slashRole.provider, 'offline-script');
  assert.equal(slashRole.modelId, 'setting-b');
  assert.equal(slashRole.reasoning, 'high');
  assert.match(slashRole.digest, /^[0-9a-f]{64}$/);
  assert.equal(slashResult.attempt.state, 'reported');
  assert(slashResult.receipt.result.result.includes('slash-b-result'));
  summary.scenarios.push({
    id: 'slash-agent-host-b',
    preview: { model: 'offline-script/setting-b', modelMode: 'host', reasoning: 'high' },
    childRequest: { model: childSlash.model, reasoning: childSlash.reasoningEffort, tools: childSlash.tools },
    roleSnapshot: { model: slashRole.model, modelMode: slashRole.modelMode, provider: slashRole.provider, modelId: slashRole.modelId, reasoning: slashRole.reasoning, digest: slashRole.digest },
    attemptState: slashResult.attempt.state,
    parentModelCallsDuringSlash: 0,
  });

  // 3) Settings inherit: child uses parent A and parent reasoning high.
  setSubagentModel('inherit');
  const beforeInherit = requests.length;
  await runPrompt('p-inherit', 'RUN_AGENT_TOOL_INHERIT');
  const inheritRequests = requests.slice(beforeInherit);
  assert.equal(inheritRequests.length, 3, JSON.stringify(inheritRequests));
  const parentRequestsInherit = inheritRequests.filter(request => request.isParent);
  assert.equal(parentRequestsInherit.length, 2);
  for (const request of parentRequestsInherit) {
    assert.equal(request.model, 'parent-a');
    assert.equal(request.reasoningEffort, 'high');
  }
  const childInherit = inheritRequests.find(request => !request.isParent);
  assert.equal(childInherit.childTask, 'child-task-agent-inherit');
  assert.equal(childInherit.model, 'parent-a');
  assert.equal(childInherit.reasoningEffort, 'high');
  assert.deepEqual(childInherit.tools, ['read']);
  const snapInherit = ledgerSnapshot();
  const taskInherit = taskWithPrompt(snapInherit, 'child-task-agent-inherit');
  assert(taskInherit, JSON.stringify(snapInherit.tasks));
  const roleInherit = taskRole(taskInherit.definition);
  assert.equal(roleInherit.model, 'offline-script/parent-a');
  assert.equal(roleInherit.modelMode, 'inherit');
  assert.equal(roleInherit.provider, 'offline-script');
  assert.equal(roleInherit.modelId, 'parent-a');
  assert.equal(roleInherit.reasoning, 'high');
  assert.match(roleInherit.digest, /^[0-9a-f]{64}$/);
  const attemptInherit = snapInherit.attempts.find(attempt => attempt.task_id === taskInherit.taskId);
  assert.equal(attemptInherit.state, 'reported');
  const receiptInherit = snapInherit.receipts.find(receipt => receipt.dispatch_id === attemptInherit.dispatch_id);
  assert(receiptInherit.result.result.includes('child-inherit-result'));
  summary.scenarios.push({
    id: 'agent-tool-inherit-parent',
    childRequest: { model: childInherit.model, reasoning: childInherit.reasoningEffort, tools: childInherit.tools },
    roleSnapshot: { model: roleInherit.model, modelMode: roleInherit.modelMode, provider: roleInherit.provider, modelId: roleInherit.modelId, reasoning: roleInherit.reasoning, digest: roleInherit.digest },
    attemptState: attemptInherit.state,
  });

  // 4) Fixed unavailable role: blocked with zero child requests/ledger tasks.
  const beforeMissing = requests.length;
  await runPrompt('p-missing', 'RUN_AGENT_TOOL_MISSING');
  const missingRequests = requests.slice(beforeMissing);
  assert.equal(missingRequests.filter(request => !request.isParent).length, 0, JSON.stringify(missingRequests));
  assert(missingRequests.every(request => request.isParent), JSON.stringify(missingRequests));
  assert(!requests.some(request => request.childTask === 'child-task-missing'));
  const agentToolEnds = proc.records.filter(event => event.type === 'tool_execution_end' && event.toolName === 'Agent');
  const missingToolEnd = agentToolEnds.at(-1);
  assert(missingToolEnd, JSON.stringify(agentToolEnds));
  const missingText = JSON.stringify(missingToolEnd.result);
  assert(missingText.includes('offline-script/missing-model'), missingText);
  assert(missingText.includes('Model not found'), missingText);
  const snapMissing = ledgerSnapshot();
  assert(!taskWithPrompt(snapMissing, 'child-task-missing'), JSON.stringify(snapMissing.tasks));
  assert(!snapMissing.attempts.some(attempt => attempt.task_id === 'fixture-missing'));
  summary.scenarios.push({
    id: 'fixed-unavailable-blocked',
    childRequests: 0,
    tasks: 0,
    toolResult: missingText.slice(0, 240),
  });

  assert.deepEqual(proc.extensionErrors(), []);
  assert(!/failed to load extension|extension.*error/i.test(proc.stderr()), proc.stderr());
  assert.equal(serverFailures.length, 0, serverFailures.join('\n'));
  const network = readJsonl(fsState.networkLog);
  for (const row of network) {
    assert.equal(row.kind, 'allowed-loopback', JSON.stringify(row));
    assert.equal(row.port, port, JSON.stringify(row));
  }
  const assistantMessages = proc.records
    .filter(event => event.type === 'message_end' && event.message?.role === 'assistant')
    .map(event => event.message);
  assert(assistantMessages.length > 0);
  for (const message of assistantMessages) {
    assert.equal(message.provider, 'offline-script');
    assert.equal(message.usage.totalTokens, 0);
  }
  summary.prompts = proc.records.filter(event => event.type === 'response' && event.command === 'prompt').map(event => ({ id: event.id, success: event.success }));
  summary.providerTurns = requests.length;
  summary.parentRequests = requests.filter(request => request.isParent).length;
  summary.childRequests = requests.filter(request => !request.isParent).length;
  summary.localConnections = network.length;
  summary.realTokens = 0;
  summary.blockedOutboundAttempts = 0;
  exitCode = await proc.stop();
  summary.exitCode = exitCode;
  assert.equal(exitCode, 0, `Pi exit ${exitCode}: ${proc.stderr()}`);
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  console.error(JSON.stringify({
    error: String(error?.stack || error),
    stderr: proc?.stderr?.(),
    recordsTail: proc?.records?.slice(-30),
    requests,
    serverFailures,
  }, null, 2));
  try { if (proc) await proc.kill(); } catch { /* best effort */ }
  throw error;
} finally {
  await new Promise(resolve => server.close(resolve));
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
}
