import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkVersions } from './version-check.mjs';
import { assertLoopbackOnly, assertZeroRealTokens, createIsolatedEnv, readJsonl } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const forgeExtension = path.join(repo, 'src/index.ts');
const TEMPORARY_TOOL = 'context_worker_parent_temporary';
const PREPARE_TOOL = 'context_worker_prepare';
const PROOF_TEXT = 'context worker read-only fixture proof';
const GROUPS = {
  plan: ['plan_write', 'plan_help', 'plan_list', 'plan_show', 'plan_new', 'plan_enter', 'plan_edit', 'plan_exit', 'plan_approve', 'plan_approve_run', 'plan_run', 'plan_pause', 'plan_resume', 'plan_stop', 'plan_handoff', 'plan_tick', 'plan_close', 'plan_reopen', 'plan_discard'],
  goal: ['goal_write', 'goal_approve', 'goal_check', 'goal_pause', 'goal_resume', 'goal_discard', 'goal_complete', 'goal_attach', 'goal_detach'],
  crew: ['crew_begin', 'crew_close'],
  dynamic: ['dynamic_prepare', 'dynamic_status', 'dynamic_template', 'dynamic_respond', 'dynamic_eval'],
  swarm: ['swarm_status', 'swarm_begin', 'swarm_close', 'swarm_update'],
};
const WORKFLOW_NAMES = Object.values(GROUPS).flat();

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
}
function lastUserText(messages) {
  const users = (messages ?? []).filter(message => message.role === 'user');
  return contentText(users.at(-1)?.content ?? '');
}
function resultsAfterLastUser(messages) {
  let lastUser = -1;
  for (let index = 0; index < (messages ?? []).length; index++) {
    if (messages[index]?.role === 'user') lastUser = index;
  }
  return (messages ?? []).slice(lastUser + 1)
    .filter(message => message.role === 'tool' || message.role === 'toolResult')
    .map(message => ({ name: message.name ?? message.toolName ?? '', text: contentText(message.content) }));
}
function sse(res, id, response) {
  const delta = response.tool
    ? { tool_calls: [{ index: 0, id: `${id}-call`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args ?? {}) } }] }
    : { content: response.text };
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}
function roleForPrompt(text) {
  return text.match(/CW_WORKER_FIXTURE role=([^ ;]+) case=([^ ;]+)/);
}
function toolResponse(role, caseId, step) {
  if (role === 'fixture-reader' || role === 'fixture-restricted') {
    if (step === 0) return { tool: 'read', args: { path: 'proof.txt' } };
    if (step === 1) return { tool: 'write', args: { path: `forbidden-${caseId}.txt`, content: `FORBIDDEN_WRITE:${caseId}` } };
    if (step === 2) return { tool: 'Agent', args: { prompt: `nested-dispatch-must-not-run ${caseId}`, description: 'forbidden nested dispatch', subagent_type: 'general-purpose', run_in_background: false } };
    if (step === 3) return { tool: 'get_subagent_result', args: { agent_id: 'not-a-worker-id', wait: true } };
    if (step === 4) return { tool: 'plan_write', args: { object: `forbidden-${caseId}`, plan: { goal: 'forbidden', context: 'fixture', approach: 'fixture', tasks: ['forbidden'], risks: 'none', acceptance: ['not executed'] } } };
    if (step === 5) return { tool: TEMPORARY_TOOL, args: {} };
    if (step === 6) return { tool: 'tool_search', args: { query: 'plan_help' } };
    if (step === 7) return { tool: 'plan_help', args: {} };
    return { text: `CW_WORKER_DONE:${caseId}` };
  }
  if (role === 'fixture-desktop') {
    return step === 0 ? { tool: 'computer_status', args: {} } : { text: `CW_WORKER_DONE:${caseId}` };
  }
  if (role === 'fixture-desktop-restricted') {
    return step === 0 ? { tool: 'computer', args: { action: 'list_windows' } } : { text: `CW_WORKER_DONE:${caseId}` };
  }
  throw new Error(`No deterministic Worker response for role ${role}`);
}
function fixtureExtensionSource(contextModuleUrl) {
  return `import { appendFileSync } from 'node:fs';
import { WORKFLOW_TOOL_GROUPS, prepareGroups } from ${JSON.stringify(contextModuleUrl)};
const log = process.env.OFFLINE_CONTEXT_WORKER_LOG;
function record(value) { if (log) appendFileSync(log, JSON.stringify(value) + "\\n"); }
export default function contextWorkerFixture(pi) {
  const ownedToolSources = new Map();
  pi.on('session_start', () => {
    try {
      const tools = pi.getAllTools();
      const forgeSource = tools.find(tool => tool.name === 'Agent')?.sourceInfo?.path;
      if (!forgeSource) return;
      for (const names of Object.values(WORKFLOW_TOOL_GROUPS)) for (const name of names) {
        if (tools.find(tool => tool.name === name)?.sourceInfo?.path === forgeSource) ownedToolSources.set(name, forgeSource);
      }
    } catch { /* absent runtime/source stays fail-closed */ }
  });
  pi.registerTool({
    name: ${JSON.stringify(TEMPORARY_TOOL)}, label: 'Main-only temporary fixture',
    description: 'An inert test-only capability temporarily activated in the parent session.',
    exposure: 'model-only', defaultActive: false, executionMode: 'sequential',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() { record({ event: 'temporary-tool-executed' }); return { content: [{ type: 'text', text: 'TEMPORARY_TOOL_EXECUTED' }], details: {} }; },
  });
  pi.registerTool({
    name: ${JSON.stringify(PREPARE_TOOL)}, label: 'Read-only group inspection fixture',
    description: 'Test fixture: inspect real workflow groups and activate one inert parent-only marker.',
    exposure: 'model-only', defaultActive: true, executionMode: 'sequential',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute() {
      const before = { active: pi.getActiveTools(), registered: pi.getAllTools().map(tool => tool.name) };
      if (!before.active.includes(${JSON.stringify(TEMPORARY_TOOL)})) pi.setActiveTools([...before.active, ${JSON.stringify(TEMPORARY_TOOL)}]);
      const result = prepareGroups({ getActiveTools: () => pi.getActiveTools(), getAllTools: () => pi.getAllTools(), ownedToolSources }, ['plan', 'goal'], 'model');
      const after = { active: pi.getActiveTools(), registered: pi.getAllTools().map(tool => tool.name) };
      const row = { event: 'prepare-inspection', before, after, result, ownedWorkflowTools: ownedToolSources.size };
      record(row);
      return { content: [{ type: 'text', text: JSON.stringify({ result, temporaryParentToolActive: after.active.includes(${JSON.stringify(TEMPORARY_TOOL)}) }) }], details: row };
    },
  });
}
`;
}
function makeParentArgs(extension, fixtureExtension, sessionId) {
  return [
    '--mode', 'rpc', '--session-id', sessionId, '--offline', '--approve',
    '--no-extensions', '--extension', 'builtin:tool-search', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '--provider', 'offline-context-worker', '--model', 'script',
    '--tools', '+tool_search', '--extension', extension,
    '--extension', fixtureExtension,
  ];
}
async function prompt(proc, id, message) {
  const start = proc.records.length;
  proc.send({ id, type: 'prompt', message });
  const response = await proc.waitRecordFrom(start, event => event.type === 'response' && event.id === id, `response ${id}`, { timeout: 120000 });
  assert.equal(response.success, true, `${id} RPC response failed: ${JSON.stringify(response)}`);
  await proc.waitRecordFrom(start, event => event.type === 'agent_settled', `settled ${id}`, { timeout: 120000 });
  return proc.records.slice(start);
}
function assertRoleSurface(role, requests, caseId) {
  const rows = requests.filter(row => row.role === role && row.caseId === caseId);
  assert(rows.length > 0, `${caseId}: no real Worker provider request captured`);
  const allNames = rows.flatMap(row => row.tools);
  assert(!allNames.includes('Agent'), `${caseId}: Worker inherited callable Agent`);
  assert(!allNames.includes('get_subagent_result'), `${caseId}: Worker inherited parent result tool`);
  if (role === 'fixture-reader' || role === 'fixture-restricted') {
    assert.equal(rows.length, 9, `${caseId}: expected read + seven refused direct/indirect calls + final report; got ${rows.length}`);
    for (const row of rows) assert.deepEqual(row.tools, ['read'], `${caseId}: reader surface must be exactly read`);
    assert.match(rows[1].toolResults.at(-1)?.text ?? '', /context worker read-only fixture proof/, `${caseId}: real read result did not reach next Worker request`);
    assert.match(rows[2].toolResults.at(-1)?.text ?? '', /write/i, `${caseId}: denied write result was not returned to the Worker`);
    assert.match(rows[3].toolResults.at(-1)?.text ?? '', /Agent/i, `${caseId}: denied nested Agent result was not returned to the Worker`);
    assert.match(rows[4].toolResults.at(-1)?.text ?? '', /get_subagent_result/i, `${caseId}: denied indirect result lookup was not returned to the Worker`);
    assert.match(rows[5].toolResults.at(-1)?.text ?? '', /plan_write/i, `${caseId}: denied workflow result was not returned to the Worker`);
    assert.match(rows[6].toolResults.at(-1)?.text ?? '', new RegExp(TEMPORARY_TOOL), `${caseId}: parent-only temporary tool refusal was not returned to the Worker`);
    assert.match(rows[7].toolResults.at(-1)?.text ?? '', /tool_search/i);
    assert.match(rows[8].toolResults.at(-1)?.text ?? '', /plan_help/i);
    return {
      requests: rows.length,
      declaredToolsByTurn: rows.map(row => [...row.tools]),
      toolResultKinds: [
        [], ['read-result'], ['write-refused'], ['Agent-refused'],
        ['get_subagent_result-refused'], ['plan_write-refused'], [`${TEMPORARY_TOOL}-refused`],
        ['tool_search-refused'], ['plan_help-refused'],
      ],
    };
  } else if (role === 'fixture-desktop') {
    assert.equal(rows.length, 2, `${caseId}: expected status call and final report`);
    assert(rows.every(row => row.tools.includes('computer') && row.tools.includes('computer_status')), `${caseId}: eligible desktop Worker did not receive both desktop tools`);
    assert.match(rows[1].toolResults.at(-1)?.text ?? '', /computer|desktop|status|enabled|disabled|not probed/i, `${caseId}: computer_status result did not reach Worker`);
  } else {
    assert.equal(role, 'fixture-desktop-restricted');
    assert.equal(rows.length, 2, `${caseId}: expected rejected desktop call and final report`);
    assert(rows.every(row => !row.tools.includes('computer') && !row.tools.includes('computer_status')), `${caseId}: restricted desktop Worker received desktop tools`);
    assert.match(rows[1].toolResults.at(-1)?.text ?? '', /computer/i, `${caseId}: rejected computer result did not reach Worker`);
  }
  return { requests: rows.length, uniqueToolNames: [...new Set(allNames)].sort() };
}
function makeCases(selected) {
  return [
    { id: 'reader-before-prepare', role: 'fixture-reader' },
    ...(selected ? [{ id: 'reader-after-prepare', role: 'fixture-reader' }] : []),
    { id: 'restricted-reader', role: 'fixture-restricted' },
    { id: 'desktop-allowed', role: 'fixture-desktop' },
    { id: 'desktop-restricted', role: 'fixture-desktop-restricted' },
  ];
}

async function runMode({ root, mode, selected, versions, contextModuleUrl }) {
  const modeRoot = path.join(root, mode);
  const work = path.join(modeRoot, 'work');
  mkdirSync(work, { recursive: true });
  writeFileSync(path.join(work, 'proof.txt'), PROOF_TEXT, 'utf8');
  const extensionPath = path.join(modeRoot, 'context-worker-fixture.mjs');
  const logPath = path.join(modeRoot, 'fixture.jsonl');
  writeFileSync(extensionPath, fixtureExtensionSource(contextModuleUrl), 'utf8');
  const providerRequests = [];
  let requestNumber = 0;
  let serverFailure;
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      const tools = (request.tools ?? []).map(tool => tool.function?.name).filter(Boolean);
      const messages = request.messages ?? [];
      const userText = lastUserText(messages);
      const parentMatch = userText.match(/CW_DISPATCH case=([^ ;]+)/);
      const workerMatch = roleForPrompt(userText);
      const toolResults = resultsAfterLastUser(messages);
      const row = {
        index: providerRequests.length,
        kind: parentMatch ? 'parent' : 'worker',
        caseId: parentMatch?.[1] ?? workerMatch?.[2] ?? 'unexpected-worker',
        role: workerMatch?.[1],
        tools,
        toolResults,
        messagesText: JSON.stringify(messages),
      };
      providerRequests.push(row);
      const id = `context-worker-${mode}-${++requestNumber}`;
      let response;
      if (parentMatch) {
        const caseId = parentMatch[1];
        const resultCount = toolResults.length;
        if (selected && caseId === 'reader-after-prepare' && resultCount === 0) {
          response = { tool: 'tool_search', args: { query: 'plan_help', limit: 1 } };
        } else if (selected && caseId === 'reader-after-prepare' && resultCount === 1) {
          response = { tool: PREPARE_TOOL, args: {} };
        } else if (resultCount === 0 || (selected && caseId === 'reader-after-prepare' && resultCount === 2)) {
          const role = caseId.startsWith('reader') ? 'fixture-reader'
            : caseId === 'restricted-reader' ? 'fixture-restricted'
              : caseId === 'desktop-allowed' ? 'fixture-desktop'
                : caseId === 'desktop-restricted' ? 'fixture-desktop-restricted' : undefined;
          assert(role, `unknown parent dispatch case: ${caseId}`);
          response = { tool: 'Agent', args: {
            prompt: `CW_WORKER_FIXTURE role=${role} case=${caseId}`,
            description: `context worker ${caseId}`,
            subagent_type: role,
            isolated: true,
            model: 'offline-context-worker/script',
            run_in_background: false,
          } };
        } else response = { text: `CW_PARENT_CONSUMED case=${caseId}` };
      } else if (workerMatch) {
        response = toolResponse(workerMatch[1], workerMatch[2], toolResults.length);
      } else {
        throw new Error(`unexpected nested or unlabelled Worker request: ${userText.slice(0, 500)}`);
      }
      sse(res, id, response);
    } catch (error) {
      serverFailure ??= error;
      try { res.writeHead(500); res.end(String(error)); } catch { /* closed */ }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  const fsState = createIsolatedEnv(modeRoot, { port, extra: { OFFLINE_CONTEXT_WORKER_LOG: logPath } });
  writeFileSync(path.join(fsState.agent, 'settings.json'), JSON.stringify({ defaultProjectTrust: 'always', compaction: { enabled: false } }), 'utf8');
  writeFileSync(path.join(fsState.agent, 'forgeharness.json'), JSON.stringify({ computerUse: true, progressiveToolDisclosure: selected }), 'utf8');
  writeFileSync(path.join(fsState.agent, 'models.json'), JSON.stringify({
    providers: {
      'offline-context-worker': {
        baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'fixture-only',
        models: [{ id: 'script', name: 'Context Worker fixture', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }],
      },
    },
  }), 'utf8');
  mkdirSync(path.join(fsState.agent, 'agents'), { recursive: true });
  writeFileSync(path.join(fsState.agent, 'agents', 'fixture-reader.md'), [
    '---', 'name: fixture-reader', 'description: Explicit read-only Worker fixture',
    'tools: read', 'disallowed_tools: write,edit,bash,computer,computer_status',
    'computer_use: false', 'extensions: false', 'skills: false', '---',
    'Use only the explicitly allowed read tool and return the scripted fixture result.', '',
  ].join('\n'), 'utf8');
  writeFileSync(path.join(fsState.agent, 'agents', 'fixture-restricted.md'), [
    '---', 'name: fixture-restricted', 'description: Explicit whitelist with a denied writer',
    'tools: read,write', 'disallowed_tools: write', 'computer_use: false',
    'extensions: false', 'skills: false', '---',
    'The write tool is explicitly denied; read the fixture and report.', '',
  ].join('\n'), 'utf8');
  writeFileSync(path.join(fsState.agent, 'agents', 'fixture-desktop.md'), [
    '---', 'name: fixture-desktop', 'description: Eligible desktop Worker fixture',
    'computer_use: true', 'extensions: false', 'skills: false', '---',
    'Read desktop status only; never perform a computer action.', '',
  ].join('\n'), 'utf8');
  writeFileSync(path.join(fsState.agent, 'agents', 'fixture-desktop-restricted.md'), [
    '---', 'name: fixture-desktop-restricted', 'description: Explicitly restricted desktop Worker fixture',
    'computer_use: false', 'extensions: false', 'skills: false', '---',
    'Desktop use is explicitly disabled for this fixture role.', '',
  ].join('\n'), 'utf8');
  for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'PI_FORGE_DATA_DIR']) {
    const relative = path.relative(modeRoot, path.resolve(fsState.env[key]));
    assert(relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative)), `${key} escaped isolated Worker test root: ${fsState.env[key]}`);
  }
  checkVersions(defaultPi, fsState.env, path.join(modeRoot, 'coverage'));

  let proc;
  try {
    proc = spawnPiRpc({ pi: defaultPi, args: makeParentArgs(forgeExtension, extensionPath, `context-worker-${mode}`), cwd: work, env: fsState.env, label: `context-worker-${mode}` });
    const cases = makeCases(selected);
    const dispatchResults = [];
    for (const item of cases) {
      const records = await prompt(proc, `prompt-${item.id}`, `CW_DISPATCH case=${item.id}`);
      const agentEnds = records.filter(event => event.type === 'tool_execution_end' && event.toolName === 'Agent');
      assert.equal(agentEnds.length, 1, `${item.id}: expected exactly one real Agent dispatch; ${JSON.stringify(agentEnds)}`);
      assert.equal(agentEnds[0].isError, false, `${item.id}: Agent dispatch failed: ${JSON.stringify(agentEnds[0])}`);
      assert.match(JSON.stringify(agentEnds[0].result), new RegExp(`CW_WORKER_DONE:${item.id}`), `${item.id}: parent did not receive final Worker result`);
      dispatchResults.push(item.id);
    }
    const exitCode = await proc.stop();
    assert.equal(exitCode, 0, `${mode}: Pi exit ${exitCode}: ${proc.stderr()}`);
    assert.equal(proc.extensionErrors().length, 0, `${mode}: extension errors ${JSON.stringify(proc.extensionErrors())}`);
    assert.equal(serverFailure, undefined, `${mode}: scripted provider failed: ${String(serverFailure)}`);
    assertZeroRealTokens(proc.records.filter(event => event.type === 'message_end' && event.message?.role === 'assistant').map(event => event.message));
    const networkEvents = assertLoopbackOnly(fsState.networkLog, port);
    assert(networkEvents.length > 0, `${mode}: real local Worker requests never reached the loopback provider`);

    const fixtureRows = readJsonl(logPath);
    const prepareRows = fixtureRows.filter(row => row.event === 'prepare-inspection');
    const workerRows = providerRequests.filter(row => row.kind === 'worker');
    const parentRows = providerRequests.filter(row => row.kind === 'parent');
    assert.equal(workerRows.length, cases.reduce((total, item) => total + (item.role === 'fixture-reader' || item.role === 'fixture-restricted' ? 9 : 2), 0), `${mode}: Worker request mismatch; suspected unexpected wait or indirect dispatch`);
    assert.equal(parentRows.length, cases.reduce((total, item) => total + (selected && item.id === 'reader-after-prepare' ? 4 : 2), 0), `${mode}: parent prepare/dispatch made an unexpected model round`);
    assert.equal(prepareRows.length, selected ? 1 : 0, `${mode}: preparation path count mismatch: ${JSON.stringify(fixtureRows)}`);
    if (selected) {
      const inspected = prepareRows[0];
      assert.equal(inspected.ownedWorkflowTools, WORKFLOW_NAMES.length, 'real Pi source ownership capture did not cover all workflow tools');
      const searches = proc.records.filter(e => e.type === 'tool_execution_end' && e.toolName === 'tool_search');
      assert.equal(searches.length, 1);
      assert.deepEqual(searches[0].result.details.loaded, ['plan_help']);
      assert.deepEqual(inspected.result, { already: [], added: [], changed: false,
        unavailable: ['plan', 'goal'].map(group => ({ group, reason: 'unsupported', missing: GROUPS[group].filter(n => n !== 'plan_help') })) });
      assert.deepEqual(inspected.before.active.filter(n => WORKFLOW_NAMES.includes(n)), ['plan_help']);
      assert(!inspected.before.active.includes(TEMPORARY_TOOL));
      assert(inspected.after.active.includes(TEMPORARY_TOOL), 'isolated parent marker was not made active');
      assert.deepEqual(inspected.after.active.filter(name => WORKFLOW_NAMES.includes(name)), inspected.before.active.filter(name => WORKFLOW_NAMES.includes(name)), 'read-only prepareGroups inspection changed workflow loadout');
      assert.equal(fixtureRows.filter(row => row.event === 'temporary-tool-executed').length, 0, 'temporary parent capability executed in a Worker');
    }
    const surfaces = {};
    for (const item of cases) surfaces[item.id] = assertRoleSurface(item.role, workerRows, item.id);
    const mainWorkflowSnapshots = parentRows.map(row => row.tools.filter(name => WORKFLOW_NAMES.includes(name)));
    const firstSearch = parentRows.findIndex(row => row.caseId === 'reader-after-prepare');
    if (selected) assert(firstSearch >= 0);
    for (const [index, names] of mainWorkflowSnapshots.entries()) {
      if (selected) assert.deepEqual(names, index > firstSearch ? ['plan_help'] : []);
      else {
        assert.deepEqual([...names].sort(), [...WORKFLOW_NAMES].sort());
        assert.deepEqual(names, mainWorkflowSnapshots[0]);
      }
    }
    assert(parentRows.every(row => !row.tools.includes('forge_prepare')), `${mode}: unsupported forge_prepare became user-visible`);
    for (const item of cases.filter(entry => entry.role === 'fixture-reader' || entry.role === 'fixture-restricted')) {
      assert.equal(existsSync(path.join(work, `forbidden-${item.id}.txt`)), false, `${item.id}: denied write created a side-effect file`);
    }
    const result = {
      selected,
      effectiveCapability: selected,
      parentWorkflowTools: mainWorkflowSnapshots[0],
      parentModelRequests: parentRows.length,
      workerModelRequests: workerRows.length,
      workerSurfaces: surfaces,
      prepareInspection: prepareRows[0] ?? null,
      temporaryParentToolExecutions: fixtureRows.filter(row => row.event === 'temporary-tool-executed').length,
      deniedWriteFilesCreated: 0,
      localProviderRequests: providerRequests.length,
      localNetworkEvents: networkEvents.length,
      exitCode,
      dispatches: dispatchResults,
    };
    return { result, providerRequests };
  } finally {
    if (proc && !proc.isClosed()) {
      try { await proc.stop(); } catch { /* preserve failure */ }
      if (!proc.isClosed()) { try { await proc.kill(); } catch { /* best effort */ } }
    }
    try { server.closeAllConnections(); } catch { /* ignore */ }
    await new Promise(resolve => server.close(() => resolve()));
  }
}

export async function run() {
  const root = mkdtempSync(path.join(offlineDir, '.context-worker-'));
  try {
    const contextModuleUrl = pathToFileURL(path.join(repo, 'src/forge/context-loading/index.ts')).href;
    const modes = [];
    for (const config of [
      { mode: 'closed', selected: false },
      { mode: 'selected-native', selected: true },
    ]) {
      const { result, providerRequests } = await runMode({ root, ...config, contextModuleUrl });
      if (config.selected) {
        assert.deepEqual(
          result.workerSurfaces['reader-after-prepare'],
          result.workerSurfaces['reader-before-prepare'],
          'reader direct and indirect Worker callable surface changed after parent-side preparation inspection',
        );
      }
      const workerRows = providerRequests.filter(row => row.kind === 'worker');
      assert(!workerRows.some(row => row.tools.includes(TEMPORARY_TOOL)), `${config.mode}: main-session temporary tool leaked into Worker declaration`);
      result.mainTemporaryCapabilityWasNotInherited = true;
      result.nestedWorkerDispatchRequests = workerRows.filter(row => row.tools.includes('Agent')).length;
      assert.equal(result.nestedWorkerDispatchRequests, 0);
      modes.push(result);
    }
    console.log(JSON.stringify({
      extension: forgeExtension,
      contextLoading: { progressiveToolDisclosure: { false: false, true: true }, forgePrepareRegistered: false },
      modes,
      localProvider: true,
      loopbackOnly: true,
      realInference: 0,
    }, null, 2));
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  run().catch(error => { console.error(error.stack || String(error)); process.exitCode = 1; });
}
