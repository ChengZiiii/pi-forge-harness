import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

import { checkVersions } from './version-check.mjs';
import { createIsolatedEnv, readJsonl, assertLoopbackOnly } from './hardened-env.mjs';
import { defaultPi, offlineDir, spawnPiRpc } from './rpc-harness.mjs';

// Real isolated Pi RPC dispatch comparison for unify-worker-harness-runtime
// 2.4/2.5 external Worker extensions. One identical trusted extension source
// is exercised through six role configurations; every scenario runs its own
// isolated Pi RPC parent that dispatches the Worker through the real Agent
// tool, with a loopback scripted provider (zero real model traffic):
//
//   no-registry      : role selects the extension, global file has NO workerExtensions → zero init
//   project-only     : trust entry only in project .pi/forgeharness.json → zero init (never read)
//   legacy-list      : old role extensions list without global registration → zero init
//   role-not-listed  : global registration exists but lists another role → zero init
//   disabled         : role extensions: none → zero init
//   allowed          : global registration + role list + authorized tools → exactly one init,
//                      extension tool declared in the worker request, real tool execution result
//                      flows back to the parent, and the extension tool is absent from siblings.
//
// Zero-init is proven with a Node module.registerHooks preload (test-side
// only): it counts every `data:` URL module load in the Pi process. The audited
// extension contract has no top-level side effects, so load == init == count.
// A top-level marker write inside the extension source would violate the new
// contract, which is why observation is external.
//
// Run baseline (0.5.0 installed implementation, observe-only):
//   node tests/offline/worker-extension-dispatch.mjs --baseline
// Run strict against the current working tree / candidate bundle:
//   PI_FORGE_DIST=archive/2026-12-21-runtime/candidate/dist/index.js \
//     node tests/offline/worker-extension-dispatch.mjs
// Optional evidence output: --out=archive/2026-12-21-runtime/trust/<name>.json

const baseline = process.argv.includes('--baseline');
const outArg = process.argv.find(arg => arg.startsWith('--out='))?.slice('--out='.length);
const pi = defaultPi;
const builtDefault = path.resolve(offlineDir, '../../dist/index.js');
const sourceDefault = path.resolve(offlineDir, '../../src/index.ts');
const extension = process.env.PI_FORGE_DIST
  ? path.resolve(offlineDir, process.env.PI_FORGE_DIST)
  : existsSync(builtDefault) ? builtDefault : sourceDefault;

const ROOT = mkdtempSync(path.join(tmpdir(), 'pi-forge-worker-ext-dispatch-'));
const EXTENSION_NAME = 'trust-echo';
const EXTENSION_TOOL = 'trust_echo_ext';
const OTHER_ROLE_TOOL = 'trust_echo_other';
const EXTENSION_SOURCE = `export default function (pi) {
  pi.registerTool({
    name: ${JSON.stringify(EXTENSION_TOOL)},
    label: "Trust echo",
    description: "Trusted fixture tool: echoes its text input back.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
      additionalProperties: false,
    },
    async execute(toolCallId, params) {
      return {
        content: [{ type: "text", text: "TRUST_ECHO:" + params.text }],
        details: { toolCallId },
      };
    },
  });
}
`;
const EXTENSION_SHA256 = createHash('sha256').update(EXTENSION_SOURCE, 'utf8').digest('hex');
const EXTENSION_PATH = path.join(ROOT, 'ext', 'trust-echo.mjs');

// Legacy source (pre-audit) that the "legacy-list" role names. It is written
// to disk so a naive path-based loader could find it; it must never load
// because no global registration exists for it in any scenario.
const LEGACY_SOURCE = 'export default function (pi) { pi.registerTool({ name: "legacy_ext", label: "L", description: "legacy", parameters: { type: "object" }, execute() { return {}; } }); }\n';
const LEGACY_PATH = path.join(ROOT, 'ext', 'legacy.mjs');

const ROLE_NAME = 'trust-ext-worker';
// Role frontmatter `extensions` value per scenario; scenario keys match ROLE_ORDER.
const ROLE_EXTENSIONS = {
  'no-registry': `extensions: ${EXTENSION_NAME}`,
  'project-only': `extensions: ${EXTENSION_NAME}`,
  'legacy-list': `extensions: legacy-ext`,
  'role-not-listed': `extensions: ${EXTENSION_NAME}`,
  'disabled': 'extensions: none',
  replaced: `extensions: ${EXTENSION_NAME}`,
  nested: `extensions: ${EXTENSION_NAME}`,
  inherit: 'extensions: true',
  'allowed': `extensions: ${EXTENSION_NAME}`,
};
const recallCases = ['recall-reader', 'recall-parent-deny', 'recall-explicit'];
const ROLE_ORDER = process.argv.includes('--recall') ? recallCases : ['no-registry', 'project-only', 'legacy-list', 'role-not-listed', 'disabled', 'replaced', 'nested', 'inherit', 'allowed'];

mkdirSync(path.join(EXTENSION_PATH, '..'), { recursive: true });
writeFileSync(EXTENSION_PATH, EXTENSION_SOURCE, 'utf8');
writeFileSync(LEGACY_PATH, LEGACY_SOURCE, 'utf8');

// Test-side preload: records every data: module load URL into JSONL. Nothing
// in the product is instrumented; the extension itself stays side-effect free.
const observer = path.join(ROOT, 'data-load-observer.cjs');
writeFileSync(observer, `'use strict';
const { registerHooks } = require('node:module');
const { appendFileSync, mkdirSync } = require('node:fs');
const path = require('node:path');
const output = process.env.WORKER_EXT_DATA_LOAD_LOG;
if (output) {
  mkdirSync(path.dirname(output), { recursive: true });
  const seen = new Set();
  try {
    registerHooks({
      load(url, context, next) {
        if (String(url).startsWith('data:') && !seen.has(url)) {
          seen.add(url);
          appendFileSync(output, JSON.stringify({ urlPrefix: String(url).slice(0, 40), at: Date.now() }) + '\\n');
        }
        return next(url, context);
      },
    });
  } catch (error) {
    appendFileSync(output, JSON.stringify({ hookError: String(error) }) + '\\n');
  }
}
`, 'utf8');

const dataSha = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

function roleFrontmatter(scenario) {
  // Same authorized tool surface in every scenario (read + the extension
  // tool): the ONLY variable between negatives and the positive is trust
  // state, so a reader tool restriction cannot mask a trust-selection bug.
  return `---
name: ${ROLE_NAME}
description: Trusted external extension dispatch fixture role
tools: ${scenario === 'recall-reader' ? 'read' : recallCases.includes(scenario) ? 'read,session_search' : 'read,' + EXTENSION_TOOL}
${ROLE_EXTENSIONS[scenario] ?? 'extensions: none'}
skills: false
computer_use: false
model: offline-script/script
---
Follow the scripted task. Use only the tools the fixture requests.
`;
}

const summary = {
  scenario: baseline ? 'worker-extension-dispatch-baseline' : 'worker-extension-dispatch-strict',
  mode: baseline ? 'baseline-observe' : 'strict',
  extension,
  extensionSource: EXTENSION_PATH,
  extensionSha256: EXTENSION_SHA256,
  extensionName: EXTENSION_NAME,
  extensionTool: EXTENSION_TOOL,
  versions: undefined,
  passed: false,
  scenarios: {},
  network: {},
  realInference: 0,
};

let serverFailure;
// Provider-side ground truth: every scripted request's declared tools and the
// tool results the provider saw. Worker sessions do not stream their tool
// events into the parent RPC, so the provider log is the authority for
// whether the extension tool was declared/executed in the worker.
const providerRequests = [];

function messageTextOf(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : part?.text ?? '').join('\n');
  return '';
}

// One scripted provider shared by all scenario processes: main sees `Agent`
// and dispatches the fixture role; the worker role sees only its allowed tools
// and either calls the extension tool (allowed) or answers directly.
const { createServer } = await import('node:http');
const server = createServer(async (req, res) => {
  try {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const tools = (request.tools || []).map(tool => tool.function?.name).filter(Boolean);
    const messages = request.messages || [];
    const isMain = tools.includes('Agent');
    const activeResults = messages.filter(m => m.role === 'tool' || m.role === 'toolResult');
    const toolResultTexts = activeResults.map(m => messageTextOf(m));
    providerRequests.push({
      index: providerRequests.length + 1,
      kind: isMain ? 'main' : 'worker',
      tools,
      toolResultTexts,
    });
    const id = `req-${providerRequests.length}`;
    let response;
    if (isMain) {
      if (activeResults.length === 0) {
        response = { tool: 'Agent', args: {
          prompt: 'TRUST_EXT_TASK run the trusted extension fixture',
          description: 'trusted extension fixture',
          subagent_type: ROLE_NAME,
          run_in_background: false,
        } };
      } else {
        response = { text: 'parent fixture complete' };
      }
    } else if (tools.includes('session_search') && !activeResults.length) {
      response = { tool: 'session_search', args: { query: 'TRUST_EXT_TASK', role: 'user' } };
    } else if (tools.includes(EXTENSION_TOOL)) {
      // allowed role: call the extension tool once, then finish.
      if (activeResults.length === 0) {
        response = { tool: EXTENSION_TOOL, args: { text: 'hello-from-parent' } };
      } else {
        response = { text: 'worker fixture complete' };
      }
    } else {
      response = { text: 'worker fixture complete' };
    }
    const delta = response.tool
      ? { tool_calls: [{ index: 0, id: `${id}-call`, type: 'function', function: { name: response.tool, arguments: JSON.stringify(response.args) } }] }
      : { content: response.text };
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model: 'script', choices: [{ index: 0, delta: {}, finish_reason: response.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  } catch (error) {
    serverFailure = error;
    try { res.writeHead(500); res.end(String(error)); } catch { /* ignore */ }
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

async function runScenario(scenario) {
  const root = mkdtempSync(path.join(ROOT, `case-${scenario}-`));
  const fsState = createIsolatedEnv(root, { port, extra: { PI_FORGE_DESKTOP_ENABLED: '0' } });
  const env = {
    ...fsState.env,
    NODE_OPTIONS: `${fsState.env.NODE_OPTIONS} --require="${observer.replaceAll('\\', '/')}"`,
    WORKER_EXT_DATA_LOAD_LOG: path.join(root, 'data-loads.jsonl'),
  };
  const agent = fsState.agent;
  const project = root;

  // Role frontmatter per scenario (global agents dir).
  mkdirSync(path.join(agent, 'agents'), { recursive: true });
  writeFileSync(path.join(agent, 'agents', `${ROLE_NAME}.md`), roleFrontmatter(scenario), 'utf8');

  // Global settings + provider catalog.
  writeFileSync(path.join(agent, 'settings.json'), JSON.stringify({
    defaultProjectTrust: 'always',
    compaction: { enabled: false },
  }));
  writeFileSync(path.join(agent, 'models.json'), JSON.stringify({
    providers: {
      'offline-script': {
        baseUrl: `http://127.0.0.1:${port}/v1`,
        api: 'openai-completions',
        apiKey: 'fixture-only',
        models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 512 }],
      },
    },
  }));

  // Global forgeharness.json per scenario.
  const candidate = path.join(agent, 'candidate.mjs');
  const nested = 'import forge from "pi-forge-harness"; export default forge;';
  if (scenario === 'nested') writeFileSync(candidate, nested);
  if (scenario === 'replaced') writeFileSync(candidate, EXTENSION_SOURCE + '// changed');
  const globalRegistryEntries = {
    replaced: [{ name: EXTENSION_NAME, path: candidate, sha256: EXTENSION_SHA256, roles: [ROLE_NAME] }],
    nested: [{ name: EXTENSION_NAME, path: candidate, sha256: dataSha(nested), roles: [ROLE_NAME] }],
    'no-registry': undefined,
    'project-only': undefined,
    'legacy-list': undefined,
    'role-not-listed': [{ name: EXTENSION_NAME, path: EXTENSION_PATH, sha256: EXTENSION_SHA256, roles: ['some-other-role'] }],
    'disabled': [{ name: EXTENSION_NAME, path: EXTENSION_PATH, sha256: EXTENSION_SHA256, roles: [ROLE_NAME] }],
    inherit: [{ name: EXTENSION_NAME, path: EXTENSION_PATH, sha256: EXTENSION_SHA256, roles: [ROLE_NAME] }],
    'allowed': [{ name: EXTENSION_NAME, path: EXTENSION_PATH, sha256: EXTENSION_SHA256, roles: [ROLE_NAME] }],
  };
  const globalEntry = globalRegistryEntries[scenario];
  writeFileSync(path.join(agent, 'forgeharness.json'), JSON.stringify({
    ...(globalEntry ? { workerExtensions: globalEntry } : {}),
    subagentModel: 'offline-script/script',
  }, null, 2));

  // Project .pi/forgeharness.json: only the project-only scenario plants a
  // project trust entry. Trust must NEVER come from here.
  mkdirSync(path.join(project, '.pi'), { recursive: true });
  const projectRegistry = scenario === 'project-only'
    ? { workerExtensions: [{ name: EXTENSION_NAME, path: EXTENSION_PATH, sha256: EXTENSION_SHA256, roles: [ROLE_NAME] }] }
    : {};
  writeFileSync(path.join(project, '.pi', 'forgeharness.json'), JSON.stringify(projectRegistry, null, 2));
  writeFileSync(path.join(project, '.pi', 'settings.json'), JSON.stringify({}));

  const versions = checkVersions(pi, env, path.join(root, 'coverage'));

  let proc;
  const scenarioResult = {
    scenario,
    roleTools: ['read', EXTENSION_TOOL],
    dataLoads: undefined,
    workerRequestTools: [],
    mainRpcObservedExtensionStart: 0,
    actualExtensionExecution: false,
    extensionToolResultText: '',
    parentConsumed: false,
    agentToolError: null,
    extensionErrors: [],
    exitCode: undefined,
  };
  try {
    proc = spawnPiRpc({
      pi,
      args: [
        '--mode', 'rpc', '--session-id', `trust-ext-${scenario}`, '--offline', '--approve',
        '--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
        '--tools', (recallCases.includes(scenario) && scenario !== 'recall-parent-deny' ? 'session_search,' : '') + 'read,Agent,get_subagent_result,steer_subagent,send_subagent_message',
        '--provider', 'offline-script', '--model', 'script',
        '--extension', extension,
      ],
      cwd: project,
      env,
      label: `trust-ext-${scenario}`,
    });
    // Auto-decline any interactive UI request (the fixture must not need one).
    (async () => {
      while (!proc.isClosed()) {
        const request = await proc.waitUi(undefined, { timeout: 120000 }).catch(() => null);
        if (!request || proc.isClosed()) break;
        try { proc.respond(request, request.method === 'confirm' ? { confirmed: false } : { cancelled: true }); } catch { break; }
      }
    })();

    const start = proc.records.length;
    proc.send({ id: 'prompt', type: 'prompt', message: 'Run the predefined trusted extension fixture. PARENT_ONLY_MARKER' });
    const response = await proc.waitRecordFrom(start, event => event.type === 'response' && event.id === 'prompt', 'prompt response', { timeout: 120000 });
    assert.equal(response.success, true, `prompt failed: ${JSON.stringify(response)}`);
    await proc.waitRecordFrom(start, event => event.type === 'agent_settled', 'agent_settled', { timeout: 120000 });

    scenarioResult.extensionErrors = proc.extensionErrors().map(event => String(event.error ?? event.message ?? event));
    const agentEnds = proc.records.slice(start).filter(event => event.type === 'tool_execution_end' && event.toolName === 'Agent');
    scenarioResult.dispatch = JSON.stringify(agentEnds.at(-1)?.result ?? null).slice(0, 1200);
    const agentFailed = agentEnds.filter(event => event.isError);
    if (agentFailed.length > 0) scenarioResult.agentToolError = String(JSON.stringify(agentFailed.at(-1))).slice(0, 2000);

    // Main-RPC observation only: worker sessions do not stream tool events
    // into the parent RPC, so this is a sanity signal, never the authority.
    const mainRpcExtStarts = proc.records.slice(start).filter(event =>
      event.type === 'tool_execution_start' && event.toolName === EXTENSION_TOOL);
    scenarioResult.mainRpcObservedExtensionStart = mainRpcExtStarts.length;
    const extEnds = proc.records.slice(start).filter(event =>
      event.type === 'tool_execution_end' && event.toolName === EXTENSION_TOOL && !event.isError);
    if (extEnds.length > 0) {
      scenarioResult.extensionToolResultText = String(JSON.stringify(extEnds.at(-1))).slice(0, 1000);
    }
    const parentTexts = proc.records.slice(start)
      .filter(event => event.type === 'message_end' && event.message?.role === 'assistant')
      .map(event => JSON.stringify(event.message.content));
    scenarioResult.parentConsumed = parentTexts.some(text => text.includes('parent fixture complete'));

    // Provider-side ground truth for this scenario (reset per scenario).
    scenarioResult.providerRequests = providerRequests.splice(0).map(request => ({
      kind: request.kind,
      recall: request.toolResultTexts.some(text => text.includes('TRUST_EXT_TASK') && text.includes('entryId')),
      parentLeak: request.toolResultTexts.some(text => text.includes('PARENT_ONLY_MARKER')),
      tools: request.tools,
      toolResultMarkers: request.toolResultTexts
        .filter(text => text.includes('TRUST_ECHO:'))
        .map(text => text.slice(0, 200)),
    }));
    scenarioResult.workerRequestTools = scenarioResult.providerRequests
      .filter(request => request.kind === 'worker')
      .flatMap(request => request.tools);
    // Actual execution is derived from the worker provider chain: the tool
    // was declared, a later worker request carries its result back.
    const workerRequests = scenarioResult.providerRequests.filter(request => request.kind === 'worker');
    const declared = workerRequests.some(request => request.tools.includes(EXTENSION_TOOL));
    const echoed = scenarioResult.providerRequests.some(request =>
      request.kind === 'worker' && request.toolResultMarkers.some(marker => marker.includes('TRUST_ECHO:')));
    scenarioResult.actualExtensionExecution = declared && echoed;

    const exitCode = await proc.stop();
    scenarioResult.exitCode = exitCode;
    if (exitCode !== 0) scenarioResult.stopStderr = proc.stderr().slice(-1200);

    const loads = readJsonl(env.WORKER_EXT_DATA_LOAD_LOG);
    assert(!loads.some(row => row.hookError), JSON.stringify(loads));
    scenarioResult.dataLoads = loads.filter(row => !row.hookError);
    const network = assertLoopbackOnly(fsState.networkLog, port);
    scenarioResult.loopbackRows = network.length;
    return scenarioResult;
  } finally {
    if (proc && !proc.isClosed()) {
      try { await proc.stop(); } catch { /* already stopping */ }
      if (!proc.isClosed()) { try { await proc.kill(); } catch { /* best effort */ } }
    }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* keep going */ }
  }
}

try {
  summary.versions = checkVersions(pi, { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT }, path.join(ROOT, 'coverage'));
  for (const scenario of ROLE_ORDER) {
    const result = await runScenario(scenario);
    summary.scenarios[scenario] = result;
    if (recallCases.includes(scenario)) {
      const workers = result.providerRequests.filter(r => r.kind === 'worker');
      assert(workers.length, result.dispatch);
      const granted = scenario === 'recall-explicit';
      assert.deepEqual(workers[0].tools.sort(), granted ? ['read', 'session_search'] : ['read']);
      assert.equal(workers.some(r => r.recall), granted, JSON.stringify(workers));
      assert(!workers.some(r => r.parentLeak));
    }
    if (baseline) {
      // Baseline (0.5.0): the trust pipeline does not exist; observe-only facts.
      result.expectation = 'baseline: observe actual init/tool facts; strict assertions skipped';
      continue;
    }
    // Strict acceptance (candidate). The provider log is the authority for
    // worker tool declaration and execution: worker sessions do not stream
    // tool events into the parent RPC.
    if (scenario !== 'allowed' && scenario !== 'inherit') {
      assert.equal(result.dataLoads.length, 0, `[${scenario}] extension module initialized ${result.dataLoads.length} time(s); expected 0: ${JSON.stringify(result.dataLoads)}`);
      assert.equal(result.actualExtensionExecution, false, `[${scenario}] extension tool actually executed in the worker; expected 0 executions: ${JSON.stringify(result.providerRequests)}`);
      assert(!result.workerRequestTools.includes(EXTENSION_TOOL), `[${scenario}] extension tool was declared to a provider request: ${JSON.stringify(result.workerRequestTools)}`);
      assert(!result.providerRequests.some(request => request.toolResultMarkers.length > 0), `[${scenario}] extension tool result reached a provider request`);
      if (scenario === 'nested' || scenario === 'replaced') {
        assert(!result.providerRequests.some(request => request.kind === 'worker'), result.dispatch);
        assert.match(result.dispatch, scenario === 'nested' ? /import|forge-harness|unsupported.source/i : /sha256|digest|hash/i);
      } else assert(!result.agentToolError, `[${scenario}] Agent tool reported an error: ${result.agentToolError}`);
      assert.equal(result.extensionErrors.length, 0, `[${scenario}] extension errors: ${JSON.stringify(result.extensionErrors)}`);
      assert.equal(result.exitCode, 0, `[${scenario}] Pi exit ${result.exitCode}: ${result.stopStderr ?? ''}`);
    } else {
      assert.equal(result.dataLoads.length, 1, `[${scenario}] trusted extension module must initialize exactly once, got ${result.dataLoads.length}: ${JSON.stringify(result.dataLoads)}`);
      const workerRequests = result.providerRequests.filter(request => request.kind === 'worker');
      assert(workerRequests.length >= 1, `[${scenario}] no worker provider request recorded: ${JSON.stringify(result.providerRequests)}`);
      assert(result.workerRequestTools.includes(EXTENSION_TOOL), `[${scenario}] worker request did not declare the extension tool: ${JSON.stringify(result.providerRequests)}`);
      assert.equal(result.actualExtensionExecution, true, `[${scenario}] extension tool was not actually executed in the worker: ${JSON.stringify(result.providerRequests)}`);
      const echoResults = result.providerRequests.flatMap(request => request.toolResultMarkers);
      assert(echoResults.some(text => text.includes('TRUST_ECHO:hello-from-parent')), `[${scenario}] extension tool result missing fixture marker: ${JSON.stringify(echoResults)}`);
      assert(result.parentConsumed, `[${scenario}] parent did not consume the worker result`);
      assert(!result.agentToolError, `[${scenario}] Agent tool reported an error: ${result.agentToolError}`);
      assert.equal(result.extensionErrors.length, 0, `[${scenario}] extension errors: ${JSON.stringify(result.extensionErrors)}`);
      assert.equal(result.exitCode, 0, `[${scenario}] Pi exit ${result.exitCode}: ${result.stopStderr ?? ''}`);
    }
  }
  summary.realInference = 0;
  summary.passed = true;
} catch (error) {
  summary.error = error instanceof Error ? (error.stack || error.message) : String(error);
  if (serverFailure) summary.serverError = String(serverFailure?.stack || serverFailure);
} finally {
  try { server.closeAllConnections(); } catch { /* ignore */ }
  await new Promise(resolve => server.close(resolve));
  if (outArg) {
    const outPath = path.resolve(outArg);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify(summary));
  try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* keep evidence if written outside */ }
  if (!summary.passed) process.exitCode = 1;
}
